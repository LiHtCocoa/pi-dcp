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

type ContextLimits = PiDcpConfig["contextLimits"];

export interface ResolvedContextLimits {
  min: number | undefined;
  max: number | undefined;
}

/** Converts a percentage knob into tokens; undefined unless the percentage and window are usable. */
function percentOfWindow(percent: number, contextWindow: number | undefined): number | undefined {
  if (!Number.isFinite(percent) || percent <= 0 || percent > 100) return undefined;
  const window = contextWindow ?? 0;
  if (!Number.isFinite(window) || window <= 0) return undefined;
  return Math.round((percent / 100) * window);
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
  return percentOfWindow(Number.parseFloat(match[1]), contextWindow);
}

/**
 * Resolves the soft/critical token thresholds: a per-model override wins outright, otherwise the
 * tighter of the global absolute limit and `*ContextPercent` of the window (so the percentage knobs
 * are never shadowed by the absolute defaults); a monotonicity guard then keeps `min < max`.
 */
export function resolveContextLimits(
  limits: ContextLimits,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string,
): ResolvedContextLimits {
  const window = contextUsage?.contextWindow;

  const resolveOne = (
    perModel: Record<string, ContextLimitValue>,
    globalLimit: ContextLimitValue | undefined,
    fallbackPercent: number,
  ): number | undefined => {
    const override = modelKey ? resolveContextTokenLimit(perModel[modelKey], window) : undefined;
    if (override !== undefined) return override;

    const absolute = resolveContextTokenLimit(globalLimit, window);
    const fromPercent = percentOfWindow(fallbackPercent, window);
    if (absolute !== undefined && fromPercent !== undefined) return Math.min(absolute, fromPercent);
    return absolute ?? fromPercent;
  };

  let min = resolveOne(limits.modelMinLimits, limits.minContextLimit, limits.minContextPercent);
  const max = resolveOne(limits.modelMaxLimits, limits.maxContextLimit, limits.maxContextPercent);
  if (min === undefined || max === undefined || min < max) return { min, max };

  // Keep the configured min/max ratio so both knobs still scale, then force min strictly below max.
  const { minContextPercent: minPct, maxContextPercent: maxPct } = limits;
  const scaled =
    minPct > 0 && maxPct > 0 ? Math.round(max * (minPct / maxPct)) : Math.round(max * 0.5);
  min = Math.max(1, Math.min(scaled, max - 1));
  return { min, max };
}

/**
 * Token footprint of the active top-level summaries, subtracted by `summaryBuffer` before the max
 * threshold check so an over-long folded prefix cannot cascade into emergency compression.
 */
export function estimateActiveSummaryTokens(state: DcpRuntimeState): number {
  let chars = 0;
  for (const slot of state.timelineSlots) {
    if (slot.kind === "block") chars += estimateBlockSummaryChars(slot);
  }
  return estimateTokensFromChars(chars);
}

function usagePercentOf(contextUsage: DcpContextUsage, rawTokens: number): number {
  if (typeof contextUsage.percent === "number" && Number.isFinite(contextUsage.percent)) {
    return contextUsage.percent;
  }
  const window = contextUsage.contextWindow;
  if (!Number.isFinite(window) || window <= 0) return 0;
  return (rawTokens / window) * 100;
}

/** Both pressure APIs compare raw usage to the soft limit and buffered usage to the ceiling. */
function pressureView(
  limits: ContextLimits,
  state: DcpRuntimeState,
  usage: DcpContextUsage | undefined,
  modelKey?: string,
) {
  const rawTokens = usage?.tokens ?? 0;
  const { min, max } =
    limits.enabled && usage?.tokens != null
      ? resolveContextLimits(limits, usage, modelKey)
      : { min: undefined, max: undefined };
  const buffer = limits.summaryBuffer && max !== undefined ? estimateActiveSummaryTokens(state) : 0;
  return {
    rawTokens,
    effectiveTokensForMax: buffer > 0 ? Math.max(0, rawTokens - buffer) : rawTokens,
    contextWindow: usage?.contextWindow ?? 0,
    usagePercent: usage ? usagePercentOf(usage, rawTokens) : 0,
    resolvedMin: min,
    resolvedMax: max,
  };
}

type PressureView = ReturnType<typeof pressureView>;

function crossedLimits(view: PressureView) {
  const { rawTokens, effectiveTokensForMax, resolvedMin, resolvedMax } = view;
  return {
    overMinLimit: resolvedMin !== undefined && rawTokens >= resolvedMin,
    overMaxLimit: resolvedMax !== undefined && effectiveTokensForMax >= resolvedMax,
  };
}

export function evaluateContextThresholds(
  limits: ContextLimits,
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string,
) {
  return crossedLimits(pressureView(limits, state, contextUsage, modelKey));
}

/** Incremental-watermark baseline captured at the moment a nudge fires. */
export interface NudgeBaseline {
  tokens: number;
  percent: number;
  topBlockCount: number;
}

export interface PressureEvaluation extends PressureView {
  level: PressureLevel;
  triggerKind: PressureTriggerKind;
  metrics: IdSpaceMetrics;
  /** True when a threshold was crossed but there is nothing worth compressing. */
  gatedByLowYield: boolean;
}

/**
 * Session-scoped pressure tracker: the incremental watermark (tokens/percent/blocks at the last
 * trigger) plus the last iteration-nudge step count — never a rendered snapshot, never session
 * JSONL — so every non-triggering turn stays byte-stable for prompt caching.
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
   * Resets the watermark when the state changed shape: `topBlockCount` moved (a `compress` created a
   * block, or `/tree` switched branch), usage dropped >10% below the baseline (built-in compaction
   * or trim), or usage fell below the soft threshold. A step count shrinking below the last
   * iteration nudge's means a new user turn, so the iteration gate is re-armed.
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

    const stale =
      baseline.topBlockCount !== topBlockCount ||
      usage.tokens < baseline.tokens * 0.9 ||
      (resolvedMin !== undefined && usage.tokens < resolvedMin);
    if (stale) this.clear();
  }

  clear(): void {
    this.baseline = null;
    this.lastIterationSteps = null;
  }
}

/** Soft tier: a step knob grew since the watermark, or the iteration gate is due. */
function softTriggerKind(
  limits: ContextLimits,
  view: PressureView,
  watermark: DcpNudgeTracker,
  assistantStepsSinceUser: number,
): PressureTriggerKind {
  const threshold = limits.iterationNudgeThreshold;
  const iterationSteps = watermark.getIterationSteps();
  const iterationDue =
    assistantStepsSinceUser >= threshold &&
    (iterationSteps === null || assistantStepsSinceUser - iterationSteps >= threshold);

  const baseline = watermark.getBaseline();
  // No watermark yet: crossing the soft range for the first time is news at any step size.
  if (baseline === null) return iterationDue ? "iteration" : "soft";

  const stepTokens = limits.nudgeStepTokens ?? 0;
  const stepPercent = limits.nudgeStepPercent ?? 0;
  const grewByTokens = stepTokens > 0 && view.rawTokens - baseline.tokens >= stepTokens;
  const grewByPercent = stepPercent > 0 && view.usagePercent - baseline.percent >= stepPercent;
  if (grewByTokens || grewByPercent) return "soft";

  return iterationDue ? "iteration" : "none";
}

/** Pure: resolve thresholds and apply the gates against a local watermark. */
export function evaluateContextPressure(
  limits: ContextLimits,
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  tracker: DcpNudgeTracker,
  assistantStepsSinceUser: number,
  modelKey?: string,
  validationOptions?: ValidationOptions,
): PressureEvaluation {
  const metrics = computeIdSpaceMetrics(state, validationOptions);
  // Report the host's observation even when disabled or invalid; only valid usage drives gates.
  const valid =
    contextUsage &&
    contextUsage.tokens != null &&
    Number.isFinite(contextUsage.tokens) &&
    contextUsage.tokens >= 0;
  const view = pressureView(
    valid ? limits : { ...limits, enabled: false },
    state,
    contextUsage,
    modelKey,
  );
  const evaluation: PressureEvaluation = {
    ...view,
    level: "none",
    triggerKind: "none",
    metrics,
    gatedByLowYield: false,
  };
  if (!valid || !limits.enabled) return evaluation;

  const { overMinLimit, overMaxLimit } = crossedLimits(view);

  // Below both thresholds there is nothing to nag about, gated or not
  if (!overMinLimit && !overMaxLimit) return evaluation;

  // Net-yield gate: without compressible prefix content (and without 2+ blocks to merge)
  // any nudge would be busywork, even past the critical threshold.
  const hasYield =
    metrics.compressibleActiveTokens >= limits.minCompressibleTokens ||
    metrics.safeTopBlockCount >= 2;
  if (!hasYield) return { ...evaluation, gatedByLowYield: true };

  if (overMaxLimit) return { ...evaluation, level: "critical", triggerKind: "critical" };

  // The real watermark advances only in commitNudgePressure.
  const watermark = tracker.fork();
  watermark.syncWithState(
    contextUsage,
    metrics.topBlockCount,
    view.resolvedMin,
    assistantStepsSinceUser,
  );
  const triggerKind = softTriggerKind(limits, view, watermark, assistantStepsSinceUser);
  return triggerKind === "none" ? evaluation : { ...evaluation, level: "soft", triggerKind };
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
  const limits = policy.contextLimits;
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
        blockMergeDominancePercent: limits.blockMergeDominancePercent,
        minCompressibleTokens: limits.minCompressibleTokens,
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
  const { metrics, resolvedMin } = evaluation;
  tracker.syncWithState(usage, metrics.topBlockCount, resolvedMin, assistantSteps);
  if (emitted) tracker.recordTrigger(usage, metrics.topBlockCount, assistantSteps);
}
