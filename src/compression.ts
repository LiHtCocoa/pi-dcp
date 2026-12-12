import * as crypto from "node:crypto";
import { Type } from "typebox";
import { formatCompressErrorResponse, formatCompressSuccessResponse } from "./id-space.ts";
import type { InlineToken } from "./inline-parser.ts";
import type { InlineDiagnostic } from "./inline.ts";
import { stripAssistantMessageEcho } from "./strip.ts";
import { estimateTokensFromChars } from "./tokens.ts";
import {
  DCP_SCHEMA_VERSION,
  type DcpBlockRecord,
  type DcpChildRef,
  type DcpRuntimeState,
  type VisibleContextBlock,
  type TimelineSlot,
  type PiDcpConfig,
} from "./types.ts";
import {
  findActiveTurnStartSlotIdx,
  validateCompressRange,
  type ValidationSuccess,
} from "./validator.ts";

export const CompressParams = Type.Object({
  startId: Type.String({
    description:
      "Start boundary of the range to compress: an active message marker (e.g. 'm5' or '@m5@') or an existing top-level block anchor (e.g. 'b1').",
  }),
  endId: Type.String({
    description:
      "End boundary (inclusive) of the range to compress: an active message marker (e.g. 'm18') or a top-level block anchor (e.g. 'b2'). Must be at or after startId in timeline order.",
  }),
  title: Type.String({
    description:
      "Concise semantic title describing the completed sub-task or topic (max 80 chars).",
  }),
  summary: Type.String({
    description:
      'Self-contained On-policy summary preserving key decisions, exact file paths, symbol names, verified facts, and unresolved constraints. When inline references are enabled, you may pass "![[self]]" to reuse your visible assistant text written immediately before this call (avoids backtick/quote escaping in codemode).',
  }),
  priority: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: 5,
      default: 3,
      description:
        "Retention importance: 1 = critical architectural decision, 5 = low-value exploratory chatter.",
    }),
  ),
});

type SlotIdentity = { alias: string } & (
  | { kind: "message"; entryId: string }
  | { kind: "block"; blockId: string }
);
function slotId(slot: SlotIdentity) {
  return slot.kind === "message" ? slot.entryId : slot.blockId;
}

/** Only the intersection of the originating request and the validated range is readable. */
export function buildInlineScope(
  blocks: ReadonlyMap<string, VisibleContextBlock> | undefined,
  slots: readonly SlotIdentity[],
): ReadonlyMap<string, string> {
  const scope = new Map<string, string>();
  if (!blocks) return scope;
  for (const slot of slots) {
    const visible = blocks.get(slot.alias);
    if (visible?.kind === slot.kind && visible.id === slotId(slot)) {
      scope.set(slot.alias, visible.text);
      if (visible.proseText !== undefined) {
        scope.set(`${slot.alias}.text`, visible.proseText);
      }
    }
  }
  return scope;
}

export function sameRange(a: readonly TimelineSlot[], b: readonly TimelineSlot[]) {
  return (
    a.length === b.length &&
    a.every((slot, i) => slot.kind === b[i].kind && slotId(slot) === slotId(b[i]))
  );
}

// Only the adjacent prose of the unique host call is eligible; never scan past other blocks.
function precedingText(slot: TimelineSlot | undefined, toolCallId: string) {
  if (slot?.kind !== "message" || slot.message.role !== "assistant") return;
  const parts = stripAssistantMessageEcho(slot.message).content;
  if (!Array.isArray(parts)) return;
  const matches = parts.flatMap((part, i) =>
    part?.type === "toolCall" && part.id === toolCallId ? [i] : [],
  );
  if (matches.length !== 1) return;
  const prev = parts[matches[0] - 1];
  if (prev?.type === "text" && prev.text.trim()) return prev.text;
}

export function failure(text: string, errors?: string[]) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ok: false, ...(errors ? { errors } : {}) },
    isError: true,
  };
}

type Limits = PiDcpConfig["contextLimits"];
export function selectRange(
  state: DcpRuntimeState,
  toolCallId: string,
  startId: string,
  endId: string,
  limits: Limits,
) {
  const activeTurnStartSlotIdx = findActiveTurnStartSlotIdx(state, toolCallId);
  const options = { currentToolCallId: toolCallId, activeTurnStartSlotIdx };
  const result = validateCompressRange(state, startId, endId, {
    ...options,
    autoCloseToolPairs: true,
  });
  if (!result.ok) {
    const text = formatCompressErrorResponse(
      state,
      result.errors,
      { ...options, ...limits },
      result.alignedSuggestion,
    );
    return { error: failure(text, result.errors) };
  }
  return { range: result, active: state.timelineSlots[activeTurnStartSlotIdx] };
}

export interface Summary {
  text: string;
  diagnostics: InlineDiagnostic[];
  visibleChars?: number;
}

/** Parse before trimming: indented code and source whitespace are significant. */
export async function resolveSummary(
  markdown: string,
  scope: ReadonlyMap<string, string> | undefined,
  active: TimelineSlot | undefined,
  toolCallId: string,
  signal?: AbortSignal,
): Promise<Summary | string> {
  let self: string | undefined;
  let tokens: InlineToken[] | undefined;
  if (markdown.includes("self")) {
    const { parseInline, exprReferencesId } = await import("./inline-parser.ts");
    tokens = parseInline(markdown);
    if (tokens.some((token) => exprReferencesId(token.expr, "self"))) {
      if (!scope)
        return "[DCP] `![[self]]` requires `inlineReferences.enabled`. Pass a literal summary instead.";
      self = precedingText(active, toolCallId);
      if (self === undefined)
        return "[DCP] Missing visible assistant text immediately before this tool call for `![[self]]`. Write the full summary right before calling compress, or pass a literal summary.";
    }
  }
  if (!scope) return { text: markdown.trim(), diagnostics: [] };
  const pureSelf = markdown.trim() === "![[self]]";
  try {
    const { materializeSummary, MAX_DIAGNOSTICS } = await import("./inline.ts");
    // Expand assistant prose once without self in scope. Never reparse inserted text.
    const diagnostics: InlineDiagnostic[] = [];
    if (self !== undefined) {
      let body = self;
      if (self.includes("![[")) {
        const result = await materializeSummary(self, scope, signal);
        body = result.text;
        diagnostics.push(...result.diagnostics);
      }
      scope = new Map(scope).set("self", body.trim());
    }
    const result = await materializeSummary(markdown, scope, signal, tokens);
    return {
      text: pureSelf ? result.text.trim() : result.text,
      diagnostics: [...diagnostics, ...result.diagnostics].slice(0, MAX_DIAGNOSTICS),
    };
  } catch {
    // A failed optional enhancement must not reject an otherwise valid compression.
    return {
      text: pureSelf && self !== undefined ? self.trim() : markdown,
      diagnostics: [{ code: "evaluation_failed" }],
    };
  }
}

export function createRecord(
  range: ValidationSuccess,
  title: string,
  summary: string,
  priority = 3,
): DcpBlockRecord {
  const children: DcpChildRef[] = range.slots.map((slot) => ({
    kind: slot.kind,
    id: slotId(slot),
  }));
  return {
    version: DCP_SCHEMA_VERSION,
    blockId: `blk_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    title,
    summary,
    priority: Math.min(5, Math.max(1, Math.round(priority))),
    depth: Math.max(0, range.maxChildDepth + 1),
    children,
    coveredMessageCount: range.coveredEntryIds.length,
    estimatedSavedChars: Math.max(0, range.estimatedOriginalChars - title.length - summary.length),
    createdAt: Date.now(),
  };
}

export function success(
  nextState: DcpRuntimeState,
  record: DcpBlockRecord,
  validation: ValidationSuccess,
  toolCallId: string,
  idSpaceOptions: Limits,
  { diagnostics: inlineDiagnostics, visibleChars }: Summary,
) {
  const marginalSavedChars =
    visibleChars === undefined
      ? undefined
      : visibleChars - record.title.length - record.summary.length;
  const hydrated = nextState.blocksById.get(record.blockId);
  const nextActiveTurnStartSlotIdx = findActiveTurnStartSlotIdx(nextState, toolCallId);

  const successText = hydrated
    ? formatCompressSuccessResponse(
        nextState,
        hydrated,
        validation.startAlias,
        validation.endAlias,
        {
          currentToolCallId: toolCallId,
          activeTurnStartSlotIdx: nextActiveTurnStartSlotIdx,
          ...idSpaceOptions,
          autoExpandedEnd: validation.autoExpandedEnd,
        },
      )
    : `[DCP] Compressed (${validation.startAlias}..${validation.endAlias}) -> ${record.blockId}.`;

  const notes = inlineDiagnostics
    .slice(0, 8)
    .map(({ code, id }) => (id ? `${code} (${id})` : code));
  const more = inlineDiagnostics.length > 8 ? ` (+${inlineDiagnostics.length - 8} more)` : "";
  const change =
    marginalSavedChars === undefined
      ? ""
      : `\nEstimated visible-body change: ${-marginalSavedChars} chars (negative means smaller).`;
  const inlineNotes = notes.length ? `\nInline notes: ${notes.join(", ")}${more}` : "";
  return {
    content: [{ type: "text" as const, text: `${successText}${inlineNotes}${change}` }],
    details: {
      ok: true,
      blockId: record.blockId,
      alias: hydrated?.alias,
      depth: record.depth,
      coveredMessageCount: record.coveredMessageCount,
      estimatedSavedChars: record.estimatedSavedChars,
      estimatedSavedTokens: estimateTokensFromChars(record.estimatedSavedChars),
      ...(validation.autoExpandedEnd ? { autoExpandedEnd: validation.autoExpandedEnd } : {}),
      ...(inlineDiagnostics.length ? { inlineDiagnostics } : {}),
      ...(marginalSavedChars === undefined ? {} : { marginalSavedChars }),
    },
  };
}
