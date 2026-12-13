import { describe, expect, it } from "vitest";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy } from "../src/config.ts";
import type { PiDcpConfig } from "../src/config.ts";

const baseConfig = (): PiDcpConfig => structuredClone(DEFAULT_PI_DCP_CONFIG);

describe("resolvePolicy thresholds", () => {
  it("resolves min/max to tokens for the current window", () => {
    const config = baseConfig();

    expect(resolvePolicy(config, "acme/model", 128_000).pressure).toMatchObject({
      min: 64_000,
      max: 102_400,
    });
    expect(resolvePolicy(config, "acme/model", 32_000).pressure).toMatchObject({
      min: 16_000,
      max: 25_600,
    });
    expect(resolvePolicy(config, "acme/model", 1_000_000).pressure).toMatchObject({
      min: 100_000,
      max: 200_000,
    });

    // Without a window, the role's percentage still supersedes the model override.
    config.modelRoles = { "acme/model": "worker" };
    config.roles = { worker: { contextLimits: { minContextLimit: "20%" } } };
    config.contextLimits.modelMinLimits["acme/model"] = 10_000;
    expect(resolvePolicy(config, "acme/model").pressure.min).toBe(100_000);
  });

  it("keeps an unknown window on the absolute limits and leaves knobs untouched", () => {
    const config = baseConfig();
    config.contextLimits.nudgeStepPercent = null;

    const { pressure } = resolvePolicy(config);
    expect(pressure.min).toBe(100_000);
    expect(pressure.max).toBe(200_000);
    expect(pressure.enabled).toBe(true);
    expect(pressure.nudgeStepPercent).toBeNull();
    expect(pressure.summaryBuffer).toBe(true);
  });

  it("keeps min strictly below max when the knobs cross", () => {
    const config = baseConfig();
    config.contextLimits.minContextLimit = 200_000;
    config.contextLimits.maxContextLimit = "10%";

    expect(resolvePolicy(config, "acme/model", 100_000).pressure).toMatchObject({
      min: 6_250,
      max: 10_000,
    });
  });

  it("parses both limit storage forms", () => {
    const withLimits = (
      minContextLimit: number | string,
      maxContextLimit: number | string,
      win?: number,
    ) => {
      const cfg = baseConfig();
      cfg.contextLimits.minContextPercent = 100;
      cfg.contextLimits.maxContextPercent = 100;
      cfg.contextLimits.minContextLimit = minContextLimit;
      cfg.contextLimits.maxContextLimit = maxContextLimit;
      return resolvePolicy(cfg, "acme/model", win).pressure;
    };
    expect(withLimits(150_000, 200_000, 200_000)).toMatchObject({ min: 150_000, max: 200_000 });
    expect(withLimits("75%", "90%", 200_000)).toMatchObject({ min: 150_000, max: 180_000 });
    expect(withLimits("0%", "60%", undefined)).toMatchObject({ min: undefined, max: undefined });
  });
});

describe("resolvePolicy role overlay", () => {
  function roleConfig(): PiDcpConfig {
    const config = baseConfig();
    config.modelRoles = { "acme/heavy": "heavy" };
    config.contextLimits.modelMinLimits = { "acme/heavy": 40_000 };
    config.roles = {
      heavy: {
        contextLimits: {
          minContextLimit: "25%",
          maxContextLimit: "60%",
          iterationNudgeThreshold: 3,
          blockMergeDominancePercent: 70,
        },
        prompts: { pressure: { softAction: "ROLE ACTION" } },
      },
    };
    return config;
  }

  it("merges role limits, prompts and knobs without rewriting the model tables", () => {
    const config = roleConfig();
    const before = structuredClone(config);

    const policy = resolvePolicy(config, "acme/heavy", 100_000);
    expect(policy.pressure).toMatchObject({
      min: 25_000,
      max: 60_000,
      iterationNudgeThreshold: 3,
      blockMergeDominancePercent: 70,
    });
    expect(policy.prompts.pressure.softAction).toBe("ROLE ACTION");
    expect(policy.prompts.pressure.ceilingAction).toBe(
      DEFAULT_PI_DCP_CONFIG.prompts.pressure.ceilingAction,
    );
    expect(policy.prompts.injectSystemPrompt).toBe(true);

    // The role is authoritative for its own model, and nothing is written back.
    expect(config.contextLimits.modelMinLimits).toEqual({ "acme/heavy": 40_000 });
    expect(config.contextLimits.modelMaxLimits).toEqual({});
    expect(config).toEqual(before);
  });

  it("leaves unmapped models and unknown roles on the global policy", () => {
    const config = roleConfig();
    config.modelRoles = { ...config.modelRoles, "acme/ghost": "missing" };

    const other = resolvePolicy(config, "acme/other", 100_000);
    expect(other.pressure).toMatchObject({ min: 50_000, max: 80_000 });
    expect(other.prompts.pressure.softAction).toBe(
      DEFAULT_PI_DCP_CONFIG.prompts.pressure.softAction,
    );

    const ghost = resolvePolicy(config, "acme/ghost", 100_000);
    expect(ghost.pressure).toMatchObject({ min: 50_000, max: 80_000 });
  });

  it("drops the thresholds when the role disables pressure", () => {
    const config = roleConfig();
    config.roles.heavy.contextLimits = { enabled: false };

    const policy = resolvePolicy(config, "acme/heavy", 100_000);
    expect(policy.pressure.enabled).toBe(false);
    expect(policy.pressure.min).toBeUndefined();
    expect(policy.pressure.max).toBeUndefined();
  });
});

describe("resolvePolicy passthrough", () => {
  it("reports enablement, inline, pruning and recall", () => {
    const config = baseConfig();
    config.inlineReferences.enabled = true;
    config.passivePruning.enabled = true;
    config.recall.maxInlineChars = 1_234;

    const policy = resolvePolicy(config, "acme/model", 128_000);
    expect(policy.enabled).toBe(true);
    expect(policy.inline).toBe(true);
    expect(policy.pruning).toBe(config.passivePruning);
    expect(policy.recall).toBe(config.recall);
  });

  it("honours the global switch and the disabled model list", () => {
    const disabled = baseConfig();
    disabled.disabledModels = ["acme/model"];
    expect(resolvePolicy(disabled, "acme/model", 128_000).enabled).toBe(false);
    expect(resolvePolicy(disabled, "acme/other", 128_000).enabled).toBe(true);
    expect(resolvePolicy(disabled).enabled).toBe(true);

    const off = baseConfig();
    off.enabled = false;
    expect(resolvePolicy(off, "acme/model", 128_000).enabled).toBe(false);
  });
});
