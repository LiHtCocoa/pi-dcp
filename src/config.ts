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

type ContextLimits = PiDcpConfig["contextLimits"];
type NudgeForce = ContextLimits["nudgeForce"];
type LimitMap = Record<string, ContextLimitValue>;
type RoleMap = Record<string, DcpRolePolicy>;

/** A role's limit overlay; the global section and a role share one parsing rule set. */
type PressureLimits = NonNullable<DcpRolePolicy["contextLimits"]>;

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
    protectedTools: [...BASE_PROTECTED_TOOLS],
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
  prompts: { injectSystemPrompt: true, pressure: { ...DEFAULT_PRESSURE_PROMPTS } },
  recall: { maxInlineChars: 20_000, overflowSnippetRadius: 1_500, tempFileRetentionDays: 7 },
  ui: { showStatusBar: true },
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Config sections are read leniently: a malformed section behaves as absent. */
function asObject(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

/** Prototype-free copy so keys such as `constructor` stay plain data. */
function blankRecord<T>(base: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null), base);
}

/**
 * Reads one optional JSON object layer. Unreadable or malformed files are reported to
 * `warnings` and treated as absent so the remaining layers still apply.
 */
function readLayer(filePath: string, warnings: string[]): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (isObject(parsed)) return parsed;
    warnings.push(`Invalid config format (expected JSON object): ${filePath}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    warnings.push(`Unable to parse config file ${filePath}: ${message}`);
  }
  return null;
}

function asBool(val: unknown, fallback: boolean): boolean {
  return typeof val === "boolean" ? val : fallback;
}

/** The value as a finite number at least `min`, or `undefined` when it is unusable. */
function finiteIn(val: unknown, min: number): number | undefined {
  return typeof val === "number" && Number.isFinite(val) && val >= min ? val : undefined;
}

function asPositiveInt(val: unknown, fallback: number, min = 0): number {
  const num = finiteIn(val, min);
  return num === undefined ? fallback : Math.floor(num);
}

/** A percentage knob in (0, 100], or `undefined` so a merge keeps the inherited value. */
function percent(val: unknown): number | undefined {
  return typeof val === "number" && Number.isFinite(val) && val > 0 && val <= 100 ? val : undefined;
}

/** A limit knob in storage form: a token count, or a trimmed "N%" string with 0 < N <= 100. */
export function parseContextLimit(value: unknown): ContextLimitValue | undefined {
  if (typeof value === "number") {
    const tokens = Math.floor(value);
    return Number.isFinite(tokens) && tokens >= 1 ? tokens : undefined;
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  const match = text.match(/^([0-9]+(?:[.][0-9]+)?)%$/);
  return match && percent(Number.parseFloat(match[1])) !== undefined ? text : undefined;
}

/**
 * Parses an incremental step knob: explicitly `null` or a non-positive number disables the
 * branch, an absent/invalid value falls back to the default.
 */
function asOptionalStep(val: unknown, fallback: number | null, integral: boolean): number | null {
  if (val === null) return null;
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  if (val <= 0) return null;
  return integral ? Math.floor(val) : val;
}

function asModelLimitMap(raw: unknown, inherited: LimitMap): LimitMap {
  const result = { ...inherited };
  if (!isObject(raw)) return result;
  for (const [key, entryVal] of Object.entries(raw)) {
    const limit = parseContextLimit(entryVal);
    if (limit !== undefined) result[key] = limit;
  }
  return result;
}

function asStringArray(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return [...fallback];
  return val.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

/** Only the two legacy force values are accepted; anything else keeps the inherited value. */
function isNudgeForce(val: unknown): val is NudgeForce {
  return val === "soft" || val === "strong";
}

/**
 * Resolves the net-yield gate in tokens. `minCompressibleTokens` wins; a legacy
 * `minCompressibleChars` value is converted so older configs keep their intent.
 */
function resolveMinCompressibleTokens(layer: Record<string, unknown>, fallback: number): number {
  if (layer.minCompressibleTokens !== undefined) {
    return asPositiveInt(layer.minCompressibleTokens, fallback, 0);
  }
  const chars = layer.minCompressibleChars;
  if (typeof chars !== "number" || !Number.isFinite(chars)) return fallback;
  return chars <= 0 ? 0 : estimateTokensFromChars(chars);
}

function parsePressure(value: unknown): Partial<PressurePromptPolicy> {
  const raw = asObject(value);
  const result: Partial<PressurePromptPolicy> = {};
  for (const key of ["softAction", "iterationAction", "ceilingAction"] as const) {
    const action = raw[key];
    if (typeof action === "string" && action.trim()) result[key] = action.trim();
  }
  return result;
}

/**
 * Overlays the pressure knobs shared by the global section and a role. An invalid value keeps the
 * inherited one; only a role reports the issue, because global defaults stay silent.
 */
function overlayPressureLimits<T extends PressureLimits>(
  inherited: T,
  raw: Record<string, unknown>,
  reportInvalidLimit?: (key: "minContextLimit" | "maxContextLimit") => void,
): T {
  const result = { ...inherited };

  for (const key of ["minContextLimit", "maxContextLimit"] as const) {
    const limit = parseContextLimit(raw[key]);
    if (limit !== undefined) result[key] = limit;
    else if (Object.hasOwn(raw, key)) reportInvalidLimit?.(key);
  }

  if (typeof raw.enabled === "boolean") result.enabled = raw.enabled;
  if (isNudgeForce(raw.nudgeForce)) result.nudgeForce = raw.nudgeForce;

  const threshold = finiteIn(raw.iterationNudgeThreshold, 1);
  if (threshold !== undefined) result.iterationNudgeThreshold = Math.floor(threshold);

  const dominance = percent(raw.blockMergeDominancePercent);
  if (dominance !== undefined) result.blockMergeDominancePercent = dominance;

  return result;
}

function mergeModelRoles(base: Record<string, string>, value: unknown): Record<string, string> {
  const result = blankRecord(base);
  for (const [key, role] of Object.entries(asObject(value))) {
    if (!key.startsWith("regex:") && !/^[^/\s]+\/\S+$/.test(key)) continue;
    if (role === null) delete result[key];
    else if (typeof role === "string" && role.trim()) result[key] = role.trim();
  }
  return result;
}

/** Merges named role policies by field, keeping inherited values on invalid input. */
function mergeRoles(inherited: RoleMap, value: unknown, warnings: string[]): RoleMap {
  const result = blankRecord(inherited);
  for (const [rawName, entry] of Object.entries(asObject(value))) {
    const name = rawName.trim();
    if (!name || !isObject(entry)) continue;

    const previous = result[name];
    const contextLimits = overlayPressureLimits(
      previous?.contextLimits ?? {},
      asObject(entry.contextLimits),
      (key) =>
        warnings.push(
          `roles[${JSON.stringify(name)}].contextLimits.${key}: invalid context limit; keeping inherited value.`,
        ),
    );

    result[name] = {
      contextLimits,
      prompts: {
        pressure: {
          ...previous?.prompts?.pressure,
          ...parsePressure(asObject(entry.prompts).pressure),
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
 * Resolve the static pressure policy for a model. Only explicitly mapped models receive a
 * role; unknown roles and unmapped models retain the base configuration.
 */
export function resolveModelPolicy(config: PiDcpConfig, modelKey?: string): PiDcpConfig {
  const name = modelKey ? findRole(config.modelRoles, modelKey) : undefined;
  if (!modelKey || name === undefined || !Object.hasOwn(config.roles, name)) return config;

  const baseLimits = config.contextLimits;
  const roleLimits: PressureLimits = config.roles[name].contextLimits ?? {};

  // Role limits reach the resolver as per-model overrides for the mapped model only.
  const withOverride = (table: LimitMap, limit: ContextLimitValue | undefined): LimitMap =>
    limit === undefined ? table : { ...table, [modelKey]: limit };

  return {
    ...config,
    contextLimits: {
      ...baseLimits,
      enabled: roleLimits.enabled ?? baseLimits.enabled,
      nudgeForce: roleLimits.nudgeForce ?? baseLimits.nudgeForce,
      iterationNudgeThreshold:
        roleLimits.iterationNudgeThreshold ?? baseLimits.iterationNudgeThreshold,
      blockMergeDominancePercent:
        roleLimits.blockMergeDominancePercent ?? baseLimits.blockMergeDominancePercent,
      modelMinLimits: withOverride(baseLimits.modelMinLimits, roleLimits.minContextLimit),
      modelMaxLimits: withOverride(baseLimits.modelMaxLimits, roleLimits.maxContextLimit),
    },
    prompts: {
      ...config.prompts,
      pressure: { ...config.prompts.pressure, ...config.roles[name].prompts?.pressure },
    },
  };
}

/** Overlays one JSON layer onto `base`; invalid fields keep the inherited value. */
function mergeConfigLayer(
  base: PiDcpConfig,
  override: Record<string, unknown> | null,
  warnings: string[],
): PiDcpConfig {
  if (!override) return base;

  const pruning = asObject(override.passivePruning);
  const limits = asObject(override.contextLimits);
  const prompts = asObject(override.prompts);
  const recall = asObject(override.recall);
  const ui = asObject(override.ui);
  const basePruning = base.passivePruning;
  const baseLimits = base.contextLimits;
  const fallbackProtectedTools = basePruning.protectedTools ?? [...BASE_PROTECTED_TOOLS];

  return {
    enabled: asBool(override.enabled, base.enabled),
    inlineReferences: {
      enabled: asBool(asObject(override.inlineReferences).enabled, base.inlineReferences.enabled),
    },
    disabledModels: asStringArray(override.disabledModels, base.disabledModels),
    modelRoles: mergeModelRoles(base.modelRoles, override.modelRoles),
    roles: mergeRoles(base.roles, override.roles, warnings),
    passivePruning: {
      enabled: asBool(pruning.enabled, basePruning.enabled),
      deduplicateTools: asBool(pruning.deduplicateTools, basePruning.deduplicateTools),
      supersedeWrites: asBool(pruning.supersedeWrites, basePruning.supersedeWrites),
      purgeErrors: asBool(pruning.purgeErrors, basePruning.purgeErrors),
      purgeErrorAfterTurns: asPositiveInt(
        pruning.purgeErrorAfterTurns,
        basePruning.purgeErrorAfterTurns,
        1,
      ),
      protectedRecentTurns: asPositiveInt(
        pruning.protectedRecentTurns,
        basePruning.protectedRecentTurns,
        0,
      ),
      protectedTools: asStringArray(pruning.protectedTools, fallbackProtectedTools),
    },
    contextLimits: overlayPressureLimits(
      {
        ...baseLimits,
        minContextPercent: percent(limits.minContextPercent) ?? baseLimits.minContextPercent,
        maxContextPercent: percent(limits.maxContextPercent) ?? baseLimits.maxContextPercent,
        modelMinLimits: asModelLimitMap(limits.modelMinLimits, baseLimits.modelMinLimits),
        modelMaxLimits: asModelLimitMap(limits.modelMaxLimits, baseLimits.modelMaxLimits),
        nudgeFrequency: asPositiveInt(limits.nudgeFrequency, baseLimits.nudgeFrequency ?? 5, 1),
        nudgeStepPercent: asOptionalStep(
          limits.nudgeStepPercent,
          baseLimits.nudgeStepPercent,
          false,
        ),
        nudgeStepTokens: asOptionalStep(limits.nudgeStepTokens, baseLimits.nudgeStepTokens, true),
        minCompressibleTokens: resolveMinCompressibleTokens(
          limits,
          baseLimits.minCompressibleTokens,
        ),
        summaryBuffer: asBool(limits.summaryBuffer, baseLimits.summaryBuffer),
      },
      limits,
    ),
    prompts: {
      injectSystemPrompt: asBool(prompts.injectSystemPrompt, base.prompts.injectSystemPrompt),
      pressure: { ...base.prompts.pressure, ...parsePressure(prompts.pressure) },
    },
    recall: {
      maxInlineChars: asPositiveInt(recall.maxInlineChars, base.recall.maxInlineChars, 500),
      overflowSnippetRadius: asPositiveInt(
        recall.overflowSnippetRadius,
        base.recall.overflowSnippetRadius,
        100,
      ),
      tempFileRetentionDays: asPositiveInt(
        recall.tempFileRetentionDays,
        base.recall.tempFileRetentionDays,
        1,
      ),
    },
    ui: { showStatusBar: asBool(ui.showStatusBar, base.ui.showStatusBar) },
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
  const projectPath =
    (options.projectTrusted ?? true)
      ? (options.projectConfigPath ??
        (options.cwd ? path.join(options.cwd, ".pi", "pi-dcp.json") : undefined))
      : undefined;

  let config = mergeConfigLayer(DEFAULT_PI_DCP_CONFIG, readLayer(globalPath, warnings), warnings);
  if (projectPath) {
    config = mergeConfigLayer(config, readLayer(projectPath, warnings), warnings);
  }

  // Copy before enforcing the cross-field invariants: with no layer applied,
  // `mergeConfigLayer` returns the shared `DEFAULT_PI_DCP_CONFIG` itself.
  const limits: ContextLimits = { ...config.contextLimits };
  if (limits.maxContextPercent <= limits.minContextPercent) {
    warnings.push(
      `contextLimits.maxContextPercent (${limits.maxContextPercent}) must be greater than minContextPercent (${limits.minContextPercent}); reset to defaults.`,
    );
    limits.maxContextPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.maxContextPercent;
    limits.minContextPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.minContextPercent;
  }

  // A soft nudge can only re-trigger through a positive step; with both steps disabled it
  // would fire once and never again, so fall back to the defaults instead.
  const steps = [limits.nudgeStepPercent, limits.nudgeStepTokens];
  if (!steps.some((step) => typeof step === "number" && step > 0)) {
    warnings.push(
      "contextLimits.nudgeStepPercent and nudgeStepTokens are both disabled; soft nudges would never re-trigger. Reset to defaults (10% / 25000 tokens).",
    );
    limits.nudgeStepPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.nudgeStepPercent;
    limits.nudgeStepTokens = DEFAULT_PI_DCP_CONFIG.contextLimits.nudgeStepTokens;
  }
  config = { ...config, contextLimits: limits };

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

/** Loads PiDcpConfig with two-level override precedence. */
export function loadPiDcpConfig(options: LoadConfigOptions = {}): PiDcpConfig {
  return loadPiDcpConfigWithWarnings(options).config;
}
