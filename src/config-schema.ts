import { DEFAULT_PRESSURE_PROMPTS } from "./prompts.ts";

/** Tools always protected, even when a project replaces the configured list. */
export const BASE_PROTECTED_TOOLS = ["compress"] as const;
export type ContextLimitValue = number | string;
export type PressurePromptPolicy = typeof DEFAULT_PRESSURE_PROMPTS;

/** Only these fields may vary by model role. */
export interface RoleLimits {
  enabled: boolean;
  minContextLimit: ContextLimitValue;
  maxContextLimit: ContextLimitValue;
  iterationNudgeThreshold: number;
  blockMergeDominancePercent: number;
  nudgeForce: "soft" | "strong"; // legacy; no longer controls delivery
}

export interface DcpRolePolicy {
  contextLimits?: Partial<RoleLimits>;
  prompts?: { pressure?: Partial<PressurePromptPolicy> };
}

export interface ContextLimits extends RoleLimits {
  minContextPercent: number;
  maxContextPercent: number;
  modelMinLimits: Record<string, ContextLimitValue>;
  modelMaxLimits: Record<string, ContextLimitValue>;
  nudgeFrequency: number; // accepted but superseded by the step knobs below
  /** Either positive delta may retrigger a soft nudge; null disables that axis. */
  nudgeStepPercent: number | null;
  nudgeStepTokens: number | null;
  /** Minimum safe yield unless there are at least two blocks to merge. */
  minCompressibleTokens: number;
  summaryBuffer: boolean;
}

const contextLimits: ContextLimits = {
  enabled: true,
  minContextLimit: 100_000,
  maxContextLimit: 200_000,
  minContextPercent: 50,
  maxContextPercent: 80,
  modelMinLimits: {},
  modelMaxLimits: {},
  nudgeFrequency: 5,
  nudgeStepPercent: 10,
  nudgeStepTokens: 25_000,
  minCompressibleTokens: 1_000,
  iterationNudgeThreshold: 12,
  blockMergeDominancePercent: 50,
  nudgeForce: "soft",
  summaryBuffer: true,
};

const modelRoles: Record<string, string> = {};
const roles: Record<string, DcpRolePolicy> = {};
const disabledModels: string[] = [];
const protectedTools: string[] = [...BASE_PROTECTED_TOOLS];

export const DEFAULT_PI_DCP_CONFIG = {
  enabled: true,
  inlineReferences: { enabled: false },
  disabledModels,
  modelRoles,
  roles,
  passivePruning: {
    enabled: false,
    deduplicateTools: true,
    supersedeWrites: true,
    purgeErrors: true,
    purgeErrorAfterTurns: 4,
    protectedRecentTurns: 4,
    protectedTools,
  },
  contextLimits,
  prompts: { injectSystemPrompt: true, pressure: { ...DEFAULT_PRESSURE_PROMPTS } },
  recall: { maxInlineChars: 20_000, overflowSnippetRadius: 1_500, tempFileRetentionDays: 7 },
  ui: { showStatusBar: true },
};

export type PiDcpConfig = typeof DEFAULT_PI_DCP_CONFIG;
