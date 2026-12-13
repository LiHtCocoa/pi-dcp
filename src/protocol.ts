/** Context usage snapshot matching Pi's `ctx.getContextUsage()`. */
export interface DcpContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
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
