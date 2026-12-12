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
  message: AgentMessage | null | undefined,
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

/** Complete action text for the existing three pressure triggers. */
export interface PressurePromptPolicy {
  softAction: string;
  iterationAction: string;
  ceilingAction: string;
}

/** A named, static model policy; omitted fields inherit the global policy. */
export interface DcpRolePolicy {
  contextLimits?: {
    minContextLimit?: ContextLimitValue;
    maxContextLimit?: ContextLimitValue;
    enabled?: boolean;
    nudgeForce?: "soft" | "strong";
    iterationNudgeThreshold?: number;
    blockMergeDominancePercent?: number;
  };
  prompts?: {
    pressure?: Partial<PressurePromptPolicy>;
  };
}

export const DCP_CUSTOM_TYPE = "pi-dcp:block" as const;
export const DCP_SCHEMA_VERSION = 1 as const;
export const DCP_NUDGE_CUSTOM_TYPE = "pi-dcp:nudge" as const;
export const DCP_USER_ORIGIN_CUSTOM_TYPE = "pi-dcp:user-origin" as const;

export interface DcpUserOriginRecord {
  version: 1;
  entryId: string;
  origin: "extension";
}

export interface DcpNudgeEventV1 {
  version: 1;
  eventId: string;
  source: "pi-dcp";
  kind: "context-pressure";
  trigger: "soft" | "iteration" | "critical";
  afterEntryId: string;
  requestKey: string;
  text: string;
  createdAt: number;
  deliveryStrategy: "user-event" | "tail-append";
  observation?: {
    tokens: number;
    percent: number | null;
    softLimit: number | null;
    maxLimit: number | null;
    topBlockCount: number;
    assistantSteps: number;
  };
}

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

  nudgeEvents: DcpNudgeEventV1[];
  nudgesByAfterEntryId: Map<string, DcpNudgeEventV1[]>;
  /** `role === "user"` entry IDs originated by extensions (e.g. `pi.sendUserMessage`), not human input. */
  nonHumanUserEntryIds: Set<string>;
  /** Latest compression has not yet been reflected in a retained assistant usage sample. */
  awaitingPostCompressionUsage: boolean;
  /** Latest raw standard entry was omitted by a context edit (e.g. auto-retry). */
  hasOmittedTail: boolean;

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

export interface VisibleContextBlock {
  /** Branch-local alias is the map key; this immutable identity guards alias reuse. */
  kind: "message" | "block";
  id: string;
  text: string;
  /** Visible `text` content blocks only (excludes `[toolCall:...]` JSON). */
  proseText?: string;
}

export interface PiDcpConfig {
  enabled: boolean;
  inlineReferences: { enabled: boolean };
  disabledModels: string[];
  /** Exact provider/modelId -> role name. No default role or runtime selection. */
  modelRoles: Record<string, string>;
  roles: Record<string, DcpRolePolicy>;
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
    /**
     * Percentage (>0 to 100) of safe compressible volume occupied by top-level `bK` blocks
     * at or above which DCP recommends merging blocks (requires >= 2 top-level blocks).
     */
    blockMergeDominancePercent: number;
    /** Legacy config value; delivery no longer depends on it. */
    nudgeForce: "soft" | "strong";
    summaryBuffer: boolean;
  };
  prompts: {
    injectSystemPrompt: boolean;
    pressure: PressurePromptPolicy;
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
