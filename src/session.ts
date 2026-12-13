import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDcpEnabledForModel, resolvePolicy, type PiDcpConfig, type Policy } from "./config.ts";
import { buildRuntimeStateFromBranch, getTopLevelBlocks, type DcpRuntimeState } from "./history.ts";
import { toolCalls, isStandardAgentMessage, type StandardAgentMessage } from "./messages.ts";
import {
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_CUSTOM_TYPE,
  type DcpContextUsage,
  type DcpBlockRecord,
  type DcpNudgeEventV1,
} from "./protocol.ts";
import {
  decidePressure,
  IDLE_WATERMARK,
  type NudgeWatermark,
  type PressureEvaluation,
} from "./pressure.ts";
import { deliver, project, type Projection, type VisibleContextBlock } from "./projection.ts";
import { ranges, type RangeView } from "./ranges.ts";
import { renderIdSpaceSnapshot } from "./display.ts";
import { formatPressureNudge } from "./prompts.ts";
import { estimateTokensFromChars, formatTokenCount } from "./tokens.ts";

interface VisibleSnapshot {
  sessionId: string;
  leafId: string | null;
  modelKey: string | undefined;
  blocks: ReadonlyMap<string, VisibleContextBlock>;
}

function formatStatusBar(state: DcpRuntimeState): string | undefined {
  const topBlocks = getTopLevelBlocks(state);
  if (topBlocks.length === 0) return undefined;
  // Sum characters first and convert the total once: per-block Math.ceil would accumulate
  // rounding error across many blocks.
  const totalSavedChars = topBlocks.reduce(
    (sum, blk) => sum + Math.max(0, blk.estimatedSavedChars),
    0,
  );
  const savedLabel = formatTokenCount(estimateTokensFromChars(totalSavedChars));
  return `DCP: ${topBlocks.length} blk${topBlocks.length > 1 ? "s" : ""} (~${savedLabel} tokens saved)`;
}

function getModelKey(ctx: ExtensionContext): string | undefined {
  const provider = ctx.model?.provider;
  const id = ctx.model?.id;
  return provider && id ? `${provider}/${id}` : undefined;
}

export interface ProjectContextOptions {
  contextUsage?: DcpContextUsage;
  watermark?: NudgeWatermark;
  requiresAssistantAfterToolResult?: boolean;
  /** Whether the `codemode` tool is currently active in the session (gates codemode-only tips). */
  codemodeActive?: boolean;
  /** Clock input supplied by the caller only for a new durable event. */
  createdAt?: number;
}

// Recovery or an incomplete parallel batch is not a new delivery opportunity.
function isSafeBoundary(messages: StandardAgentMessage[]): boolean {
  const tail = messages.at(-1);
  if (!tail) return false;
  if (tail.role === "user") return true;
  const resultIds = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "toolResult") {
      if (!message.toolCallId || resultIds.has(message.toolCallId)) return false;
      resultIds.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
    if (message.stopReason === "error" || message.stopReason === "aborted") return false;
    const callIds = toolCalls(message).map((call) => call.id);
    return callIds.length === resultIds.size && callIds.every((id) => resultIds.delete(id));
  }
  return false;
}

function reminder(
  afterEntryId: string,
  deliveryStrategy: DcpNudgeEventV1["deliveryStrategy"],
  view: RangeView,
  policy: Policy,
  pressure: PressureEvaluation,
  options: ProjectContextOptions,
): DcpNudgeEventV1 | undefined {
  const { assistantSteps } = view.state;
  const { triggerKind, rawTokens, resolvedMin, resolvedMax, contextWindow, usagePercent, metrics } =
    pressure;
  if (triggerKind === "none" || options.createdAt === undefined) return;

  const requestKey = `context-pressure:${afterEntryId}`;
  return {
    version: 1,
    eventId: requestKey,
    source: "pi-dcp",
    kind: "context-pressure",
    trigger: triggerKind,
    afterEntryId,
    requestKey,
    createdAt: options.createdAt,
    deliveryStrategy,
    observation: {
      tokens: rawTokens,
      percent: Number.isFinite(usagePercent) && usagePercent >= 0 ? usagePercent : null,
      softLimit: resolvedMin ?? null,
      maxLimit: resolvedMax ?? null,
      topBlockCount: metrics.topBlockCount,
      assistantSteps,
    },
    text: formatPressureNudge({
      triggerKind,
      rawTokens,
      softTarget: resolvedMin ?? 0,
      ceiling: resolvedMax ?? contextWindow,
      assistantSteps,
      pressure: policy.prompts.pressure,
      inlineReferencesEnabled: policy.inline,
      codemodeActive: options.codemodeActive,
      idSpaceSnapshot: renderIdSpaceSnapshot(view, {
        includePriority: true,
        heading: "--- Current ID Space ---",
        ...policy.pressure,
      }),
    }),
  };
}

export function planContextProjection(
  input: AgentMessage[],
  state: DcpRuntimeState,
  policy: Policy,
  options: ProjectContextOptions = {},
): Projection & { pressure?: PressureEvaluation; pendingNudge?: DcpNudgeEventV1 } {
  const { contextUsage: usage, watermark } = options;
  const projection = project(input, state, policy);
  const { anchor } = projection;
  // Pi still reports the pre-fold usage until a subsequent assistant sample.
  if (!anchor || !usage || !watermark || state.awaitingPostCompressionUsage) return projection;
  const view = ranges(state);
  const pressure = decidePressure(
    policy.pressure,
    { usage, ...view.volumes, assistantSteps: state.assistantSteps },
    watermark,
  );
  if (
    state.nudgesByAfterEntryId.has(anchor.entryId) ||
    state.hasOmittedTail ||
    !isSafeBoundary(input.filter(isStandardAgentMessage))
  )
    return { ...projection, pressure };
  const strategy =
    options.requiresAssistantAfterToolResult && anchor.message.role === "toolResult"
      ? "tail-append"
      : "user-event";
  const pendingNudge = reminder(anchor.entryId, strategy, view, policy, pressure, options);
  return { ...projection, pressure, pendingNudge };
}

/** Request-local visibility and branch-local pressure are never persisted as runtime state. */
export class DcpSession {
  private cached?: DcpRuntimeState;
  epoch = 0;
  private watermark = IDLE_WATERMARK;
  private snapshot?: VisibleSnapshot;
  private lastModelKey?: string;

  constructor(
    private pi: ExtensionAPI,
    public config: PiDcpConfig,
  ) {}

  endTurn() {
    this.snapshot = undefined;
  }

  reset() {
    this.epoch++;
    this.endTurn();
    this.watermark = IDLE_WATERMARK;
    this.invalidate();
  }

  invalidate() {
    this.cached = undefined;
  }

  history({ sessionManager }: ExtensionContext) {
    const leafId = sessionManager.getLeafId();
    const branch = sessionManager.getBranch();
    if (this.cached?.leafId !== leafId || this.cached.branchEntryCount !== branch.length) {
      this.cached = buildRuntimeStateFromBranch(branch, leafId);
    }
    return this.cached;
  }

  enabled(ctx: ExtensionContext) {
    return isDcpEnabledForModel(this.config, getModelKey(ctx));
  }

  policy(ctx: ExtensionContext) {
    return resolvePolicy(this.config, getModelKey(ctx));
  }

  refresh(ctx: ExtensionContext) {
    this.invalidate();
    const state = this.history(ctx);
    if (ctx.hasUI)
      ctx.ui.setStatus("pi-dcp", this.config.ui.showStatusBar ? formatStatusBar(state) : undefined);
    return state;
  }

  commit(ctx: ExtensionContext, record: DcpBlockRecord) {
    this.pi.appendEntry(DCP_CUSTOM_TYPE, record);
    // Re-arm even for a one-for-one block replacement.
    this.watermark = IDLE_WATERMARK;
    return this.refresh(ctx);
  }

  readable(ctx: ExtensionContext) {
    const snapshot = this.snapshot;
    const { sessionManager } = ctx;
    if (
      snapshot &&
      snapshot.sessionId === sessionManager.getSessionId() &&
      snapshot.modelKey === getModelKey(ctx) &&
      (snapshot.leafId === null ||
        sessionManager.getBranch().some((entry) => entry.id === snapshot.leafId))
    )
      return snapshot.blocks;
  }

  context(ctx: ExtensionContext, input: AgentMessage[]) {
    this.snapshot = undefined;
    const modelKey = getModelKey(ctx);
    if (modelKey !== this.lastModelKey) {
      this.watermark = IDLE_WATERMARK;
      this.lastModelKey = modelKey;
    }
    if (!this.enabled(ctx)) return;
    const contextUsage = ctx.getContextUsage?.();
    const state = this.history(ctx);
    const compat = ctx.model?.compat;
    const { messages, visibleBlocks, pressure, pendingNudge } = planContextProjection(
      input,
      state,
      resolvePolicy(this.config, modelKey, contextUsage?.contextWindow),
      {
        contextUsage,
        watermark: this.watermark,
        createdAt: typeof this.pi.appendEntry === "function" ? Date.now() : undefined,
        codemodeActive: this.pi.getActiveTools?.()?.includes("codemode"),
        requiresAssistantAfterToolResult:
          compat &&
          "requiresAssistantAfterToolResult" in compat &&
          compat.requiresAssistantAfterToolResult === true,
      },
    );
    if (visibleBlocks)
      this.snapshot = {
        sessionId: ctx.sessionManager.getSessionId(),
        leafId: state.leafId,
        modelKey,
        blocks: visibleBlocks,
      };
    if (pressure && pendingNudge) {
      // Synchronous append first: on failure neither deliver nor advance any watermark.
      try {
        this.pi.appendEntry(DCP_NUDGE_CUSTOM_TYPE, pendingNudge);
      } catch {
        return { messages };
      }
      this.invalidate();
      deliver(messages, pendingNudge);
      this.watermark = pressure.deliveryWatermark;
    } else if (pressure) this.watermark = pressure.watermark;
    return { messages };
  }
}
