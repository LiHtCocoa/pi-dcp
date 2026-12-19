import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseReminderTiming, type ReminderTimingMode } from "./economics.ts";
import { estimateTokensFromChars, formatTokenCount } from "./messages.ts";

export const BASE_PROTECTED_TOOLS = ["compress"] as const;
export type ContextLimitValue = number | string;
export type PressureTriggerKind = "none" | "soft" | "iteration" | "critical";
export type { LocatorMode, EffectiveInlineMode } from "./locators/types.ts";
export {
  DCP_SYSTEM_PROMPT,
  DCP_INLINE_REFERENCE_PROMPT,
  DCP_LINE_PREFIX_SYSTEM_PROMPT,
  LOCATOR_MODES,
} from "./locators/types.ts";
import { LOCATOR_MODES, type EffectiveInlineMode, type LocatorMode } from "./locators/types.ts";
import {
  allowSelfFromReference,
  resolveAddressingBehavior,
  resolveCompressBehavior,
  resolveCompressSurface,
  resolveReferenceBehavior,
  type CompressBehavior,
  type ReferenceBehavior,
} from "./surface.ts";

export const effectiveInlineMode = (ir?: {
  enabled?: boolean;
  mode?: EffectiveInlineMode;
}): EffectiveInlineMode => resolveReferenceBehavior(ir).kind;

export const effectiveAllowSelf = (ir?: {
  enabled?: boolean;
  mode?: EffectiveInlineMode;
  allowSelf?: boolean;
}): boolean =>
  ir && (ir.enabled !== undefined || ir.mode !== undefined)
    ? allowSelfFromReference(resolveReferenceBehavior(ir))
    : ir?.allowSelf === false
      ? false
      : true;

export function formatDcpSystemPrompt(
  mode: LocatorMode,
  inlineEnabled: boolean,
  opts: { allowSelf?: boolean; structured?: boolean; inlineMode?: EffectiveInlineMode } = {},
): string {
  const reference: ReferenceBehavior =
    !inlineEnabled || opts.inlineMode === "off"
      ? { kind: "off" }
      : opts.structured || opts.inlineMode === "structured"
        ? { kind: "structured" }
        : { kind: "inline", allowSelf: opts.allowSelf === true };
  return resolveCompressSurface({
    addressing: resolveAddressingBehavior(mode),
    reference,
  }).systemPrompt;
}

const SOFT_ACTION = "Consider folding completed ranges with `compress` using the IDs below.";
export const DEFAULT_PRESSURE_PROMPTS = {
  softAction: SOFT_ACTION,
  iterationAction: SOFT_ACTION,
  ceilingAction:
    "Call `compress` to bring context back under budget before starting new work (finish an in-progress atomic step first if needed).",
};
export type PressurePromptPolicy = typeof DEFAULT_PRESSURE_PROMPTS;

export function formatPressureNudge(ctx: {
  triggerKind: Exclude<PressureTriggerKind, "none">;
  rawTokens: number;
  softTarget: number;
  ceiling: number;
  assistantSteps?: number;
  idSpaceSnapshot: string;
  pressure?: PressurePromptPolicy;
  behavior?: CompressBehavior;
  inlineReferencesEnabled?: boolean;
  inlineMode?: EffectiveInlineMode;
  allowSelf?: boolean;
  codemodeActive?: boolean;
  locatorMode?: LocatorMode;
}): string {
  const budget = `${formatTokenCount(ctx.rawTokens)} / ${formatTokenCount(ctx.ceiling)} tokens`;
  const p = ctx.pressure ?? DEFAULT_PRESSURE_PROMPTS;
  const behavior: CompressBehavior =
    ctx.behavior ??
    ({
      addressing: resolveAddressingBehavior(ctx.locatorMode ?? "seq"),
      reference:
        ctx.inlineReferencesEnabled !== true
          ? { kind: "off" }
          : ctx.inlineMode === "structured"
            ? { kind: "structured" }
            : ctx.inlineMode === "off"
              ? { kind: "off" }
              : { kind: "inline", allowSelf: ctx.allowSelf !== false },
    } satisfies CompressBehavior);
  const surface = resolveCompressSurface(behavior);
  const adaptAction = (action: string) =>
    action === SOFT_ACTION ? surface.nudge.defaultAction : action;
  const header =
    ctx.triggerKind === "critical"
      ? `Context budget exceeded: ${budget} (configured ceiling).\n${p.ceilingAction}`
      : ctx.triggerKind === "iteration"
        ? `Context budget: ${budget} (${Math.max(0, Math.round(ctx.assistantSteps ?? 0))} assistant turns since the last user message).\n${adaptAction(p.iterationAction)}`
        : `Context budget: ${budget} (past ${formatTokenCount(ctx.softTarget)} soft target).\n${adaptAction(p.softAction)}`;
  const tip = surface.nudge.codemodeTip(ctx.codemodeActive);
  return `<dcp-system-reminder>\n${header}${tip}\n\n${ctx.idSpaceSnapshot}\n</dcp-system-reminder>`;
}

export const DEFAULT_PI_DCP_CONFIG = {
  enabled: true,
  inlineReferences: {
    enabled: false,
    allowSelf: false as boolean,
    mode: "inline" as EffectiveInlineMode,
  },
  locator: { mode: "line-prefix" as LocatorMode },
  disabledModels: [] as string[],
  modelRoles: {} as Record<string, string>,
  roles: {} as Record<string, DcpRolePolicy>,
  passivePruning: {
    enabled: false,
    deduplicateTools: true,
    supersedeWrites: true,
    purgeErrors: true,
    purgeErrorAfterTurns: 4,
    protectedRecentTurns: 4,
    protectedTools: [...BASE_PROTECTED_TOOLS] as string[],
  },
  contextLimits: {
    enabled: true,
    minContextLimit: 100_000 as ContextLimitValue,
    maxContextLimit: 200_000 as ContextLimitValue,
    minContextPercent: 50,
    maxContextPercent: 80,
    modelMinLimits: {} as Record<string, ContextLimitValue>,
    modelMaxLimits: {} as Record<string, ContextLimitValue>,
    nudgeStepPercent: 10 as number | null,
    nudgeStepTokens: 25_000 as number | null,
    minCompressibleTokens: 1_000,
    iterationNudgeThreshold: 12,
    blockMergeDominancePercent: 50,
    summaryBuffer: true,
    reminderTiming: "legacy" as ReminderTimingMode,
  },
  prompts: { injectSystemPrompt: true, pressure: { ...DEFAULT_PRESSURE_PROMPTS } },
  recall: { maxInlineChars: 20_000, overflowSnippetRadius: 1_500, tempFileRetentionDays: 7 },
  ui: { showStatusBar: true },
};

const ROLE_LIMITS = {
  enabled: true,
  minContextLimit: 1 as ContextLimitValue,
  maxContextLimit: 1 as ContextLimitValue,
  iterationNudgeThreshold: 1,
  blockMergeDominancePercent: 50,
};

export interface DcpRolePolicy {
  contextLimits?: Partial<typeof ROLE_LIMITS>;
  prompts?: { pressure?: Partial<PressurePromptPolicy> };
}
type DefaultPiDcpConfig = typeof DEFAULT_PI_DCP_CONFIG;
export type PiDcpConfig = Omit<DefaultPiDcpConfig, "inlineReferences"> & {
  inlineReferences: {
    enabled: boolean;
    allowSelf?: boolean;
    mode?: EffectiveInlineMode;
  };
};
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const blank = <T>(base?: Record<string, T>): Record<string, T> =>
  Object.assign(Object.create(null), base);
const int = (min: number) => (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= min ? Math.floor(v) : undefined;
const pct = (v: unknown) => (typeof v === "number" && v > 0 && v <= 100 ? v : undefined);
const step = (integral: boolean) => (v: unknown) =>
  v === null
    ? null
    : typeof v !== "number" || !Number.isFinite(v)
      ? undefined
      : v <= 0
        ? null
        : integral
          ? Math.floor(v)
          : v;

function parseLimit(v: unknown): ContextLimitValue | undefined {
  if (typeof v !== "string") return int(1)(v);
  const s = v.trim();
  const m = /^([0-9]+(?:[.][0-9]+)?)%$/.exec(s);
  return m && pct(Number(m[1])) ? s : undefined;
}

const parseReminderTimingValue = (v: unknown): ReminderTimingMode | undefined => {
  if (v === undefined) return undefined;
  const parsed = parseReminderTiming(v);
  return parsed.warning ? undefined : parsed.mode;
};

export function parseLocatorMode(v: unknown): LocatorMode | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  return (LOCATOR_MODES as readonly string[]).includes(s) ? (s as LocatorMode) : undefined;
}

export function parseInlineMode(v: unknown): EffectiveInlineMode | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  return s === "off" || s === "structured" || s === "inline" ? s : undefined;
}

const PARSERS: Record<string, (v: unknown) => unknown> = {
  minContextLimit: parseLimit,
  maxContextLimit: parseLimit,
  minContextPercent: pct,
  maxContextPercent: pct,
  blockMergeDominancePercent: pct,
  nudgeStepPercent: step(false),
  nudgeStepTokens: step(true),
  minCompressibleTokens: int(0),
  protectedRecentTurns: int(0),
  iterationNudgeThreshold: int(1),
  purgeErrorAfterTurns: int(1),
  tempFileRetentionDays: int(1),
  maxInlineChars: int(500),
  overflowSnippetRadius: int(100),
  reminderTiming: parseReminderTimingValue,
  "locator.mode": parseLocatorMode,
  "inlineReferences.mode": parseInlineMode,
};

function mergeKnown<T extends Obj>(
  schema: T,
  raw: unknown,
  seed: Obj = { ...schema },
  prefix = "",
): T {
  if (!isObj(raw)) return seed as T;
  const out: Obj = { ...seed };
  for (const k of Object.keys(schema)) {
    if (!Object.hasOwn(raw, k)) continue;
    const [v, b] = [raw[k], schema[k]];
    const pathKey = prefix ? `${prefix}.${k}` : k;
    const parser = PARSERS[pathKey] ?? PARSERS[k];
    if (parser) {
      const p = parser(v);
      if (p !== undefined) out[k] = p;
    } else if (typeof b === "boolean") {
      if (typeof v === "boolean") out[k] = v;
    } else if (typeof b === "string") {
      if (typeof v === "string" && v.trim()) out[k] = v.trim();
    } else if (Array.isArray(b)) {
      if (Array.isArray(v))
        out[k] = v.filter((x): x is string => typeof x === "string" && !!x.trim());
    } else if (isObj(b) && Object.keys(b).length) {
      out[k] = mergeKnown(b, v, isObj(out[k]) ? out[k] : { ...b }, pathKey);
    }
  }
  return out as T;
}

const regexCache = new Map<string, RegExp | null>();
function compileRegex(key: string): RegExp | null {
  if (!regexCache.has(key)) {
    let re: RegExp | null = null;
    if (key.length > 6) {
      try {
        re = new RegExp(key.slice(6));
      } catch {
        re = null;
      }
    }
    regexCache.set(key, re);
  }
  return regexCache.get(key)!;
}

function mergeTable<T>(
  base: Record<string, T>,
  raw: unknown,
  accept: (k: string, v: unknown) => T | null | undefined,
) {
  const out = blank(base);
  if (!isObj(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const p = accept(k, v);
    if (p === null) delete out[k];
    else if (p !== undefined) out[k] = p;
  }
  return out;
}

function mergeLayer(base: PiDcpConfig, filePath: string, warnings: string[]): PiDcpConfig {
  let raw: unknown;
  try {
    if (!fs.existsSync(filePath)) return base;
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    warnings.push(`Config parse error (${filePath}): ${err instanceof Error ? err.message : err}`);
    return base;
  }
  if (!isObj(raw)) {
    warnings.push(`Invalid config format (expected object): ${filePath}`);
    return base;
  }
  const next = mergeKnown(base, raw);
  const rawInline = isObj(raw.inlineReferences) ? raw.inlineReferences : {};
  const resolvedInlineMode = effectiveInlineMode(next.inlineReferences);
  if (
    rawInline.enabled === true &&
    !Object.hasOwn(rawInline, "allowSelf") &&
    resolvedInlineMode === "inline" &&
    Object.hasOwn(next, "inlineReferences")
  ) {
    next.inlineReferences.allowSelf = true;
  } else if (
    resolvedInlineMode !== "inline" &&
    !Object.hasOwn(rawInline, "allowSelf") &&
    Object.hasOwn(next, "inlineReferences")
  ) {
    next.inlineReferences.allowSelf = false;
  }
  if (Object.hasOwn(rawInline, "mode") && parseInlineMode(rawInline.mode) === undefined) {
    warnings.push(
      `inlineReferences.mode must be "off", "structured", or "inline" (${filePath}); kept "${next.inlineReferences.mode}".`,
    );
  }
  const rawLoc = isObj(raw.locator) ? raw.locator : {};
  if (Object.hasOwn(rawLoc, "mode") && parseLocatorMode(rawLoc.mode) === undefined) {
    warnings.push(
      `locator.mode must be one of ${LOCATOR_MODES.join(", ")} (${filePath}); kept "${next.locator.mode}".`,
    );
  }
  const rawLim = isObj(raw.contextLimits) ? raw.contextLimits : {};
  if (
    Object.hasOwn(rawLim, "reminderTiming") &&
    parseReminderTimingValue(rawLim.reminderTiming) === undefined
  ) {
    warnings.push(
      `contextLimits.reminderTiming must be "legacy", "shadow", or "economic" (${filePath}); kept "${next.contextLimits.reminderTiming}".`,
    );
  }
  const limits = {
    ...next.contextLimits,
    modelMinLimits: mergeTable(base.contextLimits.modelMinLimits, rawLim.modelMinLimits, (_, v) =>
      parseLimit(v),
    ),
    modelMaxLimits: mergeTable(base.contextLimits.modelMaxLimits, rawLim.modelMaxLimits, (_, v) =>
      parseLimit(v),
    ),
  };
  const chars = rawLim.minCompressibleChars;
  if (
    rawLim.minCompressibleTokens === undefined &&
    typeof chars === "number" &&
    Number.isFinite(chars)
  ) {
    limits.minCompressibleTokens = chars <= 0 ? 0 : estimateTokensFromChars(chars);
  }
  const modelRoles = mergeTable(base.modelRoles, raw.modelRoles, (k, v) =>
    !k.startsWith("regex:") && !/^[^/\s]+\/\S+$/.test(k)
      ? undefined
      : v === null
        ? null
        : typeof v === "string" && v.trim()
          ? v.trim()
          : undefined,
  );
  const roles = blank(base.roles);
  if (isObj(raw.roles)) {
    for (const [rawName, entry] of Object.entries(raw.roles)) {
      const name = rawName.trim();
      if (!name || !isObj(entry)) continue;
      const rlRaw = isObj(entry.contextLimits) ? entry.contextLimits : {};
      for (const k of ["minContextLimit", "maxContextLimit"] as const) {
        if (Object.hasOwn(rlRaw, k) && parseLimit(rlRaw[k]) === undefined) {
          warnings.push(`roles[${JSON.stringify(name)}].contextLimits.${k}: invalid limit`);
        }
      }
      const pRaw =
        isObj(entry.prompts) && isObj(entry.prompts.pressure) ? entry.prompts.pressure : {};
      roles[name] = {
        contextLimits: mergeKnown(ROLE_LIMITS, rlRaw, { ...roles[name]?.contextLimits }),
        prompts: {
          pressure: mergeKnown(DEFAULT_PRESSURE_PROMPTS, pRaw, {
            ...roles[name]?.prompts?.pressure,
          }),
        },
      };
    }
  }
  return { ...next, contextLimits: limits, modelRoles, roles };
}

export const isDcpEnabledForModel = (
  config: Pick<PiDcpConfig, "enabled" | "disabledModels">,
  modelKey?: string,
) => config.enabled && (modelKey === undefined || !config.disabledModels.includes(modelKey));

const pctTokens = (p: number, win?: number) =>
  win && Number.isFinite(win) && win > 0 && p > 0 && p <= 100
    ? Math.round((p / 100) * win)
    : undefined;

const toTokens = (v?: ContextLimitValue, win?: number) => {
  const l = parseLimit(v);
  return typeof l === "number" ? l : l ? pctTokens(Number.parseFloat(l), win) : undefined;
};

export function resolvePolicy(config: PiDcpConfig, modelKey?: string, window?: number) {
  const roleName = !modelKey
    ? undefined
    : Object.hasOwn(config.modelRoles, modelKey)
      ? config.modelRoles[modelKey]
      : Object.entries(config.modelRoles).find(
          ([k]) => k.startsWith("regex:") && compileRegex(k)?.test(modelKey),
        )?.[1];
  const role =
    roleName && Object.hasOwn(config.roles, roleName) ? config.roles[roleName] : undefined;
  const ov = role?.contextLimits ?? {};
  const lim = config.contextLimits;
  const enabled = ov.enabled ?? lim.enabled;
  const tier = (k: "min" | "max") => {
    const tbl = k === "min" ? lim.modelMinLimits : lim.modelMaxLimits;
    const exp = toTokens(ov[`${k}ContextLimit`] ?? (modelKey ? tbl[modelKey] : undefined), window);
    if (exp !== undefined) return exp;
    const [abs, rel] = [
      toTokens(lim[`${k}ContextLimit`], window),
      pctTokens(lim[`${k}ContextPercent`], window),
    ];
    return abs !== undefined && rel !== undefined ? Math.min(abs, rel) : (abs ?? rel);
  };
  let min = enabled ? tier("min") : undefined;
  const max = enabled ? tier("max") : undefined;
  if (min !== undefined && max !== undefined && min >= max) {
    const ratio =
      lim.minContextPercent > 0 && lim.maxContextPercent > 0
        ? lim.minContextPercent / lim.maxContextPercent
        : 0.5;
    min = Math.max(1, Math.min(Math.round(max * ratio), max - 1));
  }
  const behavior = resolveCompressBehavior(config, DEFAULT_PI_DCP_CONFIG.locator.mode);
  const allowSelf = allowSelfFromReference(behavior.reference);
  return {
    enabled: isDcpEnabledForModel(config, modelKey),
    behavior,
    inline: behavior.reference.kind !== "off",
    inlineMode: behavior.reference.kind,
    inlineAllowSelf: allowSelf,
    inlinePromptSelf: allowSelf,
    locatorMode: behavior.addressing.mode,
    pruning: config.passivePruning,
    pressure: {
      ...lim,
      enabled,
      iterationNudgeThreshold: ov.iterationNudgeThreshold ?? lim.iterationNudgeThreshold,
      blockMergeDominancePercent: ov.blockMergeDominancePercent ?? lim.blockMergeDominancePercent,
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

export function loadPiDcpConfigWithWarnings(
  opts: {
    cwd?: string;
    globalConfigPath?: string;
    projectConfigPath?: string;
    projectTrusted?: boolean;
  } = {},
) {
  const warnings: string[] = [];
  const defaultAgentDir =
    process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
  const globalPath = opts.globalConfigPath ?? path.join(defaultAgentDir, "pi-dcp.json");
  const projectPath =
    (opts.projectTrusted ?? true)
      ? (opts.projectConfigPath ??
        (opts.cwd ? path.join(opts.cwd, ".pi", "pi-dcp.json") : undefined))
      : undefined;
  let config = mergeLayer(DEFAULT_PI_DCP_CONFIG, globalPath, warnings);
  if (projectPath) config = mergeLayer(config, projectPath, warnings);
  const lim = { ...config.contextLimits };
  const def = DEFAULT_PI_DCP_CONFIG.contextLimits;
  if (lim.maxContextPercent <= lim.minContextPercent) {
    warnings.push(
      "contextLimits.maxContextPercent must exceed minContextPercent; reset to defaults.",
    );
    [lim.minContextPercent, lim.maxContextPercent] = [def.minContextPercent, def.maxContextPercent];
  }
  if (![lim.nudgeStepPercent, lim.nudgeStepTokens].some((s) => typeof s === "number" && s > 0)) {
    warnings.push("nudgeStepPercent and nudgeStepTokens are both disabled; reset to defaults.");
    [lim.nudgeStepPercent, lim.nudgeStepTokens] = [def.nudgeStepPercent, def.nudgeStepTokens];
  }
  config = { ...config, contextLimits: lim };
  for (const [k, role] of Object.entries(config.modelRoles)) {
    if (k.startsWith("regex:") && !compileRegex(k))
      warnings.push(`modelRoles[${k}] has an invalid or empty regex.`);
    else if (!Object.hasOwn(config.roles, role))
      warnings.push(`modelRoles[${k}] references unknown role "${role}".`);
  }
  return { config, warnings };
}

export const loadPiDcpConfig = (opts?: Parameters<typeof loadPiDcpConfigWithWarnings>[0]) =>
  loadPiDcpConfigWithWarnings(opts).config;
