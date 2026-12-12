import { resolveModelPolicy } from "./config.ts";
import {
  computeIdSpaceMetrics,
  estimateBlockSummaryChars,
  renderIdSpaceSnapshot,
  type IdSpaceMetrics,
} from "./id-space.ts";
import { formatPressureNudge, type PressureLevel, type PressureTriggerKind } from "./prompts.ts";
import { estimateTokensFromChars } from "./tokens.ts";
import { isHumanUserMessage } from "./tree-store.ts";
import type {
  ContextLimitValue,
  DcpContextUsage,
  DcpRuntimeState,
  DcpNudgeEventV1,
  PiDcpConfig,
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
  contextWindow: number | undefined,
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
  modelKey?: string,
): ResolvedContextLimits {
  const contextWindow =
    contextUsage && Number.isFinite(contextUsage.contextWindow) && contextUsage.contextWindow > 0
      ? contextUsage.contextWindow
      : undefined;

  const resolveOne = (
    perModel: Record<string, ContextLimitValue>,
    globalLimit: ContextLimitValue | undefined,
    fallbackPercent: number,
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
    chars += estimateBlockSummaryChars(block);
  }
  return estimateTokensFromChars(chars);
}

export function evaluateContextThresholds(
  limits: PiDcpConfig["contextLimits"],
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string,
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
    assistantStepsSinceUser?: number,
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

  /** Evaluate against a local copy; only the request hook commits the real watermark. */
  fork(): DcpNudgeTracker {
    const copy = new DcpNudgeTracker();
    copy.baseline = this.baseline;
    copy.lastIterationSteps = this.lastIterationSteps;
    return copy;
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
    assistantStepsSinceUser?: number,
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
 * Pure pressure evaluation: resolve thresholds and apply the gates against a local watermark.
 */
export function evaluateContextPressure(
  limits: PiDcpConfig["contextLimits"],
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  tracker: DcpNudgeTracker,
  assistantStepsSinceUser: number,
  modelKey?: string,
  validationOptions?: ValidationOptions,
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

  if (
    !limits.enabled ||
    !contextUsage ||
    contextUsage.tokens == null ||
    !Number.isFinite(rawTokens) ||
    rawTokens < 0
  ) {
    return base;
  }

  const { min, max } = resolveContextLimits(limits, contextUsage, modelKey);
  const watermark = tracker.fork();
  watermark.syncWithState(contextUsage, metrics.topBlockCount, min, assistantStepsSinceUser);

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
    metrics.safeTopBlockCount >= 2;
  if (!hasYield) {
    return { ...resolved, gatedByLowYield: true };
  }

  if (overMaxLimit) {
    return { ...resolved, level: "critical", triggerKind: "critical" };
  }

  const stepPercent = typeof limits.nudgeStepPercent === "number" ? limits.nudgeStepPercent : 0;
  const stepTokens = typeof limits.nudgeStepTokens === "number" ? limits.nudgeStepTokens : 0;
  const percent = resolved.usagePercent;

  const iterationSteps = watermark.getIterationSteps();
  const iterationDue =
    assistantStepsSinceUser >= limits.iterationNudgeThreshold &&
    (iterationSteps === null ||
      assistantStepsSinceUser - iterationSteps >= limits.iterationNudgeThreshold);

  const baseline = watermark.getBaseline();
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
    (stepTokens > 0 && deltaTokens >= stepTokens) ||
    (stepPercent > 0 && deltaPercent >= stepPercent);

  if (grewByStep) {
    return { ...resolved, level: "soft", triggerKind: "soft" };
  }
  if (iterationDue) {
    return { ...resolved, level: "soft", triggerKind: "iteration" };
  }
  return resolved;
}

export interface NudgePressure {
  evaluation: PressureEvaluation;
  assistantSteps: number;
}

export function evaluateNudgePressure(
  state: DcpRuntimeState,
  config: PiDcpConfig,
  tracker: DcpNudgeTracker,
  usage: DcpContextUsage,
  modelKey?: string,
): NudgePressure {
  let assistantSteps = 0;
  for (let i = state.orderedMessages.length - 1; i >= 0; i--) {
    const node = state.orderedMessages[i];
    if (isHumanUserMessage(state, node)) break;
    if (node.role === "assistant") assistantSteps++;
  }
  const policy = resolveModelPolicy(config, modelKey);
  const evaluation = evaluateContextPressure(
    policy.contextLimits,
    state,
    usage,
    tracker,
    assistantSteps,
    modelKey,
  );
  return { evaluation, assistantSteps };
}

export function createNudgeEvent(
  afterEntryId: string,
  deliveryStrategy: DcpNudgeEventV1["deliveryStrategy"],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  { evaluation, assistantSteps }: NudgePressure,
  createdAt: number,
  modelKey?: string,
  codemodeActive?: boolean,
): DcpNudgeEventV1 | undefined {
  const { triggerKind, rawTokens, resolvedMin, resolvedMax, contextWindow, usagePercent, metrics } =
    evaluation;
  if (triggerKind === "none") return undefined;
  const policy = resolveModelPolicy(config, modelKey);
  const requestKey = `context-pressure:${afterEntryId}`;
  return {
    version: 1,
    eventId: requestKey,
    source: "pi-dcp",
    kind: "context-pressure",
    trigger: triggerKind,
    afterEntryId,
    requestKey,
    createdAt,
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
      inlineReferencesEnabled: config.inlineReferences.enabled,
      codemodeActive,
      idSpaceSnapshot: renderIdSpaceSnapshot(state, {
        includePriority: true,
        heading: "--- Current ID Space ---",
        blockMergeDominancePercent: policy.contextLimits.blockMergeDominancePercent,
        minCompressibleTokens: policy.contextLimits.minCompressibleTokens,
      }),
    }),
  };
}

/** Only call after the append has succeeded, or to sync resets on a non-triggering request. */
export function commitNudgePressure(
  tracker: DcpNudgeTracker,
  usage: DcpContextUsage,
  { evaluation, assistantSteps }: NudgePressure,
  emitted: boolean,
): void {
  tracker.syncWithState(
    usage,
    evaluation.metrics.topBlockCount,
    evaluation.resolvedMin,
    assistantSteps,
  );
  if (emitted) tracker.recordTrigger(usage, evaluation.metrics.topBlockCount, assistantSteps);
}
