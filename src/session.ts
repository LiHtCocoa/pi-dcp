import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  formatPressureNudge,
  isDcpEnabledForModel,
  resolvePolicy,
  type PiDcpConfig,
  type Policy,
} from "./config.ts";
import {
  applyEconomicGate,
  findClosedCandidateSpan,
  replayCooldownFacts,
  resolveCooldownStep,
  type EconomicEvidence,
  type EconomicEvidenceProvider,
  type ReminderTimingMode,
} from "./economics.ts";
import { buildRuntimeStateFromBranch, type DcpRuntimeState } from "./history.ts";
import { decide, delivery, due, type GateReasonKind } from "./kernel.ts";
import { buildCleanSlotBodies } from "./locator.ts";
import {
  estimateTokensFromChars,
  formatTokenCount,
  isStandardAgentMessage,
  toolCalls,
  type StandardAgentMessage,
} from "./messages.ts";
import { deliver, project, type Projection, type VisibleContextBlock } from "./projection.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  type DcpBlockRecord,
  type DcpContextUsage,
  type DcpNudgeEventV1,
} from "./protocol.ts";
import { ranges } from "./ranges.ts";
import { resolveCompressSurface } from "./surface.ts";

export interface NudgeWatermark {
  readonly baseline: { tokens: number; percent: number; topBlockCount: number } | null;
  readonly lastIterationSteps: number | null;
}
export const IDLE_WATERMARK: NudgeWatermark = { baseline: null, lastIterationSteps: null };

export interface ContextPlan extends Projection {
  pressure?: {
    gatedByLowYield: boolean;
    watermark: NudgeWatermark;
    deliveryWatermark: NudgeWatermark;
  };
  economics?: {
    mode: ReminderTimingMode;
    reason: GateReasonKind;
    gated: boolean;
  };
  pendingNudge?: DcpNudgeEventV1;
  finish?: (written: boolean) => boolean;
}

function isSafeBoundary(messages: StandardAgentMessage[]): boolean {
  const tail = messages.at(-1);
  if (!tail) return false;
  if (tail.role === "user") return true;
  const ids = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "toolResult") {
      if (!m.toolCallId || ids.has(m.toolCallId)) return false;
      ids.add(m.toolCallId);
    } else if (
      m.role === "assistant" &&
      Array.isArray(m.content) &&
      m.stopReason !== "error" &&
      m.stopReason !== "aborted"
    ) {
      const calls = toolCalls(m).map((c) => c.id);
      return calls.length === ids.size && calls.every((id) => ids.delete(id));
    } else return false;
  }
  return false;
}

export function planContextProjection(
  input: AgentMessage[],
  state: DcpRuntimeState,
  policy: Policy,
  opts: {
    contextUsage?: DcpContextUsage;
    watermark?: NudgeWatermark;
    requiresAssistantAfterToolResult?: boolean;
    codemodeActive?: boolean;
    createdAt?: number;
  } = {},
): ContextPlan {
  const projection = project(input, state, policy);
  const { anchor } = projection;
  const { contextUsage: usage, watermark: wm } = opts;
  if (!anchor || !usage || !wm || state.awaitingPostCompressionUsage) return projection;

  const view = ranges(state);
  const pol = policy.pressure;
  const steps = state.assistantSteps;
  const tokens = usage.tokens;
  const raw = tokens ?? 0;
  const [min, max] =
    pol.enabled && tokens != null && Number.isFinite(tokens) && tokens >= 0
      ? [pol.min, pol.max]
      : [undefined, undefined];
  const effMax =
    pol.summaryBuffer && max !== undefined ? Math.max(0, raw - view.summaryTokens) : raw;
  const pct =
    typeof usage.percent === "number" && Number.isFinite(usage.percent)
      ? usage.percent
      : Number.isFinite(usage.contextWindow) && usage.contextWindow > 0
        ? (raw / usage.contextWindow) * 100
        : 0;
  const stale =
    wm.baseline !== null &&
    tokens != null &&
    (wm.baseline.topBlockCount !== view.topBlockCount ||
      tokens < wm.baseline.tokens * 0.9 ||
      (min !== undefined && tokens < min));
  const lastSteps =
    wm.lastIterationSteps !== null && steps < wm.lastIterationSteps ? null : wm.lastIterationSteps;
  const synced: NudgeWatermark = stale
    ? IDLE_WATERMARK
    : { baseline: wm.baseline, lastIterationSteps: lastSteps };

  const [overMin, overMax] = [min !== undefined && raw >= min, max !== undefined && effMax >= max];
  const hasYield =
    view.compressibleActiveTokens >= pol.minCompressibleTokens || view.safeTopBlockCount >= 2;
  const grew =
    synced.baseline !== null &&
    (((pol.nudgeStepTokens ?? 0) > 0 && raw - synced.baseline.tokens >= pol.nudgeStepTokens!) ||
      ((pol.nudgeStepPercent ?? 0) > 0 && pct - synced.baseline.percent >= pol.nudgeStepPercent!));
  const trigger = decide(
    hasYield,
    overMax,
    overMin,
    synced.baseline === null,
    grew,
    due(steps, synced.lastIterationSteps, pol.iterationNudgeThreshold),
  );
  const pressure = {
    gatedByLowYield: !hasYield && (overMin || overMax),
    watermark: synced,
    deliveryWatermark:
      tokens != null
        ? {
            baseline: { tokens, percent: pct, topBlockCount: view.topBlockCount },
            lastIterationSteps: steps,
          }
        : synced,
  };

  const safe = !state.hasOmittedTail && isSafeBoundary(input.filter(isStandardAgentMessage));
  const finish = delivery(state.nudgesByAfterEntryId.has(anchor.entryId), safe, trigger);
  if (!finish || trigger === "none" || opts.createdAt === undefined)
    return { ...projection, pressure };

  const surface = resolveCompressSurface(policy.behavior);
  const { strategy } = surface;
  const mode = surface.behavior.addressing.mode;
  const cleanBodies = strategy.usesProseOnly
    ? buildCleanSlotBodies(state, projection.visibleBlocks, mode)
    : [];
  const idSpaceSnapshot = strategy.renderSpaceSnapshot(view, cleanBodies, {
    includePriority: true,
    heading: surface.nudge.snapshotHeading,
    blockMergeDominancePercent: pol.blockMergeDominancePercent,
  });

  const key = `context-pressure:${anchor.entryId}`;
  const pendingNudge: DcpNudgeEventV1 = {
    version: 1,
    eventId: key,
    source: "pi-dcp",
    kind: "context-pressure",
    trigger,
    afterEntryId: anchor.entryId,
    requestKey: key,
    createdAt: opts.createdAt,
    deliveryStrategy:
      opts.requiresAssistantAfterToolResult && anchor.message.role === "toolResult"
        ? "tail-append"
        : "user-event",
    observation: {
      tokens: raw,
      percent: Number.isFinite(pct) && pct >= 0 ? pct : null,
      softLimit: min ?? null,
      maxLimit: max ?? null,
      topBlockCount: view.topBlockCount,
      assistantSteps: steps,
    },
    text: formatPressureNudge({
      triggerKind: trigger,
      rawTokens: raw,
      softTarget: min ?? 0,
      ceiling: max ?? usage.contextWindow ?? 0,
      assistantSteps: steps,
      pressure: policy.prompts.pressure,
      behavior: policy.behavior,
      codemodeActive: opts.codemodeActive,
      idSpaceSnapshot,
    }),
  };
  return { ...projection, pressure, pendingNudge, finish };
}

const modelKeyOf = (ctx: ExtensionContext) =>
  ctx.model?.provider && ctx.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

export interface DcpSessionOptions {
  readonly evidenceProvider?: EconomicEvidenceProvider;
  readonly requiredObligations?: (
    ctx: ExtensionContext,
  ) => Readonly<Record<string, string>> | undefined;
}

export class DcpSession {
  private cached?: DcpRuntimeState;
  private epoch = 0;
  private revision = 0;
  private watermark = IDLE_WATERMARK;
  private lastModelKey?: string;
  private lastEconomics?: ContextPlan["economics"];
  private snapshot?: {
    sessionId: string;
    leafId: string | null;
    modelKey?: string;
    blocks: ReadonlyMap<string, VisibleContextBlock>;
  };

  private pi: ExtensionAPI;
  public config: PiDcpConfig;
  private options?: DcpSessionOptions;

  constructor(pi: ExtensionAPI, config: PiDcpConfig, options?: DcpSessionOptions) {
    this.pi = pi;
    this.config = config;
    this.options = options;
  }

  endTurn = () => {
    this.epoch++;
    this.snapshot = undefined;
  };
  reset = () => {
    this.endTurn();
    this.watermark = IDLE_WATERMARK;
    this.cached = undefined;
    this.lastEconomics = undefined;
  };
  invalidate = () => {
    this.cached = undefined;
  };
  enabled = (ctx: ExtensionContext) => isDcpEnabledForModel(this.config, modelKeyOf(ctx));
  policy = (ctx: ExtensionContext) => resolvePolicy(this.config, modelKeyOf(ctx));
  requiredObligations = (ctx: ExtensionContext) => this.options?.requiredObligations?.(ctx);
  economicsDiagnostic = () => this.lastEconomics;

  history({ sessionManager }: ExtensionContext) {
    const [leafId, branch] = [sessionManager.getLeafId(), sessionManager.getBranch()];
    if (this.cached?.leafId !== leafId || this.cached.branchEntryCount !== branch.length) {
      this.revision = Math.max(this.revision + 1, branch.length);
      this.cached = buildRuntimeStateFromBranch(branch, leafId, this.revision);
    }
    return this.cached;
  }

  refresh(ctx: ExtensionContext) {
    this.cached = undefined;
    const state = this.history(ctx);
    if (ctx.hasUI) {
      const blocks = state.timelineSlots.filter((s) => s.kind === "block");
      const saved = blocks.reduce((sum, b) => sum + Math.max(0, b.estimatedSavedChars), 0);
      const text = blocks.length
        ? `DCP: ${blocks.length} blk${blocks.length > 1 ? "s" : ""} (~${formatTokenCount(estimateTokensFromChars(saved))} tok saved)`
        : undefined;
      ctx.ui.setStatus("pi-dcp", this.config.ui.showStatusBar ? text : undefined);
    }
    return state;
  }

  commit(ctx: ExtensionContext, record: DcpBlockRecord) {
    this.pi.appendEntry(DCP_CUSTOM_TYPE, record);
    this.watermark = IDLE_WATERMARK;
    return this.refresh(ctx);
  }

  request(ctx: ExtensionContext) {
    const [epoch, sid, model] = [this.epoch, ctx.sessionManager.getSessionId(), modelKeyOf(ctx)];
    return () =>
      this.epoch === epoch &&
      ctx.sessionManager.getSessionId() === sid &&
      modelKeyOf(ctx) === model;
  }

  readable(ctx: ExtensionContext) {
    const s = this.snapshot;
    if (
      s &&
      s.sessionId === ctx.sessionManager.getSessionId() &&
      s.modelKey === modelKeyOf(ctx) &&
      (s.leafId === null || ctx.sessionManager.getBranch().some((e) => e.id === s.leafId))
    ) {
      return s.blocks;
    }
  }

  context(ctx: ExtensionContext, input: AgentMessage[]) {
    this.endTurn();
    const modelKey = modelKeyOf(ctx);
    if (modelKey !== this.lastModelKey)
      [this.watermark, this.lastModelKey] = [IDLE_WATERMARK, modelKey];
    if (!this.enabled(ctx)) return;
    const contextUsage = ctx.getContextUsage?.();
    const state = this.history(ctx);
    const compat = ctx.model?.compat;
    const policy = resolvePolicy(this.config, modelKey, contextUsage?.contextWindow);
    let plan = planContextProjection(input, state, policy, {
      contextUsage,
      watermark: this.watermark,
      createdAt: typeof this.pi.appendEntry === "function" ? Date.now() : undefined,
      codemodeActive: this.pi.getActiveTools?.()?.includes("codemode"),
      requiresAssistantAfterToolResult:
        !!compat &&
        "requiresAssistantAfterToolResult" in compat &&
        compat.requiresAssistantAfterToolResult === true,
    });
    if (policy.pressure.reminderTiming !== "legacy") {
      const replayed = replayCooldownFacts(ctx.sessionManager.getBranch(), state);
      const stepTokens = resolveCooldownStep(policy.pressure, contextUsage?.contextWindow);
      const ticks = policy.pressure.iterationNudgeThreshold;
      const candidateSpan = findClosedCandidateSpan(state, {
        locatorMode: policy.locatorMode,
        visibleBlocks: plan.visibleBlocks,
      });
      const provided = this.options?.evidenceProvider?.({
        state,
        plan,
        mark: replayed.ok ? replayed.mark : undefined,
        compatible: replayed.ok,
        candidateSpan,
        stepTokens,
        ticks,
      });
      const evidence: EconomicEvidence | undefined = provided
        ? {
            ...provided,
            closed: provided.closed ?? candidateSpan !== undefined,
            span: provided.span ?? candidateSpan,
          }
        : candidateSpan
          ? { closed: true, span: candidateSpan }
          : undefined;
      plan = applyEconomicGate(plan, state, {
        mode: policy.pressure.reminderTiming,
        mark: replayed.ok ? replayed.mark : undefined,
        compatible: replayed.ok,
        stepTokens,
        ticks,
        evidence,
      }).plan;
    }
    this.lastEconomics = plan.economics;
    if (plan.visibleBlocks) {
      this.snapshot = {
        sessionId: ctx.sessionManager.getSessionId(),
        leafId: state.leafId,
        modelKey,
        blocks: plan.visibleBlocks,
      };
    }
    if (plan.pendingNudge && plan.finish) {
      let written = false;
      try {
        this.pi.appendEntry(DCP_NUDGE_CUSTOM_TYPE, plan.pendingNudge);
        written = true;
      } catch {}
      if (plan.finish(written)) {
        this.cached = undefined;
        deliver(plan.messages, plan.pendingNudge);
        this.watermark = plan.pressure!.deliveryWatermark;
      }
    } else if (plan.pressure) this.watermark = plan.pressure.watermark;
    return { messages: plan.messages };
  }
}
