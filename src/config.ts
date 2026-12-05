import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { estimateTokensFromChars } from "./tokens.ts";
import type {
  ContextLimitValue,
  DcpRoleOverride,
  NudgeMode,
  PiDcpConfig,
  PressurePromptOverrides,
} from "./types.ts";

/** Tools always excluded from passive pruning to prevent recursive or destructive pruning. */
export const BASE_PROTECTED_TOOLS = ["compress"] as const;

export const DEFAULT_PI_DCP_CONFIG: PiDcpConfig = {
  enabled: true,
  disabledModels: [],
  role: undefined,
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
    nudgeMode: "full",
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
    nudgeForce: "soft",
    summaryBuffer: true,
  },
  prompts: {
    injectSystemPrompt: true,
    pressure: {},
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
  modelId: string | undefined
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
  base: Record<string, ContextLimitValue>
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

function asNudgeMode(val: unknown, fallback: NudgeMode): NudgeMode {
  return val === "full" || val === "ceiling-only" || val === "off" ? val : fallback;
}

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asPressurePromptOverrides(
  val: unknown,
  base: PressurePromptOverrides = {}
): PressurePromptOverrides {
  const result: PressurePromptOverrides = { ...base };
  if (!val || typeof val !== "object" || Array.isArray(val)) return result;
  const obj = val as Record<string, unknown>;
  const softAction = asNonEmptyString(obj.softAction);
  const iterationAction = asNonEmptyString(obj.iterationAction);
  const ceilingAction = asNonEmptyString(obj.ceilingAction);
  if (softAction !== undefined) result.softAction = softAction;
  if (iterationAction !== undefined) result.iterationAction = iterationAction;
  if (ceilingAction !== undefined) result.ceilingAction = ceilingAction;
  return result;
}

function parsePartialContextLimits(
  raw: Record<string, unknown>,
  base: Partial<PiDcpConfig["contextLimits"]> = {}
): Partial<PiDcpConfig["contextLimits"]> {
  const next: Partial<PiDcpConfig["contextLimits"]> = {
    ...base,
    ...(base.modelMinLimits ? { modelMinLimits: { ...base.modelMinLimits } } : {}),
    ...(base.modelMaxLimits ? { modelMaxLimits: { ...base.modelMaxLimits } } : {}),
  };

  if (typeof raw.enabled === "boolean") next.enabled = raw.enabled;
  if (raw.nudgeMode === "full" || raw.nudgeMode === "ceiling-only" || raw.nudgeMode === "off") {
    next.nudgeMode = raw.nudgeMode;
  }
  if (isValidContextLimit(raw.minContextLimit)) {
    next.minContextLimit =
      typeof raw.minContextLimit === "number"
        ? Math.floor(raw.minContextLimit)
        : raw.minContextLimit.trim();
  }
  if (isValidContextLimit(raw.maxContextLimit)) {
    next.maxContextLimit =
      typeof raw.maxContextLimit === "number"
        ? Math.floor(raw.maxContextLimit)
        : raw.maxContextLimit.trim();
  }
  if (typeof raw.minContextPercent === "number" && Number.isFinite(raw.minContextPercent) && raw.minContextPercent > 0 && raw.minContextPercent <= 100) {
    next.minContextPercent = raw.minContextPercent;
  }
  if (typeof raw.maxContextPercent === "number" && Number.isFinite(raw.maxContextPercent) && raw.maxContextPercent > 0 && raw.maxContextPercent <= 100) {
    next.maxContextPercent = raw.maxContextPercent;
  }
  if (raw.modelMinLimits && typeof raw.modelMinLimits === "object" && !Array.isArray(raw.modelMinLimits)) {
    next.modelMinLimits = asModelLimitMap(raw.modelMinLimits, next.modelMinLimits ?? {});
  }
  if (raw.modelMaxLimits && typeof raw.modelMaxLimits === "object" && !Array.isArray(raw.modelMaxLimits)) {
    next.modelMaxLimits = asModelLimitMap(raw.modelMaxLimits, next.modelMaxLimits ?? {});
  }
  if (raw.nudgeStepPercent !== undefined) {
    const parsed = asOptionalStep(raw.nudgeStepPercent, next.nudgeStepPercent ?? null, false);
    if (raw.nudgeStepPercent === null || (typeof raw.nudgeStepPercent === "number" && Number.isFinite(raw.nudgeStepPercent))) {
      next.nudgeStepPercent = parsed;
    }
  }
  if (raw.nudgeStepTokens !== undefined) {
    const parsed = asOptionalStep(raw.nudgeStepTokens, next.nudgeStepTokens ?? null, true);
    if (raw.nudgeStepTokens === null || (typeof raw.nudgeStepTokens === "number" && Number.isFinite(raw.nudgeStepTokens))) {
      next.nudgeStepTokens = parsed;
    }
  }
  // Invalid role values inherit the effective base, not the built-in default.
  if (raw.minCompressibleTokens !== undefined) {
    if (typeof raw.minCompressibleTokens === "number" && Number.isFinite(raw.minCompressibleTokens) && raw.minCompressibleTokens >= 0) {
      next.minCompressibleTokens = Math.floor(raw.minCompressibleTokens);
    }
  } else if (typeof raw.minCompressibleChars === "number" && Number.isFinite(raw.minCompressibleChars)) {
    next.minCompressibleTokens = raw.minCompressibleChars <= 0 ? 0 : estimateTokensFromChars(raw.minCompressibleChars);
  }
  if (typeof raw.iterationNudgeThreshold === "number" && Number.isFinite(raw.iterationNudgeThreshold) && raw.iterationNudgeThreshold >= 1) {
    next.iterationNudgeThreshold = Math.floor(raw.iterationNudgeThreshold);
  }
  if (raw.nudgeForce === "soft" || raw.nudgeForce === "strong") {
    next.nudgeForce = raw.nudgeForce;
  }
  if (typeof raw.summaryBuffer === "boolean") {
    next.summaryBuffer = raw.summaryBuffer;
  }

  return next;
}

function mergeRoleOverride(
  base: DcpRoleOverride | undefined,
  raw: Record<string, unknown>
): DcpRoleOverride {
  const next: DcpRoleOverride = {
    ...(base ? { ...base } : {}),
  };

  if (typeof raw.enabled === "boolean") {
    next.enabled = raw.enabled;
  }
  if (Array.isArray(raw.disabledModels)) {
    next.disabledModels = asStringArray(raw.disabledModels, next.disabledModels ?? []);
  }
  if (raw.contextLimits && typeof raw.contextLimits === "object" && !Array.isArray(raw.contextLimits)) {
    next.contextLimits = parsePartialContextLimits(
      raw.contextLimits as Record<string, unknown>,
      next.contextLimits
    );
  }

  // Normalize both spellings at each layer: the project layer must win even
  // when it uses a different spelling from the global layer.
  let pressure: PressurePromptOverrides = {
    ...(base?.prompts?.pressure ?? {}),
    ...(base?.pressurePrompt ?? {}),
  };
  let injectSystemPrompt = base?.prompts?.injectSystemPrompt;
  if (raw.prompts && typeof raw.prompts === "object" && !Array.isArray(raw.prompts)) {
    const pr = raw.prompts as Record<string, unknown>;
    if (typeof pr.injectSystemPrompt === "boolean") injectSystemPrompt = pr.injectSystemPrompt;
    pressure = asPressurePromptOverrides(pr.pressure, pressure);
  }
  pressure = asPressurePromptOverrides(raw.pressurePrompt, pressure);
  delete next.pressurePrompt;
  if (injectSystemPrompt !== undefined || Object.keys(pressure).length > 0) {
    next.prompts = {
      ...(injectSystemPrompt !== undefined ? { injectSystemPrompt } : {}),
      ...(Object.keys(pressure).length > 0 ? { pressure } : {}),
    };
  }

  return next;
}

/** Merge exact model assignments; null explicitly removes an inherited mapping. */
function asModelRolesMap(val: unknown, base: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = Object.assign(Object.create(null), base);
  if (!val || typeof val !== "object" || Array.isArray(val)) return result;
  for (const [key, entry] of Object.entries(val)) {
    const modelKey = key.trim();
    if (!/^[^/\s]+\/\S+$/.test(modelKey)) continue;
    if (entry === null) {
      delete result[modelKey];
    } else {
      const role = asNonEmptyString(entry);
      if (role) result[modelKey] = role;
    }
  }
  return result;
}

function asRolesMap(
  val: unknown,
  base: Record<string, DcpRoleOverride>
): Record<string, DcpRoleOverride> {
  const result: Record<string, DcpRoleOverride> = Object.create(null);
  for (const [roleName, entry] of Object.entries(base)) {
    result[roleName] = {
      ...entry,
      ...(entry.disabledModels ? { disabledModels: [...entry.disabledModels] } : {}),
      ...(entry.contextLimits
        ? {
            contextLimits: {
              ...entry.contextLimits,
              ...(entry.contextLimits.modelMinLimits
                ? { modelMinLimits: { ...entry.contextLimits.modelMinLimits } }
                : {}),
              ...(entry.contextLimits.modelMaxLimits
                ? { modelMaxLimits: { ...entry.contextLimits.modelMaxLimits } }
                : {}),
            },
          }
        : {}),
      ...(entry.prompts
        ? {
            prompts: {
              ...entry.prompts,
              ...(entry.prompts.pressure ? { pressure: { ...entry.prompts.pressure } } : {}),
            },
          }
        : {}),
      ...(entry.pressurePrompt ? { pressurePrompt: { ...entry.pressurePrompt } } : {}),
    };
  }

  if (!val || typeof val !== "object" || Array.isArray(val)) return result;
  for (const [rawName, entryVal] of Object.entries(val as Record<string, unknown>)) {
    const roleName = rawName.trim();
    if (!roleName || !entryVal || typeof entryVal !== "object" || Array.isArray(entryVal)) {
      continue;
    }
    result[roleName] = mergeRoleOverride(result[roleName], entryVal as Record<string, unknown>);
  }
  return result;
}

/**
 * Resolves the net-yield gate in tokens. `minCompressibleTokens` wins; when it is absent, a
 * legacy `minCompressibleChars` value is converted so older config files keep the same intent
 * (4000 chars -> 1000 tokens).
 */
function resolveMinCompressibleTokens(
  layer: Record<string, unknown>,
  fallback: number
): number {
  if (layer.minCompressibleTokens !== undefined) {
    return asPositiveInt(layer.minCompressibleTokens, fallback, 0);
  }
  if (typeof layer.minCompressibleChars === "number" && Number.isFinite(layer.minCompressibleChars)) {
    if (layer.minCompressibleChars <= 0) return 0;
    return estimateTokensFromChars(layer.minCompressibleChars);
  }
  return fallback;
}

function mergeConfigLayer(
  base: PiDcpConfig,
  override: Record<string, unknown> | null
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
    override.ui && typeof override.ui === "object"
      ? (override.ui as Record<string, unknown>)
      : {};

  const nextRole =
    override.role === null
      ? undefined
      : (asNonEmptyString(override.role) ?? base.role);

  return {
    enabled: asBool(override.enabled, base.enabled),
    disabledModels: asStringArray(override.disabledModels, base.disabledModels),
    role: nextRole,
    modelRoles: asModelRolesMap(override.modelRoles, base.modelRoles),
    roles: asRolesMap(override.roles, base.roles),
    passivePruning: {
      enabled: asBool(pp.enabled, base.passivePruning.enabled),
      deduplicateTools: asBool(pp.deduplicateTools, base.passivePruning.deduplicateTools),
      supersedeWrites: asBool(pp.supersedeWrites, base.passivePruning.supersedeWrites),
      purgeErrors: asBool(pp.purgeErrors, base.passivePruning.purgeErrors),
      purgeErrorAfterTurns: asPositiveInt(
        pp.purgeErrorAfterTurns,
        base.passivePruning.purgeErrorAfterTurns,
        1
      ),
      protectedRecentTurns: asPositiveInt(
        pp.protectedRecentTurns,
        base.passivePruning.protectedRecentTurns,
        0
      ),
      protectedTools: asStringArray(
        pp.protectedTools,
        base.passivePruning.protectedTools ?? [...BASE_PROTECTED_TOOLS]
      ),
    },
    contextLimits: {
      enabled: asBool(cl.enabled, base.contextLimits.enabled),
      nudgeMode: asNudgeMode(cl.nudgeMode, base.contextLimits.nudgeMode),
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
        false
      ),
      nudgeStepTokens: asOptionalStep(cl.nudgeStepTokens, base.contextLimits.nudgeStepTokens, true),
      minCompressibleTokens: resolveMinCompressibleTokens(cl, base.contextLimits.minCompressibleTokens),
      iterationNudgeThreshold: asPositiveInt(
        cl.iterationNudgeThreshold,
        base.contextLimits.iterationNudgeThreshold,
        1
      ),
      nudgeForce: asNudgeForce(cl.nudgeForce, base.contextLimits.nudgeForce),
      summaryBuffer: asBool(cl.summaryBuffer, base.contextLimits.summaryBuffer),
    },
    prompts: {
      injectSystemPrompt: asBool(pr.injectSystemPrompt, base.prompts.injectSystemPrompt),
      pressure: asPressurePromptOverrides(pr.pressure, base.prompts.pressure),
    },
    recall: {
      maxInlineChars: asPositiveInt(rc.maxInlineChars, base.recall.maxInlineChars, 500),
      overflowSnippetRadius: asPositiveInt(
        rc.overflowSnippetRadius,
        base.recall.overflowSnippetRadius,
        100
      ),
      tempFileRetentionDays: asPositiveInt(
        rc.tempFileRetentionDays,
        base.recall.tempFileRetentionDays,
        1
      ),
    },
    ui: {
      showStatusBar: asBool(ui.showStatusBar, base.ui.showStatusBar),
    },
  };
}

function validateContextLimits(
  limits: PiDcpConfig["contextLimits"],
  prefix: string,
  warnings: string[]
): void {
  if (limits.maxContextPercent <= limits.minContextPercent) {
    warnings.push(
      `${prefix}.maxContextPercent (${limits.maxContextPercent}) must be greater than minContextPercent (${limits.minContextPercent}); reset to defaults.`
    );
    limits.maxContextPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.maxContextPercent;
    limits.minContextPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.minContextPercent;
  }

  // A soft nudge can only re-trigger through a positive step; with both steps disabled it
  // would fire once and never again, so fall back to the defaults instead.
  if (limits.nudgeMode === "full") {
    const hasPercentStep =
      typeof limits.nudgeStepPercent === "number" && limits.nudgeStepPercent > 0;
    const hasTokenStep =
      typeof limits.nudgeStepTokens === "number" && limits.nudgeStepTokens > 0;
    if (!hasPercentStep && !hasTokenStep) {
      warnings.push(
        `${prefix}.nudgeStepPercent and nudgeStepTokens are both disabled; soft nudges would never re-trigger. Reset to defaults (10% / 25000 tokens).`
      );
      limits.nudgeStepPercent = DEFAULT_PI_DCP_CONFIG.contextLimits.nudgeStepPercent;
      limits.nudgeStepTokens = DEFAULT_PI_DCP_CONFIG.contextLimits.nudgeStepTokens;
    }
  }
}

export interface ResolveRoleOptions {
  /** Highest priority: explicit runtime override (e.g. `/dcp-role <name>`). */
  runtimeRole?: string;
  /** CLI flag value from `pi.getFlag("dcp-role")`. */
  flagRole?: unknown;
  /** Environment variables (reads `PI_DCP_ROLE`, then `PI_ROLE`). */
  env?: NodeJS.ProcessEnv;
  /** Active model key, in provider/modelId form. */
  modelKey?: string;
  modelRoles?: Readonly<Record<string, string>>;
  /** Default role from `pi-dcp.json`. */
  configRole?: string;
}

/**
 * Resolves the active role name with precedence:
 *   runtimeRole > CLI flag (--dcp-role) > env (PI_DCP_ROLE > PI_ROLE) > modelRoles[modelKey] > config.role
 */
export function resolveRoleName(options: ResolveRoleOptions = {}): string | undefined {
  const modelRole = options.modelKey && options.modelRoles && Object.hasOwn(options.modelRoles, options.modelKey)
    ? options.modelRoles[options.modelKey]
    : undefined;
  return (
    asNonEmptyString(options.runtimeRole) ??
    asNonEmptyString(options.flagRole) ??
    asNonEmptyString(options.env?.PI_DCP_ROLE) ??
    asNonEmptyString(options.env?.PI_ROLE) ??
    asNonEmptyString(modelRole) ??
    asNonEmptyString(options.configRole)
  );
}

export interface EffectivePiDcpConfig {
  config: PiDcpConfig;
  activeRole?: string;
  warnings: string[];
}

/**
 * Applies a named role overlay from `base.roles` onto `base` and validates the resulting
 * thresholds. Unknown role names emit a non-fatal warning and fall back to `base`.
 */
export function resolveEffectiveConfig(
  base: PiDcpConfig,
  role?: string
): EffectivePiDcpConfig {
  const normalizedRole = asNonEmptyString(role);
  if (!normalizedRole) {
    return { config: base, activeRole: undefined, warnings: [] };
  }

  const overlay = Object.hasOwn(base.roles, normalizedRole) ? base.roles[normalizedRole] : undefined;
  if (!overlay) {
    return {
      config: base,
      activeRole: undefined,
      warnings: [`Unknown role "${normalizedRole}"; falling back to default configuration.`],
    };
  }

  const clOverlay = overlay.contextLimits;
  const mergedContextLimits: PiDcpConfig["contextLimits"] = {
    ...base.contextLimits,
    ...(clOverlay?.enabled !== undefined ? { enabled: clOverlay.enabled } : {}),
    ...(clOverlay?.nudgeMode !== undefined ? { nudgeMode: clOverlay.nudgeMode } : {}),
    ...(clOverlay?.minContextLimit !== undefined ? { minContextLimit: clOverlay.minContextLimit } : {}),
    ...(clOverlay?.maxContextLimit !== undefined ? { maxContextLimit: clOverlay.maxContextLimit } : {}),
    ...(clOverlay?.minContextPercent !== undefined ? { minContextPercent: clOverlay.minContextPercent } : {}),
    ...(clOverlay?.maxContextPercent !== undefined ? { maxContextPercent: clOverlay.maxContextPercent } : {}),
    modelMinLimits: {
      ...base.contextLimits.modelMinLimits,
      ...(clOverlay?.modelMinLimits ?? {}),
    },
    modelMaxLimits: {
      ...base.contextLimits.modelMaxLimits,
      ...(clOverlay?.modelMaxLimits ?? {}),
    },
    ...(clOverlay?.nudgeStepPercent !== undefined ? { nudgeStepPercent: clOverlay.nudgeStepPercent } : {}),
    ...(clOverlay?.nudgeStepTokens !== undefined ? { nudgeStepTokens: clOverlay.nudgeStepTokens } : {}),
    ...(clOverlay?.minCompressibleTokens !== undefined
      ? { minCompressibleTokens: clOverlay.minCompressibleTokens }
      : {}),
    ...(clOverlay?.iterationNudgeThreshold !== undefined
      ? { iterationNudgeThreshold: clOverlay.iterationNudgeThreshold }
      : {}),
    ...(clOverlay?.nudgeForce !== undefined ? { nudgeForce: clOverlay.nudgeForce } : {}),
    ...(clOverlay?.summaryBuffer !== undefined ? { summaryBuffer: clOverlay.summaryBuffer } : {}),
  };

  const mergedPressure: PressurePromptOverrides = {
    ...base.prompts.pressure,
    ...(overlay.prompts?.pressure ?? {}),
    ...(overlay.pressurePrompt ?? {}),
  };

  const merged: PiDcpConfig = {
    ...base,
    enabled: overlay.enabled ?? base.enabled,
    disabledModels: overlay.disabledModels ? [...overlay.disabledModels] : [...base.disabledModels],
    contextLimits: mergedContextLimits,
    prompts: {
      injectSystemPrompt: overlay.prompts?.injectSystemPrompt ?? base.prompts.injectSystemPrompt,
      pressure: mergedPressure,
    },
  };

  const warnings: string[] = [];
  validateContextLimits(merged.contextLimits, `roles.${normalizedRole}.contextLimits`, warnings);

  return { config: merged, activeRole: normalizedRole, warnings };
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
  let config = mergeConfigLayer(DEFAULT_PI_DCP_CONFIG, globalLayer.value);

  if (projectPath) {
    const projectLayer = readJsonObject(projectPath);
    if (projectLayer.warning) warnings.push(projectLayer.warning);
    config = mergeConfigLayer(config, projectLayer.value);
  }

  validateContextLimits(config.contextLimits, "contextLimits", warnings);

  return { config, warnings };
}

/**
 * Loads PiDcpConfig with two-level override precedence:
 * defaults <- ~/.pi/agent/pi-dcp.json <- <cwd>/.pi/pi-dcp.json
 */
export function loadPiDcpConfig(options: LoadConfigOptions = {}): PiDcpConfig {
  return loadPiDcpConfigWithWarnings(options).config;
}
