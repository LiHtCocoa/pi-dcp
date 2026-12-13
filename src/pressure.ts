import type { PressurePolicy } from "./config.ts";
import type { IdSpaceMetrics } from "./ranges.ts";
import type { PressureLevel, PressureTriggerKind } from "./prompts.ts";
import type { DcpContextUsage } from "./protocol.ts";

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

/** Host percent when reported, otherwise derived from tokens/window. */
function usagePercentOf(usage: DcpContextUsage, rawTokens: number): number {
  if (typeof usage.percent === "number" && Number.isFinite(usage.percent)) return usage.percent;
  const window = usage.contextWindow;
  if (!Number.isFinite(window) || window <= 0) return 0;
  return (rawTokens / window) * 100;
}

/**
 * Drops the watermark when the state changed shape: topBlockCount moved (a compress created a
 * block, or /tree switched branch), usage dropped >10% below the baseline (built-in compaction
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
      // Derive from tokens/window when the host reports percent: null, otherwise the next
      // delta would be measured against 0 and every turn would re-trigger.
      percent: usagePercentOf(usage, usage.tokens),
      topBlockCount,
    },
    lastIterationSteps: assistantStepsSinceUser ?? watermark.lastIterationSteps,
  };
}

/** Soft tier: a step knob grew since the watermark, or the iteration gate is due. */
function softTriggerKind(
  policy: PressurePolicy,
  view: { rawTokens: number; usagePercent: number },
  watermark: NudgeWatermark,
  assistantSteps: number,
): PressureTriggerKind {
  const threshold = policy.iterationNudgeThreshold;
  const lastSteps = watermark.lastIterationSteps;
  const iterationDue =
    assistantSteps >= threshold && (lastSteps === null || assistantSteps - lastSteps >= threshold);

  const { baseline } = watermark;
  // No watermark yet: crossing the soft range for the first time is news at any step size.
  if (baseline === null) return iterationDue ? "iteration" : "soft";

  const stepTokens = policy.nudgeStepTokens ?? 0;
  const stepPercent = policy.nudgeStepPercent ?? 0;
  const grewByTokens = stepTokens > 0 && view.rawTokens - baseline.tokens >= stepTokens;
  const grewByPercent = stepPercent > 0 && view.usagePercent - baseline.percent >= stepPercent;
  if (grewByTokens || grewByPercent) return "soft";

  return iterationDue ? "iteration" : "none";
}

export type PressureEvaluation = ReturnType<typeof decidePressure>;

/** Pure: apply the resolved policy gates against the given watermark. */
export function decidePressure(
  policy: PressurePolicy,
  observation: {
    usage: DcpContextUsage | undefined;
    assistantSteps?: number;
    metrics: IdSpaceMetrics;
    summaryTokens: number;
  },
  watermark: NudgeWatermark,
) {
  const { usage, metrics, summaryTokens } = observation;
  const assistantSteps = observation.assistantSteps ?? 0;
  // Report the host's observation even when disabled or invalid; only valid usage drives gates.
  const valid =
    usage !== undefined &&
    usage.tokens != null &&
    Number.isFinite(usage.tokens) &&
    usage.tokens >= 0;
  const active = valid && policy.enabled;

  // A disabled or invalid observation still reports tokens but resolves no thresholds.
  const rawTokens = usage?.tokens ?? 0;
  const resolvedMin = active ? policy.min : undefined;
  const resolvedMax = active ? policy.max : undefined;
  // The summary footprint only shields the critical threshold.
  const buffer = policy.summaryBuffer && resolvedMax !== undefined ? summaryTokens : 0;
  const effectiveTokensForMax = buffer > 0 ? Math.max(0, rawTokens - buffer) : rawTokens;
  const usagePercent = usage ? usagePercentOf(usage, rawTokens) : 0;

  // Even a silent turn adopts the sync reset (branch switch, fresh block, usage drop).
  const synced = syncWatermark(
    watermark,
    usage,
    metrics.topBlockCount,
    resolvedMin,
    assistantSteps,
  );
  const overMinLimit = resolvedMin !== undefined && rawTokens >= resolvedMin;
  const overMaxLimit = resolvedMax !== undefined && effectiveTokensForMax >= resolvedMax;
  // Without compressible content or two blocks to merge, even a critical nudge is busywork.
  const hasYield =
    metrics.compressibleActiveTokens >= policy.minCompressibleTokens ||
    metrics.safeTopBlockCount >= 2;
  let triggerKind: PressureTriggerKind = "none";
  if (hasYield && overMaxLimit) triggerKind = "critical";
  else if (hasYield && overMinLimit)
    triggerKind = softTriggerKind(policy, { rawTokens, usagePercent }, synced, assistantSteps);
  const level: PressureLevel = triggerKind === "iteration" ? "soft" : triggerKind;
  return {
    rawTokens,
    effectiveTokensForMax,
    contextWindow: usage?.contextWindow ?? 0,
    usagePercent,
    resolvedMin,
    resolvedMax,
    overMinLimit,
    overMaxLimit,
    level,
    triggerKind,
    metrics,
    gatedByLowYield: !hasYield && (overMinLimit || overMaxLimit),
    watermark: synced,
    // Success path only: a failed append keeps the synced watermark instead.
    deliveryWatermark: usage
      ? advanceWatermark(synced, usage, metrics.topBlockCount, assistantSteps)
      : synced,
  };
}
