import { describe, expect, it } from "vitest";
import { IDLE_WATERMARK, decidePressure, type NudgeWatermark } from "../src/pressure.ts";
import type { IdSpaceMetrics } from "../src/ranges.ts";
import type { DcpContextUsage } from "../src/protocol.ts";

function metrics(overrides: Partial<IdSpaceMetrics> = {}): IdSpaceMetrics {
  return {
    topBlockCount: 0,
    safeTopBlockCount: 0,
    safeTopBlockChars: 0,
    safeTopBlockTokens: 0,
    blockSharePercent: 0,
    activeMessageCount: 6,
    activeTotalChars: 24000,
    activeEstimatedTokens: 6000,
    compressibleActiveCount: 6,
    compressibleActiveChars: 24000,
    compressibleActiveTokens: 6000,
    ...overrides,
  };
}

/** Shape of the resolved PressurePolicy; kept structural so the test needs no config import. */
function policy(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    nudgeStepPercent: 5,
    nudgeStepTokens: 1000,
    minCompressibleTokens: 1000,
    iterationNudgeThreshold: 10,
    blockMergeDominancePercent: 50,
    nudgeForce: "soft" as const,
    summaryBuffer: true,
    min: 60000,
    max: 80000,
    ...overrides,
  };
}

function usage(tokens: number | null, percent: number | null = null): DcpContextUsage {
  return { tokens, contextWindow: 100000, percent };
}

const baseline = (tokens: number, topBlockCount = 0, percent = tokens / 1000): NudgeWatermark => ({
  baseline: { tokens, percent, topBlockCount },
  lastIterationSteps: null,
});

describe("decidePressure", () => {
  it("reports the observation but stays silent below the soft limit", () => {
    const evaluation = decidePressure(
      policy(),
      { usage: usage(30000), metrics: metrics(), summaryTokens: 0 },
      IDLE_WATERMARK,
    );

    expect(evaluation).toMatchObject({
      level: "none",
      triggerKind: "none",
      rawTokens: 30000,
      effectiveTokensForMax: 30000,
      contextWindow: 100000,
      usagePercent: 30,
      resolvedMin: 60000,
      resolvedMax: 80000,
      overMinLimit: false,
      overMaxLimit: false,
      gatedByLowYield: false,
    });
    expect(evaluation.metrics).toEqual(metrics());
    expect(evaluation.watermark).toBe(IDLE_WATERMARK);
  });

  it("resolves no thresholds when disabled, while invalid usage can never fire", () => {
    const disabled = decidePressure(
      policy({ enabled: false }),
      { usage: usage(95000), metrics: metrics(), summaryTokens: 0 },
      IDLE_WATERMARK,
    );
    expect(disabled).toMatchObject({
      level: "none",
      rawTokens: 95000,
      resolvedMin: undefined,
      resolvedMax: undefined,
      overMinLimit: false,
      overMaxLimit: false,
    });

    const invalid = decidePressure(
      policy(),
      { usage: usage(null), metrics: metrics(), summaryTokens: 0 },
      IDLE_WATERMARK,
    );
    expect(invalid).toMatchObject({ level: "none", rawTokens: 0, usagePercent: 0 });
    expect(invalid.watermark).toBe(IDLE_WATERMARK);
    expect(invalid.deliveryWatermark).toBe(IDLE_WATERMARK);
  });

  it("fires critical past the max only after the summary footprint is subtracted", () => {
    const withBuffer = decidePressure(
      policy(),
      { usage: usage(85000), metrics: metrics(), summaryTokens: 6000 },
      baseline(10000),
    );
    expect(withBuffer).toMatchObject({
      level: "soft",
      rawTokens: 85000,
      effectiveTokensForMax: 79000,
      overMinLimit: true,
      overMaxLimit: false,
    });

    const critical = decidePressure(
      policy(),
      { usage: usage(90000), metrics: metrics(), summaryTokens: 6000 },
      baseline(10000),
    );
    expect(critical).toMatchObject({
      level: "critical",
      triggerKind: "critical",
      effectiveTokensForMax: 84000,
      overMaxLimit: true,
    });
  });

  it("gates a crossing that has nothing worth compressing", () => {
    const evaluation = decidePressure(
      policy(),
      {
        usage: usage(90000),
        metrics: metrics({ compressibleActiveTokens: 500, safeTopBlockCount: 1 }),
        summaryTokens: 0,
      },
      IDLE_WATERMARK,
    );

    expect(evaluation).toMatchObject({ level: "none", gatedByLowYield: true, overMaxLimit: true });
  });

  it("nudges softly when usage grew by a step since the watermark", () => {
    const grown = decidePressure(
      policy(),
      { usage: usage(62000), metrics: metrics(), summaryTokens: 0 },
      baseline(61000),
    );
    expect(grown).toMatchObject({ level: "soft", triggerKind: "soft" });

    const flat = decidePressure(
      policy(),
      { usage: usage(61500), metrics: metrics(), summaryTokens: 0 },
      baseline(61000),
    );
    expect(flat.level).toBe("none");
  });

  it("nudges on the iteration gate and re-arms it for a new turn", () => {
    const watermark: NudgeWatermark = { ...baseline(61000), lastIterationSteps: 10 };
    const due = decidePressure(
      policy(),
      { usage: usage(61500), assistantSteps: 20, metrics: metrics(), summaryTokens: 0 },
      watermark,
    );
    expect(due).toMatchObject({ level: "soft", triggerKind: "iteration" });

    const newTurn = decidePressure(
      policy(),
      { usage: usage(61500), assistantSteps: 3, metrics: metrics(), summaryTokens: 0 },
      watermark,
    );
    expect(newTurn.level).toBe("none");
    expect(newTurn.watermark).toEqual({ ...watermark, lastIterationSteps: null });
  });

  it("drops a stale watermark when a block appeared or usage fell", () => {
    const blockAppeared = decidePressure(
      policy(),
      { usage: usage(62000), metrics: metrics({ topBlockCount: 1 }), summaryTokens: 0 },
      baseline(61000, 0),
    );
    expect(blockAppeared.watermark).toBe(IDLE_WATERMARK);
    expect(blockAppeared).toMatchObject({ level: "soft", triggerKind: "soft" });

    const trimmed = decidePressure(
      policy(),
      { usage: usage(40000), metrics: metrics(), summaryTokens: 0 },
      { ...baseline(61000), lastIterationSteps: 4 },
    );
    expect(trimmed.watermark).toBe(IDLE_WATERMARK);
  });

  it("adopts the fired baseline only in the delivery watermark", () => {
    const evaluation = decidePressure(
      policy(),
      { usage: usage(90000, 90), assistantSteps: 7, metrics: metrics(), summaryTokens: 0 },
      { ...baseline(10000), lastIterationSteps: 2 },
    );

    expect(evaluation.level).toBe("critical");
    expect(evaluation.watermark.baseline?.tokens).toBe(10000);
    expect(evaluation.deliveryWatermark).toEqual({
      baseline: { tokens: 90000, percent: 90, topBlockCount: 0 },
      lastIterationSteps: 7,
    });
  });
});
