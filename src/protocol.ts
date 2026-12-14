import { Type, type Static } from "typebox";

export interface DcpContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export const DCP_CUSTOM_TYPE = "pi-dcp:block" as const;
export const DCP_SCHEMA_VERSION = 1 as const;
export const DCP_NUDGE_CUSTOM_TYPE = "pi-dcp:nudge" as const;
export const DCP_USER_ORIGIN_CUSTOM_TYPE = "pi-dcp:user-origin" as const;

const version = Type.Literal(DCP_SCHEMA_VERSION);
const id = Type.String({ pattern: "\\S" });
const nonneg = Type.Number({ minimum: 0 });
const count = Type.Integer({ minimum: 0 });
const optNum = Type.Union([nonneg, Type.Null()]);

export const Origin = Type.Object({ version, entryId: id, origin: Type.Literal("extension") });
export type DcpUserOriginRecord = Static<typeof Origin>;

export const Nudge = Type.Object({
  version,
  eventId: id,
  afterEntryId: id,
  requestKey: id,
  source: Type.Literal("pi-dcp"),
  kind: Type.Literal("context-pressure"),
  trigger: Type.Union([Type.Literal("soft"), Type.Literal("iteration"), Type.Literal("critical")]),
  deliveryStrategy: Type.Union([Type.Literal("user-event"), Type.Literal("tail-append")]),
  text: Type.String({ pattern: "^<dcp-system-reminder>[\\s\\S]*</dcp-system-reminder>$" }),
  createdAt: nonneg,
  observation: Type.Optional(
    Type.Object({
      tokens: nonneg,
      percent: optNum,
      softLimit: optNum,
      maxLimit: optNum,
      topBlockCount: count,
      assistantSteps: count,
    }),
  ),
});
export type DcpNudgeEventV1 = Static<typeof Nudge>;

export const Block = Type.Object({
  version,
  blockId: id,
  title: Type.String(),
  summary: Type.String(),
  priority: Type.Number(),
  depth: count,
  children: Type.Array(
    Type.Object({ kind: Type.Union([Type.Literal("message"), Type.Literal("block")]), id }),
  ),
  coveredMessageCount: count,
  estimatedSavedChars: nonneg,
  createdAt: nonneg,
  obligations: Type.Optional(Type.Record(Type.String(), Type.String())),
});
export type DcpBlockRecord = Static<typeof Block>;
export type DcpChildRef = DcpBlockRecord["children"][number];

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

export const isSessionSearchDetails = (v: unknown): v is IncomingSessionSearchDetails => {
  const c = v as Record<string, unknown> | null | undefined;
  return (
    !!c &&
    typeof c === "object" &&
    c.schema === "pi-session-search/v1" &&
    typeof c.query === "string" &&
    Array.isArray(c.hits)
  );
};
