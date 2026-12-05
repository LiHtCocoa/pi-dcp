import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * The three message roles DCP understands.
 * Other AgentMessage variants (system, bashExecution, custom) never enter the
 * runtime state, which only tracks standard role messages from the branch.
 */
export type StandardAgentMessage = Extract<
  AgentMessage,
  { role: "user" | "assistant" | "toolResult" }
>;

export type MessageContentBlock = Exclude<StandardAgentMessage["content"], string>[number];

export function isStandardAgentMessage(
  message: AgentMessage | null | undefined
): message is StandardAgentMessage {
  if (!message || typeof message !== "object") return false;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult";
}

/** Read-only session view Pi hands to extension hooks and tool executions. */
export type SessionReader = ExtensionContext["sessionManager"];

/** Context usage snapshot matching Pi's `ctx.getContextUsage()`. */
export interface DcpContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

/** Context limit expressed as an absolute positive token count or a percentage string like `"80%"`. */
export type ContextLimitValue = number | string;

/** Controls which tiers of pressure nudges can fire for the active role. */
export type NudgeMode = "full" | "ceiling-only" | "off";

/** Optional per-role action-line overrides inside `<dcp-system-reminder>`. */
export interface PressurePromptOverrides {
  softAction?: string;
  iterationAction?: string;
  ceilingAction?: string;
}

/** Partial configuration overlay applied when a named role is active. */
export interface DcpRoleOverride {
  enabled?: boolean;
  disabledModels?: string[];
  contextLimits?: Partial<PiDcpConfig["contextLimits"]>;
  prompts?: {
    injectSystemPrompt?: boolean;
    pressure?: PressurePromptOverrides;
  };
  /** Shorthand alias for `prompts.pressure`. */
  pressurePrompt?: PressurePromptOverrides;
}

export const DCP_CUSTOM_TYPE = "pi-dcp:block" as const;
export const DCP_SCHEMA_VERSION = 1 as const;

export interface DcpChildRef {
  kind: "message" | "block";
  /**
   * - When kind === "message": Pi's immutable entry.id
   * - When kind === "block": child DcpBlockRecord.blockId
   */
  id: string;
}

export interface DcpBlockRecord {
  version: typeof DCP_SCHEMA_VERSION;
  blockId: string;
  title: string;
  summary: string;
  priority: number;
  depth: number;
  children: DcpChildRef[];
  coveredMessageCount: number;
  estimatedSavedChars: number;
  createdAt: number;
}

export interface HydratedDcpBlock extends DcpBlockRecord {
  /** Monotonic branch-local runtime alias ("b1", "b2", ...) — never persisted */
  alias: string;
  /** Pi custom entry.id where this block was appended */
  entryId: string;
}

export interface BranchMessageNode {
  entryId: string;
  alias: string;
  index: number;
  role: "user" | "assistant" | "toolResult";
  timestamp: number;
  message: StandardAgentMessage;
  textLength: number;
}

export type TimelineSlot =
  | {
      kind: "block";
      alias: string;
      blockId: string;
      startMsgIdx: number;
      endMsgIdx: number;
    }
  | {
      kind: "message";
      alias: string;
      entryId: string;
      msgIdx: number;
    };

export interface DcpRuntimeState {
  leafId: string | null;
  branchEntryCount: number;

  // 1. Ordered standard messages and monotonic alias bidirectional maps
  orderedMessages: BranchMessageNode[];
  msgAliasToId: Map<string, string>;
  msgIdToAlias: Map<string, string>;
  msgIdToIndex: Map<string, number>;

  // 2. Compression blocks and monotonic alias bidirectional maps
  blocksById: Map<string, HydratedDcpBlock>;
  blockAliasToId: Map<string, string>;
  parentBlockOf: Map<string, string>;

  // 3. Top-level timeline slots in chronological order
  timelineSlots: TimelineSlot[];

  // 4. Reverse indices for O(1) recall enrichment
  /** entry.id -> ancestor chain from innermost leaf block to top-level block [leafBlock, ..., topBlock] */
  entryToBlockChain: Map<string, HydratedDcpBlock[]>;
  /** blockId -> recursively covered original message entry.ids in chronological order */
  blockToLeafEntryIds: Map<string, string[]>;
}

export interface PiDcpConfig {
  enabled: boolean;
  disabledModels: string[];
  /** Optional default role profile name (overridden by CLI flag / env / runtime command). */
  role?: string;
  /** Exact provider/modelId to role profile mapping. */
  modelRoles: Record<string, string>;
  /** Role-scoped partial overrides for thresholds and pressure prompt strategy. */
  roles: Record<string, DcpRoleOverride>;
  passivePruning: {
    enabled: boolean;
    deduplicateTools: boolean;
    supersedeWrites: boolean;
    purgeErrors: boolean;
    purgeErrorAfterTurns: number;
    protectedRecentTurns: number;
    protectedTools?: string[];
  };
  contextLimits: {
    enabled: boolean;
    nudgeMode: NudgeMode;
    minContextLimit: ContextLimitValue;
    maxContextLimit: ContextLimitValue;
    minContextPercent: number;
    maxContextPercent: number;
    modelMinLimits: Record<string, ContextLimitValue>;
    modelMaxLimits: Record<string, ContextLimitValue>;
    /**
     * Deprecated: superseded by `nudgeStepPercent` / `nudgeStepTokens` (token-delta driven
     * triggering). Kept only so older configs keep loading; no longer used for cooldown.
     */
    nudgeFrequency?: number;
    /**
     * OR condition 1: fire a soft nudge when context usage grows by this many percentage
     * points of the context window since the last trigger. `null` or `<= 0` disables it.
     */
    nudgeStepPercent: number | null;
    /**
     * OR condition 2: fire a soft nudge when context usage grows by this many tokens since
     * the last trigger. `null` or `<= 0` disables it.
     */
    nudgeStepTokens: number | null;
    /**
     * Net-yield gate: a nudge only fires when the safe prefix holds at least this many
     * compressible tokens (estimated from `textLength`), or when there are >= 2 top-level
     * blocks to merge.
     */
    minCompressibleTokens: number;
    /**
     * Deprecated character-based form of `minCompressibleTokens`. Still accepted so older
     * config files keep working: when `minCompressibleTokens` is absent it is converted with
     * `estimateTokensFromChars()`.
     */
    minCompressibleChars?: number;
    iterationNudgeThreshold: number;
    nudgeForce: "soft" | "strong";
    summaryBuffer: boolean;
  };
  prompts: {
    injectSystemPrompt: boolean;
    pressure: PressurePromptOverrides;
  };
  recall: {
    maxInlineChars: number;
    overflowSnippetRadius: number;
    tempFileRetentionDays: number;
  };
  ui: {
    showStatusBar: boolean;
  };
}

/**
 * Structural duck-typing definitions for consuming pi-session-search tool_result details
 * without any source-level import coupling between pi-dcp and pi-session-search.
 */
export interface IncomingSearchHitMeta {
  sessionId: string;
  sessionFile?: string;
  entryId: string;
  isCurrentSession: boolean;
  branchStatus: "active_branch" | "other_branch" | "other_session";
  role: "user" | "assistant" | "toolResult";
  toolName?: string;
  timestamp: number;
  snippet: string;
  fullTextLength: number;
}

export interface IncomingSessionSearchDetails {
  schema: "pi-session-search/v1";
  query: string;
  isRegex: boolean;
  scope: "current_session" | "other_sessions" | "all_sessions";
  totalMatches: number;
  hits: IncomingSearchHitMeta[];
  scannedFiles?: number;
  indexedFiles?: number;
  candidateFiles?: number;
  totalHistoricalFiles?: number;
  unindexedFiles?: number;
  truncatedByGuardrail?: boolean;
  incomplete?: boolean;
}

export function isSessionSearchDetails(value: unknown): value is IncomingSessionSearchDetails {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.schema === "pi-session-search/v1" &&
    typeof candidate.query === "string" &&
    Array.isArray(candidate.hits)
  );
}
