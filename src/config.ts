import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { estimateTokensFromChars } from "./tokens.ts";
import { DEFAULT_PRESSURE_PROMPTS } from "./prompts.ts";
import type {
  ContextLimitValue,
  DcpRolePolicy,
  PiDcpConfig,
  PressurePromptPolicy,
} from "./types.ts";

/** Tools always excluded from passive pruning to prevent recursive or destructive pruning. */
export const BASE_PROTECTED_TOOLS = ["compress"] as const;

export const DEFAULT_PI_DCP_CONFIG: PiDcpConfig = {
  enabled: true,
  inlineReferences: { enabled: false },
  disabledModels: [],
  modelRoles: {},
  roles: {},
  passivePruning: {
    enabled: false,
    deduplicateTools: true,
    supersedeWrites: true,
    purgeErrors: true,
    purgeErrorAfterTurns: 4,
    protectedRecentTurns: 4,
    protectedTools: ["compress"],
  },
  contextLimits: {
    enabled: true,
    minContextLimit: 100_000,
    maxContextLimit: 200_000,
    minContextPercent: 50,
    maxContextPercent: 80,
    modelMinLimits: {},
    modelMaxLimits: {},
    /** Deprecated alias kept for backward compatibility; ignored by the pressure evaluator. */
    nudgeFrequency: 5,
    nudgeStepPercent: 10,
    nudgeStepTokens: 25_000,
    minCompressibleTokens: 1_000,
    iterationNudgeThreshold: 12,
    blockMergeDominancePercent: 50,
    nudgeForce: "soft",
    summaryBuffer: true,
  },
  prompts: {
    injectSystemPrompt: true,
    pressure: { ...DEFAULT_PRESSURE_PROMPTS },
  },
  recall: {
    maxInlineChars: 20_000,
    overflowSnippetRadius: 1_500,
    tempFileRetentionDays: 7,
  },
  ui: {
    showStatusBar: true,
  },
};

export function isDcpEnabledForModel(
  config: Pick<PiDcpConfig, "enabled" | "disabledModels">,
  provider: string | undefined,
  modelId: string | undefined,
): boolean {
  if (!config.enabled) return false;
  if (!provider || !modelId) return true;
  return !config.disabledModels.includes(`${provider}/${modelId}`);
}

function readJsonObject(filePath: string): {
  value: Record<string, unknown> | null;
  warning?: string;
} {
  try {
    if (!fs.existsSync(filePath)) return { value: null };
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { value: parsed as Record<string, unknown> };
    }
    return { value: null, warning: `Invalid config format (expected JSON object): ${filePath}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { value: null, warning: `Unable to parse config file ${filePath}: ${message}` };
  }
}

function asBool(val: unknown, fallback: boolean): boolean {
  return typeof val === "boolean" ? val : fallback;
}

function asPositiveInt(val: unknown, fallback: number, min = 0): number {
  if (typeof val === "number" && Number.isFinite(val) && val >= min) {
    return Math.floor(val);
  }
  return fallback;
}

function asPercent(val: unknown, fallback: number): number {
  if (typeof val === "number" && Number.isFinite(val) && val > 0 && val <= 100) {
    return val;
  }
  return fallback;
}

/**
 * Parses an incremental step knob: explicitly `null` or a non-positive number disables the
 * branch, an absent/invalid value falls back to the default.
 */
function asOptionalStep(val: unknown, fallback: number | null, integral: boolean): number | null {
  // `null` and non-positive numbers are explicit "off" switches
  if (val === null) return null;
  if (typeof val === "number" && Number.isFinite(val)) {
    if (val <= 0) return null;
    return integral ? Math.floor(val) : val;
  }
  return fallback;
}

function isValidContextLimit(val: unknown): val is ContextLimitValue {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 1;
  }
  if (typeof val === "string") {
    const match = val.trim().match(/^(\d+(?:\.\d+)?)%$/);
    if (!match) return false;
    const pct = Number.parseFloat(match[1]);
    return Number.isFinite(pct) && pct > 0 && pct <= 100;
  }
  return false;
}

function asContextLimit(val: unknown, fallback: ContextLimitValue): ContextLimitValue {
  if (!isValidContextLimit(val)) return fallback;
  return typeof val === "number" ? Math.floor(val) : val.trim();
}

function asStringArray(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return [...fallback];
  return val.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function asModelLimitMap(
  val: unknown,
  base: Record<string, ContextLimitValue>,
): Record<string, ContextLimitValue> {
  const result: Record<string, ContextLimitValue> = { ...base };
  if (!val || typeof val !== "object" || Array.isArray(val)) return result;
  for (const [key, entryVal] of Object.entries(val as Record<string, unknown>)) {
    if (isValidContextLimit(entryVal)) {
      result[key] = typeof entryVal === "number" ? Math.floor(entryVal) : entryVal.trim();
    }
  }
  return result;
}

function asNudgeForce(val: unknown, fallback: "soft" | "strong"): "soft" | "strong" {
  return val === "soft" || val === "strong" ? val : fallback;
}

/**
 * Resolves the net-yield gate in tokens. `minCompressibleTokens` wins; when it is absent, a
 * legacy `minCompressibleChars` value is converted so older config files keep the same intent
 * (4000 chars -> 1000 tokens).
 */
function resolveMinCompressibleTokens(layer: Record<string, unknown>, fallback: number): number {
  if (layer.minCompressibleTokens !== undefined) {
    return asPositiveInt(layer.minCompressibleTokens, fallback, 0);
  }
  if (
    typeof layer.minCompressibleChars === "number" &&
    Number.isFinite(layer.minCompressibleChars)
  ) {
    if (layer.minCompressibleChars <= 0) return 0;
    return estimateTokensFromChars(layer.minCompressibleChars);
  }
  return fallback;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parsePressure(value: unknown): Partial<PressurePromptPolicy> {
  const result: Partial<PressurePromptPolicy> = {};
  const raw = asObject(value);
  for (const key of ["softAction", "iterationAction", "ceilingAction"] as const) {
    const action = raw[key];
    if (typeof action === "string" && action.trim()) {
      result[key] = action.trim();
    }
  }
  return result;
}

function mergeModelRoles(base: Record<string, string>, value: unknown): Record<string, string> {
  const result: Record<string, string> = Object.assign(Object.create(null), base);
  for (const [key, role] of Object.entries(asObject(value))) {
    if (!key.startsWith("regex:") && !/^[^/\s]+\/\S+$/.test(key)) continue;
    if (role === null) delete result[key];
    else if (typeof role === "string" && role.trim()) result[key] = role.trim();
  }
  return result;
}

function mergeRoles(
  base: Record<string, DcpRolePolicy>,
  value: unknown,
  warnings: string[],
): Record<string, DcpRolePolicy> {
  const result: Record<string, DcpRolePolicy> = Object.assign(Object.create(null), base);
  for (const [rawName, entry] of Object.entries(asObject(value))) {
    const name = rawName.trim();
    if (!name || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = asObject(entry);
    const previous = result[name];
    const limits = { ...previous?.contextLimits };
    const incoming = asObject(raw.contextLimits);
    for (const key of ["minContextLimit", "maxContextLimit"] as const) {
      const limit = incoming[key];
      if (isValidContextLimit(limit)) {
        limits[key] = typeof limit === "number" ? Math.floor(limit) : limit.trim();
      } else if (Object.hasOwn(incoming, key)) {
        warnings.push(
          `roles[${JSON.stringify(name)}].contextLimits.${key}: invalid context limit; keeping inherited value.`,
        );
      }
    }
    if (typeof incoming.enabled === "boolean") limits.enabled = incoming.enabled;
    if (incoming.nudgeForce === "soft" || incoming.nudgeForce === "strong") {
      limits.nudgeForce = incoming.nudgeForce;
    }
    if (
      typeof incoming.iterationNudgeThreshold === "number" &&
      Number.isFinite(incoming.iterationNudgeThreshold) &&
      incoming.iterationNudgeThreshold >= 1
    ) {
      limits.iterationNudgeThreshold = Math.floor(incoming.iterationNudgeThreshold);
    }
    if (
      typeof incoming.blockMergeDominancePercent === "number" &&
      Number.isFinite(incoming.blockMergeDominancePercent) &&
      incoming.blockMergeDominancePercent > 0 &&
      incoming.blockMergeDominancePercent <= 100
    ) {
      limits.blockMergeDominancePercent = incoming.blockMergeDominancePercent;
    }
    result[name] = {
      contextLimits: limits,
      prompts: {
        pressure: {
          ...previous?.prompts?.pressure,
          ...parsePressure(asObject(raw.prompts).pressure),
        },
      },
    };
  }
  return result;
}

function modelPattern(key: string): RegExp | undefined {
  const source = key.slice("regex:".length);
  if (!source) return undefined;
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

function findRole(mapping: Record<string, string>, model: string): string | undefined {
  if (Object.hasOwn(mapping, model)) return mapping[model];
  for (const [key, role] of Object.entries(mapping)) {
    if (key.startsWith("regex:") && modelPattern(key)?.test(model)) return role;
  }
  return undefined;
}

/**
 * Resolve the static pressure policy for a model. Only explicitly mapped models
 * receive a role; unknown roles and unmapped models retain the base configuration.
 * Role limits use the existing per-model threshold resolution path.
 */
export function resolveModelPolicy(config: PiDcpConfig, modelKey?: string): PiDcpConfig {
  if (!modelKey) return config;
  const name = findRole(config.modelRoles, modelKey);
  if (!name || !Object.hasOwn(config.roles, name)) return config;
  const role = config.roles[name];
  const min = role.contextLimits?.minContextLimit;
  const max = role.contextLimits?.maxContextLimit;
  return {
    ...config,
    contextLimits: {
      ...config.contextLimits,
      enabled: role.contextLimits?.enabled ?? config.contextLimits.enabled,
      nudgeForce: role.contextLimits?.nudgeForce ?? config.contextLimits.nudgeForce,
      iterationNudgeThreshold:
        role.contextLimits?.iterationNudgeThreshold ?? config.contextLimits.iterationNudgeThreshold,
      blockMergeDominancePercent:
        role.contextLimits?.blockMergeDominancePercent ??
        config.contextLimits.blockMergeDominancePercent,
      modelMinLimits:
        min === undefined
          ? config.contextLimits.modelMinLimits
          : {
              ...config.contextLimits.modelMinLimits,
              [modelKey]: min,
            },
      modelMaxLimits:
        max === undefined
          ? config.contextLimits.modelMaxLimits
          : {
              ...config.contextLimits.modelMaxLimits,
              [modelKey]: max,
            },
    },
    prompts: {
      ...config.prompts,
      pressure: { ...config.prompts.pressure, ...role.prompts?.pressure },
    },
  };
}

function mergeConfigLayer(
  base: PiDcpConfig,
  override: Record<string, unknown> | null,
  warnings: string[],
): PiDcpConfig {
  if (!override) return base;

  const pp =
    override.passivePruning && typeof override.passivePruning === "object"
      ? (override.passivePruning as Record<string, unknown>)
      : {};
  const cl =
    override.contextLimits && typeof override.contextLimits === "object"
      ? (override.contextLimits as Record<string, unknown>)
      : {};
  const pr =
    override.prompts && typeof override.prompts === "object"
      ? (override.prompts as Record<string, unknown>)
      : {};
  const rc =
    override.recall && typeof override.recall === "object"
      ? (override.recall as Record<string, unknown>)
      : {};
  const ui =
    override.ui && typeof override.ui === "object" ? (override.ui as Record<string, unknown>) : {};

  return {
    enabled: asBool(override.enabled, base.enabled),
    inlineReferences: {
      enabled: asBool(asObject(override.inlineReferences).enabled, base.inlineReferences.enabled),
    },
    disabledModels: asStringArray(override.disabledModels, base.disabledModels),
    modelRoles: mergeModelRoles(base.modelRoles, override.modelRoles),
    roles: mergeRoles(base.roles, override.roles, warnings),
    passivePruning: {
      enabled: asBool(pp.enabled, base.passivePruning.enabled),
      deduplicateTools: asBool(pp.deduplicateTools, base.passivePruning.deduplicateTools),
      supersedeWrites: asBool(pp.supersedeWrites, base.passivePruning.supersedeWrites),
      purgeErrors: asBool(pp.purgeErrors, base.passivePruning.purgeErrors),
      purgeErrorAfterTurns: asPositiveInt(
        pp.purgeErrorAfterTurns,
        base.passivePruning.purgeErrorAfterTurns,
        1,
      ),
      protectedRecentTurns: asPositiveInt(
        pp.protectedRecentTurns,
        base.passivePruning.protectedRecentTurns,
        0,
      ),
      protectedTools: asStringArray(
        pp.protectedTools,
        base.passivePruning.protectedTools ?? [...BASE_PROTECTED_TOOLS],
      ),
    },
    contextLimits: {
      enabled: asBool(cl.enabled, base.contextLimits.enabled),
      minContextLimit: asContextLimit(cl.minContextLimit, base.contextLimits.minContextLimit),
      maxContextLimit: asContextLimit(cl.maxContextLimit, base.contextLimits.maxContextLimit),
      minContextPercent: asPercent(cl.minContextPercent, base.contextLimits.minContextPercent),
      maxContextPercent: asPercent(cl.maxContextPercent, base.contextLimits.maxContextPercent),
      modelMinLimits: asModelLimitMap(cl.modelMinLimits, base.contextLimits.modelMinLimits),
      modelMaxLimits: asModelLimitMap(cl.modelMaxLimits, base.contextLimits.modelMaxLimits),
      nudgeFrequency: asPositiveInt(cl.nudgeFrequency, base.contextLimits.nudgeFrequency ?? 5, 1),
      nudgeStepPercent: asOptionalStep(
        cl.nudgeStepPercent,
        base.contextLimits.nudgeStepPercent,
        false,
      ),
      nudgeStepTokens: asOptionalStep(cl.nudgeStepTokens, base.contextLimits.nudgeStepTokens, true),
      minCompressibleTokens: resolveMinCompressibleTokens(
        cl,
        base.contextLimits.minCompressibleTokens,
      ),
      iterationNudgeThreshold: asPositiveInt(
        cl.iterationNudgeThreshold,
        base.contextLimits.iterationNudgeThreshold,
        1,
      ),
      blockMergeDominancePercent: asPercent(
        cl.blockMergeDominancePercent,
        base.contextLimits.blockMergeDominancePercent,
      ),
      nudgeForce: asNudgeForce(cl.nudgeForce, base.contextLimits.nudgeForce),
      summaryBuffer: asBool(cl.summaryBuffer, base.contextLimits.summaryBuffer),
    },
    prompts: {
      injectSystemPrompt: asBool(pr.injectSystemPrompt, base.prompts.injectSystemPrompt),
      pressure: { ...base.prompts.pressure, ...parsePressure(pr.pressure) },
    },
    recall: {
      maxInlineChars: asPositiveInt(rc.maxInlineChars, base.recall.maxInlineChars, 500),
      overflowSnippetRadius: asPositiveInt(
        rc.overflowSnippetRadius,
        base.recall.overflowSnippetRadius,
        100,
      ),
      tempFileRetentionDays: asPositiveInt(
        rc.tempFileRetentionDays,
        base.recall.tempFileRetentionDays,
        1,
      ),
    },
    ui: {
      showStatusBar: asBool(ui.showStatusBar, base.ui.showStatusBar),
    },
  };
}

export interface LoadConfigOptions {
  cwd?: string;
  globalConfigPath?: string;
  projectConfigPath?: string;
  /** Whether project-level `.pi/pi-dcp.json` is trusted (defaults to true if omitted). */
  projectTrusted?: boolean;
}

export interface LoadedPiDcpConfig {
  config: PiDcpConfig;
  warnings: string[];
}

/**
 * Loads PiDcpConfig with two-level override precedence and validation warnings:
 * defaults <- ~/.pi/agent/pi-dcp.json <- <cwd>/.pi/pi-dcp.json (when trusted)
 */
export function loadPiDcpConfigWithWarnings(options: LoadConfigOptions = {}): LoadedPiDcpConfig {
  const warnings: string[] = [];
  const globalPath =
    options.globalConfigPath ?? path.join(os.homedir(), ".pi", "agent", "pi-dcp.json");
  const allowProject = options.projectTrusted ?? true;
  const projectPath = allowProject
    ? (options.projectConfigPath ??
      (options.cwd ? path.join(options.cwd, ".pi", "pi-dcp.json") : undefined))
    : undefined;

  const globalLayer = readJsonObject(globalPath);
  if (globalLayer.warning) warnings.push(globalLayer.warning);
  let config = mergeConfigLayer(DEFAULT_PI_DCP_CONFIG, globalLayer.value, warnings);

  if (projectPath) {
    const projectLayer = readJsonObject(projectPath);
    if (projectLayer.warning) warnings.push(projectLayer.warning);
    config = mergeConfigLayer(config, projectLayer.value, warnings);
  }

  if (config.contextLimits.maxContextPercent <= config.contextLimits.minContextPercent) {
    warnings.push(
      `contextLimits.maxContextPercent (${config.contextLimits.maxContextPercent}) must be greater than minContextPercent (${config.contextLimits.minContextPercent}); reset to defaults.`,
    );
    config.contextLimits.maxContextPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.maxContextPercent;
    config.contextLimits.minContextPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.minContextPercent;
  }

  // A soft nudge can only re-trigger through a positive step; with both steps disabled it
  // would fire once and never again, so fall back to the defaults instead.
  const hasPercentStep =
    typeof config.contextLimits.nudgeStepPercent === "number" &&
    config.contextLimits.nudgeStepPercent > 0;
  const hasTokenStep =
    typeof config.contextLimits.nudgeStepTokens === "number" &&
    config.contextLimits.nudgeStepTokens > 0;
  if (!hasPercentStep && !hasTokenStep) {
    warnings.push(
      "contextLimits.nudgeStepPercent and nudgeStepTokens are both disabled; soft nudges would never re-trigger. Reset to defaults (10% / 25000 tokens).",
    );
    config.contextLimits.nudgeStepPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.nudgeStepPercent;
    config.contextLimits.nudgeStepTokens = DEFAULT_PI_DCP_CONFIG.contextLimits.nudgeStepTokens;
  }

  for (const [modelKey, role] of Object.entries(config.modelRoles)) {
    if (modelKey.startsWith("regex:") && !modelPattern(modelKey)) {
      warnings.push(`modelRoles[${modelKey}] has an invalid or empty regex; ignoring it.`);
      continue;
    }
    if (!Object.hasOwn(config.roles, role)) {
      warnings.push(
        `modelRoles[${modelKey}] references unknown role "${role}"; using global configuration.`,
      );
    }
  }

  return { config, warnings };
}

/**
 * Loads PiDcpConfig with two-level override precedence:
 * defaults <- ~/.pi/agent/pi-dcp.json <- <cwd>/.pi/pi-dcp.json
 */
export function loadPiDcpConfig(options: LoadConfigOptions = {}): PiDcpConfig {
  return loadPiDcpConfigWithWarnings(options).config;
}
