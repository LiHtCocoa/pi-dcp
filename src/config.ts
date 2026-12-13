import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { estimateTokensFromChars } from "./tokens.ts";
import {
  DEFAULT_PI_DCP_CONFIG,
  type ContextLimitValue,
  type ContextLimits,
  type PiDcpConfig,
  type RoleLimits,
} from "./config-schema.ts";

export * from "./config-schema.ts";

type JsonObject = Record<string, unknown>;

export function isDcpEnabledForModel(
  config: Pick<PiDcpConfig, "enabled" | "disabledModels">,
  modelKey?: string,
): boolean {
  return config.enabled && (modelKey === undefined || !config.disabledModels.includes(modelKey));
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

/** A missing or invalid knob inherits its previous value. Only declared keys can be set. */
function fields<T extends object>(
  value: unknown,
  parsers: { [K in keyof T]: (input: unknown) => T[K] | undefined },
): Partial<T> {
  const raw = asObject(value);
  const result: Partial<T> = {};
  for (const key in parsers) {
    if (!Object.hasOwn(parsers, key)) continue;
    const parsed = parsers[key](raw[key]);
    if (parsed !== undefined) result[key] = parsed;
  }
  return result;
}

function bool(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}

function integer(min: number) {
  return (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= min
      ? Math.floor(value)
      : undefined;
}

function percent(value: unknown) {
  return typeof value === "number" && value > 0 && value <= 100 ? value : undefined;
}

export function parseContextLimit(value: unknown): ContextLimitValue | undefined {
  if (typeof value !== "string") return integer(1)(value);
  const text = value.trim();
  const match = text.match(/^([0-9]+(?:[.][0-9]+)?)%$/);
  return match && percent(Number(match[1])) ? text : undefined;
}

function step(integral: boolean) {
  return (value: unknown) => {
    if (value === null) return null;
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    if (value <= 0) return null;
    return integral ? Math.floor(value) : value;
  };
}

function strings(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && !!item.trim());
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function pressurePrompts(prompts: unknown) {
  return fields(asObject(prompts).pressure, {
    softAction: text,
    iterationAction: text,
    ceilingAction: text,
  });
}

function roleLimits(raw: JsonObject) {
  return fields<RoleLimits>(raw, {
    enabled: bool,
    minContextLimit: parseContextLimit,
    maxContextLimit: parseContextLimit,
    nudgeForce: (value) => (value === "soft" || value === "strong" ? value : undefined),
    iterationNudgeThreshold: integer(1),
    blockMergeDominancePercent: percent,
  });
}

function mergeLimits(base: ContextLimits, raw: JsonObject): ContextLimits {
  const limits = {
    ...base,
    ...roleLimits(raw),
    ...fields(raw, {
      minContextPercent: percent,
      maxContextPercent: percent,
      nudgeFrequency: integer(1),
      nudgeStepPercent: step(false),
      nudgeStepTokens: step(true),
      minCompressibleTokens: integer(0),
      summaryBuffer: bool,
    }),
  };
  // Legacy character gate only applies when the token knob is absent in this layer.
  const chars = raw.minCompressibleChars;
  if (
    raw.minCompressibleTokens === undefined &&
    typeof chars === "number" &&
    Number.isFinite(chars)
  ) {
    limits.minCompressibleTokens = chars <= 0 ? 0 : estimateTokensFromChars(chars);
  }
  for (const key of ["modelMinLimits", "modelMaxLimits"] as const) {
    const table = blankRecord(base[key]);
    for (const [model, value] of Object.entries(asObject(raw[key]))) {
      const limit = parseContextLimit(value);
      if (limit !== undefined) table[model] = limit;
    }
    limits[key] = table;
  }
  return limits;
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
function mergeRoles(
  inherited: PiDcpConfig["roles"],
  value: unknown,
  warnings: string[],
): PiDcpConfig["roles"] {
  const result = blankRecord(inherited);
  for (const [rawName, entry] of Object.entries(asObject(value))) {
    const name = rawName.trim();
    if (!name || !isObject(entry)) continue;

    const previous = result[name];
    const raw = asObject(entry.contextLimits);
    const limits = roleLimits(raw);
    for (const key of ["minContextLimit", "maxContextLimit"] as const) {
      if (Object.hasOwn(raw, key) && limits[key] === undefined)
        warnings.push(
          `roles[${JSON.stringify(name)}].contextLimits.${key}: invalid context limit; keeping inherited value.`,
        );
    }
    result[name] = {
      contextLimits: { ...previous?.contextLimits, ...limits },
      prompts: {
        pressure: {
          ...previous?.prompts?.pressure,
          ...pressurePrompts(entry.prompts),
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

/** A role replaces the model override even if the selected percentage lacks a window.
 * Without a usable override, take the tighter of both global knobs. */
function thresholds(
  limits: ContextLimits,
  role: Partial<RoleLimits>,
  model: string | undefined,
  window: number | undefined,
) {
  function tier(key: "min" | "max") {
    const table = key === "min" ? limits.modelMinLimits : limits.modelMaxLimits;
    const override = role[`${key}ContextLimit`] ?? (model ? table[model] : undefined);
    const explicit = resolveContextTokenLimit(override, window);
    if (explicit !== undefined) return explicit;
    const absolute = resolveContextTokenLimit(limits[`${key}ContextLimit`], window);
    const relative = percentOfWindow(limits[`${key}ContextPercent`], window);
    if (absolute === undefined || relative === undefined) return absolute ?? relative;
    return Math.min(absolute, relative);
  }
  const min = tier("min");
  const max = tier("max");
  if (min === undefined || max === undefined || min < max) return { min, max };

  // Keep the configured min/max ratio so both knobs still scale, then force min below max.
  const { minContextPercent: minPct, maxContextPercent: maxPct } = limits;
  const scaled =
    minPct > 0 && maxPct > 0 ? Math.round(max * (minPct / maxPct)) : Math.round(max * 0.5);
  return { min: Math.max(1, Math.min(scaled, max - 1)), max };
}

/** The runtime never reads role mappings or limit tables. */
export function resolvePolicy(config: PiDcpConfig, modelKey?: string, contextWindow?: number) {
  const name = modelKey && findRole(config.modelRoles, modelKey);
  const role = name && Object.hasOwn(config.roles, name) ? config.roles[name] : undefined;
  const overrides = role?.contextLimits ?? {};
  const limits = config.contextLimits;
  const enabled = overrides.enabled ?? limits.enabled;
  const { min, max } = enabled
    ? thresholds(limits, overrides, modelKey, contextWindow)
    : { min: undefined, max: undefined };
  return {
    enabled: isDcpEnabledForModel(config, modelKey),
    inline: config.inlineReferences.enabled,
    pruning: config.passivePruning,
    pressure: {
      enabled,
      nudgeStepPercent: limits.nudgeStepPercent,
      nudgeStepTokens: limits.nudgeStepTokens,
      minCompressibleTokens: limits.minCompressibleTokens,
      iterationNudgeThreshold: overrides.iterationNudgeThreshold ?? limits.iterationNudgeThreshold,
      blockMergeDominancePercent:
        overrides.blockMergeDominancePercent ?? limits.blockMergeDominancePercent,
      nudgeForce: overrides.nudgeForce ?? limits.nudgeForce,
      summaryBuffer: limits.summaryBuffer,
      min,
      max,
    },
    prompts: {
      ...config.prompts,
      pressure: { ...config.prompts.pressure, ...role?.prompts?.pressure },
    },
    recall: config.recall,
  };
}

export type Policy = ReturnType<typeof resolvePolicy>;
export type PressurePolicy = Policy["pressure"];

function mergeConfigLayer(
  base: PiDcpConfig,
  raw: JsonObject | null,
  warnings: string[],
): PiDcpConfig {
  if (!raw) return base;
  return {
    ...base,
    ...fields(raw, { enabled: bool, disabledModels: strings }),
    inlineReferences: {
      ...base.inlineReferences,
      ...fields(raw.inlineReferences, { enabled: bool }),
    },
    modelRoles: mergeModelRoles(base.modelRoles, raw.modelRoles),
    roles: mergeRoles(base.roles, raw.roles, warnings),
    passivePruning: {
      ...base.passivePruning,
      ...fields(raw.passivePruning, {
        enabled: bool,
        deduplicateTools: bool,
        supersedeWrites: bool,
        purgeErrors: bool,
        purgeErrorAfterTurns: integer(1),
        protectedRecentTurns: integer(0),
        protectedTools: strings,
      }),
    },
    contextLimits: mergeLimits(base.contextLimits, asObject(raw.contextLimits)),
    prompts: {
      ...base.prompts,
      ...fields(raw.prompts, { injectSystemPrompt: bool }),
      pressure: { ...base.prompts.pressure, ...pressurePrompts(raw.prompts) },
    },
    recall: {
      ...base.recall,
      ...fields(raw.recall, {
        maxInlineChars: integer(500),
        overflowSnippetRadius: integer(100),
        tempFileRetentionDays: integer(1),
      }),
    },
    ui: { ...base.ui, ...fields(raw.ui, { showStatusBar: bool }) },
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
