import { parseContextLimit, resolveModelPolicy } from "./config.ts";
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
  DcpNudgeEventV1,
  DcpRuntimeState,
  PiDcpConfig,
} from "./types.ts";
import type { ValidationOptions } from "./validator.ts";

export type { PressureLevel, PressureTriggerKind };

type ContextLimits = PiDcpConfig["contextLimits"];

export interface ResolvedContextLimits {
  min: number | undefined;
  max: number | undefined;
}

/** Converts a validated percentage knob into tokens; undefined unless the window is usable. */
function percentOfWindow(percent: number, contextWindow: number | undefined): number | undefined {
  const window = contextWindow ?? 0;
  if (!Number.isFinite(window) || window <= 0 || !(percent > 0 && percent <= 100)) return undefined;
  return Math.round((percent / 100) * window);
}

/** Resolves a limit knob (absolute tokens or `"80%"`) against the current model window. */
export function resolveContextTokenLimit(
  value: ContextLimitValue | undefined,
  contextWindow: number | undefined,
): number | undefined {
  const limit = parseContextLimit(value);
  if (typeof limit === "number") return limit;
  return limit === undefined ? undefined : percentOfWindow(Number.parseFloat(limit), contextWindow);
}

/** Resolves the soft/critical token thresholds, keeping `min` strictly below `max`. */
export function resolveContextLimits(
  limits: ContextLimits,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string,
): ResolvedContextLimits {
  const window = contextUsage?.contextWindow;

  // One tier: a per-model override wins outright, otherwise the tighter of the global absolute
  // limit and the percentage of the window (so the percentage knobs are never shadowed).
  const resolveTier = (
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

  const min = resolveTier(limits.modelMinLimits, limits.minContextLimit, limits.minContextPercent);
  const max = resolveTier(limits.modelMaxLimits, limits.maxContextLimit, limits.maxContextPercent);
  if (min === undefined || max === undefined || min < max) return { min, max };

  // Keep the configured min/max ratio so both knobs still scale, then force min below max.
  const { minContextPercent: minPct, maxContextPercent: maxPct } = limits;
  const scaled =
    minPct > 0 && maxPct > 0 ? Math.round(max * (minPct / maxPct)) : Math.round(max * 0.5);
  return { min: Math.max(1, Math.min(scaled, max - 1)), max };
}

/**
 * Token footprint of the active top-level summaries, subtracted before the max threshold check so
 * an over-long folded prefix cannot cascade into emergency compression.
 */
function estimateActiveSummaryTokens(state: DcpRuntimeState): number {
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

/** Every measurement the pressure gates read; both threshold and nudge APIs compare the same way. */
interface PressureView {
  rawTokens: number;
  /** Raw usage minus the active summary footprint: what the critical threshold compares to. */
  effectiveTokensForMax: number;
  contextWindow: number;
  usagePercent: number;
  resolvedMin: number | undefined;
  resolvedMax: number | undefined;
  overMinLimit: boolean;
  overMaxLimit: boolean;
}

function pressureView(
  limits: ContextLimits,
  state: DcpRuntimeState,
  usage: DcpContextUsage | undefined,
  modelKey?: string,
): PressureView {
  const rawTokens = usage?.tokens ?? 0;
  const { min, max } =
    limits.enabled && usage?.tokens != null
      ? resolveContextLimits(limits, usage, modelKey)
      : { min: undefined, max: undefined };
  const buffer = limits.summaryBuffer && max !== undefined ? estimateActiveSummaryTokens(state) : 0;
  const effectiveTokensForMax = buffer > 0 ? Math.max(0, rawTokens - buffer) : rawTokens;
  return {
    rawTokens,
    effectiveTokensForMax,
    contextWindow: usage?.contextWindow ?? 0,
    usagePercent: usage ? usagePercentOf(usage, rawTokens) : 0,
    resolvedMin: min,
    resolvedMax: max,
    overMinLimit: min !== undefined && rawTokens >= min,
    overMaxLimit: max !== undefined && effectiveTokensForMax >= max,
  };
}

/** Incremental-watermark baseline captured at the moment a nudge fires. */
export interface NudgeBaseline {
  tokens: number;
  percent: number;
  topBlockCount: number;
}

/**
 * Immutable watermark: where the last nudge fired and the step count of that iteration nudge.
 * Evaluation only ever builds a *next* value, so a discarded plan (a failed append, an ignored
 * projection) can never advance the real watermark.
 */
export interface NudgeWatermark {
  readonly baseline: NudgeBaseline | null;
  readonly lastIterationSteps: number | null;
}

export const IDLE_WATERMARK: NudgeWatermark = { baseline: null, lastIterationSteps: null };

/**
 * Drops the watermark when the state changed shape: `topBlockCount` moved (a `compress` created a
 * block, or `/tree` switched branch), usage dropped >10% below the baseline (built-in compaction
 * or trim), or usage fell below the soft threshold. A step count shrinking below the last
 * iteration nudge's means a new user turn, so the iteration gate is re-armed.
 */
export function syncWatermark(
  watermark: NudgeWatermark,
  usage: DcpContextUsage | undefined,
  topBlockCount: number,
  resolvedMin: number | undefined,
  assistantStepsSinceUser?: number,
): NudgeWatermark {
  const lastSteps = watermark.lastIterationSteps;
  const reArmed =
    assistantStepsSinceUser !== undefined &&
    lastSteps !== null &&
    assistantStepsSinceUser < lastSteps;
  const steps = reArmed ? null : lastSteps;

  const baseline = watermark.baseline;
  const stale =
    baseline !== null &&
    usage?.tokens != null &&
    (baseline.topBlockCount !== topBlockCount ||
      usage.tokens < baseline.tokens * 0.9 ||
      (resolvedMin !== undefined && usage.tokens < resolvedMin));
  if (stale) return IDLE_WATERMARK;
  return steps === lastSteps ? watermark : { ...watermark, lastIterationSteps: steps };
}

/** Moves the watermark onto the current observation; its baseline starts the next delta. */
export function advanceWatermark(
  watermark: NudgeWatermark,
  usage: DcpContextUsage,
  topBlockCount: number,
  assistantStepsSinceUser?: number,
): NudgeWatermark {
  if (usage.tokens == null) return watermark;
  return {
    baseline: {
      tokens: usage.tokens,
      // Derive from tokens/window when the host reports `percent: null`, otherwise the next
      // delta would be measured against 0 and every turn would re-trigger.
      percent: usagePercentOf(usage, usage.tokens),
      topBlockCount,
    },
    lastIterationSteps: assistantStepsSinceUser ?? watermark.lastIterationSteps,
  };
}

/** Soft tier: a step knob grew since the watermark, or the iteration gate is due. */
function softTriggerKind(
  limits: ContextLimits,
  view: PressureView,
  watermark: NudgeWatermark,
  assistantStepsSinceUser: number,
): PressureTriggerKind {
  const threshold = limits.iterationNudgeThreshold;
  const lastSteps = watermark.lastIterationSteps;
  const iterationDue =
    assistantStepsSinceUser >= threshold &&
    (lastSteps === null || assistantStepsSinceUser - lastSteps >= threshold);

  const { baseline } = watermark;
  // No watermark yet: crossing the soft range for the first time is news at any step size.
  if (baseline === null) return iterationDue ? "iteration" : "soft";

  const stepTokens = limits.nudgeStepTokens ?? 0;
  const stepPercent = limits.nudgeStepPercent ?? 0;
  const grewByTokens = stepTokens > 0 && view.rawTokens - baseline.tokens >= stepTokens;
  const grewByPercent = stepPercent > 0 && view.usagePercent - baseline.percent >= stepPercent;
  if (grewByTokens || grewByPercent) return "soft";

  return iterationDue ? "iteration" : "none";
}

export interface PressureEvaluation extends PressureView {
  level: PressureLevel;
  triggerKind: PressureTriggerKind;
  metrics: IdSpaceMetrics;
  /** True when a threshold was crossed but there is nothing worth compressing. */
  gatedByLowYield: boolean;
  /** The next watermark this evaluation implies; its stale part is already dropped. */
  watermark: NudgeWatermark;
}

/** Pure: resolve the thresholds and apply the gates against the given watermark. */
export function evaluateContextPressure(
  limits: ContextLimits,
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  watermark: NudgeWatermark,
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
    // Even a silent turn adopts the sync reset (branch switch, fresh block, usage drop).
    watermark: syncWatermark(
      watermark,
      contextUsage,
      metrics.topBlockCount,
      view.resolvedMin,
      assistantStepsSinceUser,
    ),
  };
  if (!valid || !limits.enabled) return evaluation;

  // Below both thresholds there is nothing to nag about, gated or not
  if (!view.overMinLimit && !view.overMaxLimit) return evaluation;

  // Net-yield gate: without compressible prefix content (and without 2+ blocks to merge)
  // any nudge would be busywork, even past the critical threshold.
  const hasYield =
    metrics.compressibleActiveTokens >= limits.minCompressibleTokens ||
    metrics.safeTopBlockCount >= 2;
  if (!hasYield) return { ...evaluation, gatedByLowYield: true };

  if (view.overMaxLimit) return { ...evaluation, level: "critical", triggerKind: "critical" };

  const triggerKind = softTriggerKind(limits, view, evaluation.watermark, assistantStepsSinceUser);
  return triggerKind === "none" ? evaluation : { ...evaluation, level: "soft", triggerKind };
}

export interface NudgePressure {
  evaluation: PressureEvaluation;
  assistantSteps: number;
  /** The model-scoped policy the evaluation ran against; reused for the event text. */
  policy: PiDcpConfig;
}

export function evaluateNudgePressure(
  state: DcpRuntimeState,
  config: PiDcpConfig,
  watermark: NudgeWatermark,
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
    watermark,
    assistantSteps,
    modelKey,
  );
  return { evaluation, assistantSteps, policy };
}

export function createNudgeEvent(
  afterEntryId: string,
  deliveryStrategy: DcpNudgeEventV1["deliveryStrategy"],
  state: DcpRuntimeState,
  { evaluation, assistantSteps, policy }: NudgePressure,
  createdAt: number,
  codemodeActive?: boolean,
): DcpNudgeEventV1 | undefined {
  const { triggerKind, rawTokens, resolvedMin, resolvedMax, contextWindow, usagePercent, metrics } =
    evaluation;
  if (triggerKind === "none") return undefined;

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
      inlineReferencesEnabled: policy.inlineReferences.enabled,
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

/**
 * The watermark to adopt once the request settled: the sync reset on a silent turn, or the fired
 * baseline after the event was actually appended. Pure, so a failed append cannot advance it.
 */
export function settledWatermark(
  { evaluation, assistantSteps }: NudgePressure,
  usage: DcpContextUsage,
  delivered: boolean,
): NudgeWatermark {
  if (!delivered) return evaluation.watermark;
  return advanceWatermark(
    evaluation.watermark,
    usage,
    evaluation.metrics.topBlockCount,
    assistantSteps,
  );
}
