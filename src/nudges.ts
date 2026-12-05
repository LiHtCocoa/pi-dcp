import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  computeIdSpaceMetrics,
  renderIdSpaceSnapshot,
  type IdSpaceMetrics,
} from "./id-space.ts";
import { formatPressureNudge, type PressureLevel, type PressureTriggerKind } from "./prompts.ts";
import { estimateTokensFromChars } from "./tokens.ts";
import type {
  ContextLimitValue,
  DcpContextUsage,
  DcpRuntimeState,
  MessageContentBlock,
  PiDcpConfig,
  StandardAgentMessage,
} from "./types.ts";
import type { ValidationOptions } from "./validator.ts";

export type { PressureLevel, PressureTriggerKind };

export interface ResolvedContextLimits {
  min: number | undefined;
  max: number | undefined;
}

/**
 * Resolves a context limit value (absolute token count or percentage string like "80%")
 * into an absolute token count.
 */
export function resolveContextTokenLimit(
  value: ContextLimitValue | undefined,
  contextWindow: number | undefined
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  }
  const match = value.trim().match(/^(\d+(?:\.\d+)?)%$/);
  if (!match) return undefined;
  const pct = Number.parseFloat(match[1]);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return undefined;
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  return Math.round((pct / 100) * contextWindow);
}

/**
 * Resolves the soft/critical token thresholds.
 *
 *   1. Per-model override (`modelMinLimits` / `modelMaxLimits[provider/modelId]`) wins outright.
 *   2. Otherwise the tighter of the global absolute limit and `*ContextPercent` of the window.
 *      Taking the smaller value is what keeps `minContextPercent` / `maxContextPercent` from
 *      being permanently shadowed by the global absolute defaults.
 *   3. A monotonicity guard keeps `min < max` even for hand-written per-model overrides.
 */
export function resolveContextLimits(
  limits: PiDcpConfig["contextLimits"],
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string
): ResolvedContextLimits {
  const contextWindow =
    contextUsage && Number.isFinite(contextUsage.contextWindow) && contextUsage.contextWindow > 0
      ? contextUsage.contextWindow
      : undefined;

  const resolveOne = (
    perModel: Record<string, ContextLimitValue>,
    globalLimit: ContextLimitValue | undefined,
    fallbackPercent: number
  ): number | undefined => {
    if (modelKey && perModel[modelKey] !== undefined) {
      const resolved = resolveContextTokenLimit(perModel[modelKey], contextWindow);
      if (resolved !== undefined) return resolved;
    }
    const absVal = resolveContextTokenLimit(globalLimit, contextWindow);
    const pctVal =
      contextWindow !== undefined && fallbackPercent > 0 && fallbackPercent <= 100
        ? Math.round((fallbackPercent / 100) * contextWindow)
        : undefined;
    if (absVal !== undefined && pctVal !== undefined) return Math.min(absVal, pctVal);
    return absVal ?? pctVal;
  };

  let min = resolveOne(limits.modelMinLimits, limits.minContextLimit, limits.minContextPercent);
  const max = resolveOne(limits.modelMaxLimits, limits.maxContextLimit, limits.maxContextPercent);

  if (min !== undefined && max !== undefined && min >= max) {
    const minPercent = limits.minContextPercent;
    const maxPercent = limits.maxContextPercent;
    const corrected =
      minPercent > 0 && maxPercent > 0
        ? Math.round(max * (minPercent / maxPercent))
        : Math.round(max * 0.5);
    min = Math.max(1, Math.min(corrected, max - 1));
  }

  return { min, max };
}

/**
 * Estimates token footprint of active top-level compression summaries (via `estimateTokensFromChars`)
 * so `summaryBuffer` can subtract them when checking the max threshold, preventing
 * cascading emergency-compression loops.
 */
export function estimateActiveSummaryTokens(state: DcpRuntimeState): number {
  let chars = 0;
  for (const slot of state.timelineSlots) {
    if (slot.kind !== "block") continue;
    const block = state.blocksById.get(slot.blockId);
    if (!block) continue;
    chars += block.title.length + block.summary.length + 64;
  }
  return estimateTokensFromChars(chars);
}

export function evaluateContextThresholds(
  limits: PiDcpConfig["contextLimits"],
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string
): { overMinLimit: boolean; overMaxLimit: boolean } {
  if (!limits.enabled || !contextUsage || contextUsage.tokens == null) {
    return { overMinLimit: false, overMaxLimit: false };
  }

  const { min, max } = resolveContextLimits(limits, contextUsage, modelKey);
  const rawTokens = contextUsage.tokens;
  const overMinLimit = min !== undefined ? rawTokens >= min : false;

  let effectiveTokensForMax = rawTokens;
  if (limits.summaryBuffer && max !== undefined) {
    const summaryTokens = estimateActiveSummaryTokens(state);
    if (summaryTokens > 0) {
      effectiveTokensForMax = Math.max(0, rawTokens - summaryTokens);
    }
  }
  const overMaxLimit = max !== undefined ? effectiveTokensForMax >= max : false;

  return { overMinLimit, overMaxLimit };
}

/** Incremental-watermark baseline captured at the moment a nudge fires. */
export interface NudgeBaseline {
  tokens: number;
  percent: number;
  topBlockCount: number;
}

export interface PressureEvaluation {
  level: PressureLevel;
  triggerKind: PressureTriggerKind;
  rawTokens: number;
  effectiveTokensForMax: number;
  contextWindow: number;
  usagePercent: number;
  resolvedMin: number | undefined;
  resolvedMax: number | undefined;
  metrics: IdSpaceMetrics;
  /** True when a threshold was crossed but there is nothing worth compressing. */
  gatedByLowYield: boolean;
}

/**
 * Session-scoped pressure tracker.
 *
 * It stores only the incremental watermark (tokens/percent/blocks at the last trigger) plus the
 * step count of the last iteration nudge — never a rendered snapshot, never anything written to
 * the session JSONL. That keeps every non-triggering turn byte-stable for prompt caching.
 */
export class DcpNudgeTracker {
  private baseline: NudgeBaseline | null = null;
  private lastIterationSteps: number | null = null;

  getBaseline(): NudgeBaseline | null {
    return this.baseline;
  }

  recordTrigger(
    usage: DcpContextUsage,
    topBlockCount: number,
    assistantStepsSinceUser?: number
  ): void {
    if (usage.tokens == null) return;
    this.baseline = {
      tokens: usage.tokens,
      // Derive from tokens/window when the host reports `percent: null`, otherwise the
      // next delta would be measured against 0 and every turn would re-trigger.
      percent: usagePercentOf(usage, usage.tokens),
      topBlockCount,
    };
    if (assistantStepsSinceUser !== undefined) {
      this.lastIterationSteps = assistantStepsSinceUser;
    }
  }

  /** Steps since the previous iteration nudge (null when none fired yet). */
  getIterationSteps(): number | null {
    return this.lastIterationSteps;
  }

  /**
   * Resets the watermark when the underlying state changed shape:
   * - `topBlockCount` differs (a `compress` created a block, or `/tree` switched branch)
   * - usage dropped more than 10% below the baseline (built-in compaction or trim)
   * - usage fell back below the soft threshold
   *
   * `assistantStepsSinceUser` is optional: when it shrinks below the last iteration nudge's
   * step count, a new user turn started, so the iteration gate is re-armed for that turn.
   */
  syncWithState(
    usage: DcpContextUsage,
    topBlockCount: number,
    resolvedMin: number | undefined,
    assistantStepsSinceUser?: number
  ): void {
    if (
      assistantStepsSinceUser !== undefined &&
      this.lastIterationSteps !== null &&
      assistantStepsSinceUser < this.lastIterationSteps
    ) {
      this.lastIterationSteps = null;
    }

    const baseline = this.baseline;
    if (!baseline || usage.tokens == null) return;

    const dropped = usage.tokens < baseline.tokens * 0.9;
    const belowMin = resolvedMin !== undefined && usage.tokens < resolvedMin;
    if (baseline.topBlockCount !== topBlockCount || dropped || belowMin) {
      this.clear();
    }
  }

  clear(): void {
    this.baseline = null;
    this.lastIterationSteps = null;
  }
}

function usagePercentOf(contextUsage: DcpContextUsage, rawTokens: number): number {
  if (typeof contextUsage.percent === "number" && Number.isFinite(contextUsage.percent)) {
    return contextUsage.percent;
  }
  const window = contextUsage.contextWindow;
  if (!Number.isFinite(window) || window <= 0) return 0;
  return (rawTokens / window) * 100;
}

/**
 * Pure pressure evaluation: resolves thresholds, syncs the watermark, applies the net-yield gate
 * and decides whether this turn should nag — without mutating anything except the tracker.
 */
export function evaluateContextPressure(
  limits: PiDcpConfig["contextLimits"],
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  tracker: DcpNudgeTracker,
  assistantStepsSinceUser: number,
  modelKey?: string,
  validationOptions?: ValidationOptions
): PressureEvaluation {
  const metrics = computeIdSpaceMetrics(state, validationOptions);
  const rawTokens = contextUsage?.tokens ?? 0;
  const contextWindow = contextUsage?.contextWindow ?? 0;

  const base: PressureEvaluation = {
    level: "none",
    triggerKind: "none",
    rawTokens,
    effectiveTokensForMax: rawTokens,
    contextWindow,
    usagePercent: contextUsage ? usagePercentOf(contextUsage, rawTokens) : 0,
    resolvedMin: undefined,
    resolvedMax: undefined,
    metrics,
    gatedByLowYield: false,
  };

  if (!limits.enabled || limits.nudgeMode === "off" || !contextUsage || contextUsage.tokens == null) {
    return base;
  }

  const { min, max } = resolveContextLimits(limits, contextUsage, modelKey);
  tracker.syncWithState(contextUsage, metrics.topBlockCount, min, assistantStepsSinceUser);

  let effectiveTokensForMax = rawTokens;
  if (limits.summaryBuffer && max !== undefined) {
    const summaryTokens = estimateActiveSummaryTokens(state);
    if (summaryTokens > 0) {
      effectiveTokensForMax = Math.max(0, rawTokens - summaryTokens);
    }
  }

  const overMinLimit = min !== undefined && rawTokens >= min;
  const overMaxLimit = max !== undefined && effectiveTokensForMax >= max;

  const resolved: PressureEvaluation = {
    ...base,
    effectiveTokensForMax,
    resolvedMin: min,
    resolvedMax: max,
  };

  // Below both thresholds there is nothing to nag about, gated or not
  if (!overMinLimit && !overMaxLimit) {
    return resolved;
  }

  // Net-yield gate: without compressible prefix content (and without 2+ blocks to merge)
  // any nudge would be busywork, even past the critical threshold.
  const hasYield =
    metrics.compressibleActiveTokens >= limits.minCompressibleTokens ||
    metrics.topBlockCount >= 2;
  if (!hasYield) {
    return { ...resolved, gatedByLowYield: true };
  }

  if (overMaxLimit) {
    return { ...resolved, level: "critical", triggerKind: "critical" };
  }

  if (limits.nudgeMode === "ceiling-only") {
    return resolved;
  }

  const stepPercent = typeof limits.nudgeStepPercent === "number" ? limits.nudgeStepPercent : 0;
  const stepTokens = typeof limits.nudgeStepTokens === "number" ? limits.nudgeStepTokens : 0;
  const percent = resolved.usagePercent;

  const iterationDue =
    assistantStepsSinceUser >= limits.iterationNudgeThreshold &&
    (tracker.getIterationSteps() === null ||
      assistantStepsSinceUser - (tracker.getIterationSteps() ?? 0) >= limits.iterationNudgeThreshold);

  const baseline = tracker.getBaseline();
  if (baseline === null) {
    return {
      ...resolved,
      level: "soft",
      triggerKind: iterationDue ? "iteration" : "soft",
    };
  }

  const deltaTokens = rawTokens - baseline.tokens;
  const deltaPercent = percent - baseline.percent;
  const grewByStep =
    (stepTokens > 0 && deltaTokens >= stepTokens) || (stepPercent > 0 && deltaPercent >= stepPercent);

  if (grewByStep) {
    return { ...resolved, level: "soft", triggerKind: "soft" };
  }
  if (iterationDue) {
    return { ...resolved, level: "soft", triggerKind: "iteration" };
  }
  return resolved;
}

export interface NudgeCandidateItem {
  kind: "synthetic_block" | "active_message" | "passthrough";
  entryId?: string;
  message: AgentMessage;
}

export function hasExistingNudge(message: AgentMessage): boolean {
  if (!("content" in message)) return false;
  const content = (message as StandardAgentMessage).content;
  if (typeof content === "string") {
    return content.includes("<dcp-system-reminder>");
  }
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      part.type === "text" &&
      typeof (part as { text?: unknown }).text === "string" &&
      (part as { text: string }).text.includes("<dcp-system-reminder>")
  );
}

/**
 * Merges nudge text into an existing user or assistant message without creating a
 * standalone synthetic assistant message.
 * - If the message already has a `text` part, appends `\n\n<nudge>` to the last text part.
 * - If an assistant message contains only `toolCall` parts, inserts a text part
 *   immediately before the first `toolCall`.
 */
export function appendNudgeToMessage(
  message: StandardAgentMessage,
  nudgeText: string
): StandardAgentMessage {
  const cloned = structuredClone(message);
  const content = cloned.content;

  if (typeof content === "string") {
    return { ...cloned, content: `${content}\n\n${nudgeText}` } as StandardAgentMessage;
  }

  if (!Array.isArray(content)) {
    return cloned;
  }

  const blocks = [...(content as MessageContentBlock[])];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const blk = blocks[i];
    if (blk && blk.type === "text" && typeof (blk as { text?: unknown }).text === "string") {
      blocks[i] = {
        ...blk,
        text: `${(blk as { text: string }).text}\n\n${nudgeText}`,
      } as MessageContentBlock;
      return { ...cloned, content: blocks } as StandardAgentMessage;
    }
  }

  const firstToolCallIdx = blocks.findIndex((blk) => blk && blk.type === "toolCall");
  if (firstToolCallIdx !== -1) {
    blocks.splice(firstToolCallIdx, 0, { type: "text", text: nudgeText });
    return { ...cloned, content: blocks } as StandardAgentMessage;
  }

  blocks.push({ type: "text", text: nudgeText });
  return { ...cloned, content: blocks } as StandardAgentMessage;
}

function isInjectableActive(item: NudgeCandidateItem): boolean {
  if (item.kind !== "active_message" || !item.entryId) return false;
  const role = item.message.role;
  return role === "user" || role === "assistant";
}

function countAssistantStepsSinceUser(items: NudgeCandidateItem[]): number {
  let steps = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "passthrough") continue;
    if (item.message.role === "user") break;
    if (item.message.role === "assistant" && item.kind === "active_message") steps++;
  }
  return steps;
}

/**
 * Stage 4 of the projection pipeline: evaluate pressure, and when a nudge is due render a
 * single reminder carrying the full authoritative ID space onto the current tail message.
 *
 * Only the tail is ever touched: earlier turns keep their exact bytes (prompt-cache friendly),
 * and no snapshot is persisted into history.
 */
export function applyAnchoredNudges<T extends NudgeCandidateItem>(
  items: T[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  tracker: DcpNudgeTracker,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string
): T[] {
  const limits = config.contextLimits;
  if (!limits.enabled || limits.nudgeMode === "off" || !contextUsage || items.length === 0) {
    return items;
  }

  let tailIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (isInjectableActive(items[i])) {
      tailIdx = i;
      break;
    }
  }
  if (tailIdx === -1) return items;

  const assistantSteps = countAssistantStepsSinceUser(items);
  const evaluation = evaluateContextPressure(
    limits,
    state,
    contextUsage,
    tracker,
    assistantSteps,
    modelKey
  );
  if (evaluation.triggerKind === "none") {
    return items;
  }

  // A message that already carries a reminder (e.g. re-projected on the next turn) must not
  // receive a second one; recover the watermark instead so the next step gate still works.
  if (!items[tailIdx].entryId || hasExistingNudge(items[tailIdx].message)) {
    tracker.recordTrigger(contextUsage, evaluation.metrics.topBlockCount, assistantSteps);
    return items;
  }

  // Injection target: critical always lands on the tail. For a soft nudge with `nudgeForce:
  // "soft"` on a user tail, prefer the adjacent assistant message so the reminder reads as
  // context-management metadata rather than user intent.
  let targetIdx = tailIdx;
  if (evaluation.triggerKind !== "critical" && limits.nudgeForce === "soft") {
    if (items[tailIdx].message.role === "user") {
      for (let i = tailIdx - 1; i >= 0; i--) {
        const candidate = items[i];
        if (candidate.kind !== "active_message") continue;
        if (candidate.message.role === "assistant") {
          targetIdx = i;
          break;
        }
      }
    }
  }

  // The fallback assistant may already be reminded; never double-inject
  if (hasExistingNudge(items[targetIdx].message)) {
    tracker.recordTrigger(contextUsage, evaluation.metrics.topBlockCount, assistantSteps);
    return items;
  }

  const nudgeText = formatPressureNudge({
    triggerKind: evaluation.triggerKind,
    rawTokens: evaluation.rawTokens,
    softTarget: evaluation.resolvedMin ?? 0,
    ceiling: evaluation.resolvedMax ?? evaluation.contextWindow,
    assistantSteps,
    idSpaceSnapshot: renderIdSpaceSnapshot(state, {
      includePriority: true,
      heading: "--- Current ID Space ---",
    }),
    promptOverrides: config.prompts.pressure,
  });

  tracker.recordTrigger(contextUsage, evaluation.metrics.topBlockCount, assistantSteps);

  const result = [...items];
  result[targetIdx] = {
    ...items[targetIdx],
    message: appendNudgeToMessage(
      items[targetIdx].message as StandardAgentMessage,
      nudgeText
    ),
  } as T;
  return result;
}
