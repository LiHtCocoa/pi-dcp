import * as crypto from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { formatCompressErrorResponse, formatCompressSuccessResponse } from "./display.ts";
import type { InlineToken } from "./inline-parser.ts";
import type { InlineDiagnostic } from "./inline.ts";
import { stripAssistantMessageEcho } from "./strip.ts";
import { estimateTokensFromChars } from "./tokens.ts";
import { DCP_SCHEMA_VERSION, type DcpBlockRecord, type DcpChildRef } from "./protocol.ts";
import type { TimelineSlot } from "./history.ts";
import type { VisibleContextBlock } from "./projection.ts";
import type { PressurePolicy } from "./config.ts";
import type { DcpSession } from "./session.ts";
import { ranges, type RangeView, type Selection } from "./ranges.ts";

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
  | { kind: "message"; entryId: string; editId?: string }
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
    if (slot.kind === "message" && visible?.editId !== slot.editId) continue;
    if (visible?.kind === slot.kind && visible.id === slotId(slot)) {
      scope.set(slot.alias, visible.text);
      if (visible.proseText !== undefined) {
        scope.set(`${slot.alias}.text`, visible.proseText);
      }
    }
  }
  return scope;
}

function sameRange(a: readonly TimelineSlot[], b: readonly TimelineSlot[]) {
  return (
    a.length === b.length &&
    a.every((slot, i) => {
      const next = b[i];
      if (slot.kind === "block") return next.kind === "block" && slot.blockId === next.blockId;
      return (
        next.kind === "message" && slot.entryId === next.entryId && slot.editId === next.editId
      );
    })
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

function failure(text: string, errors?: string[]) {
  return {
    content: [{ type: "text" as const, text }],
    details: { ok: false, ...(errors ? { errors } : {}) },
    isError: true,
  };
}

interface Summary {
  text: string;
  diagnostics: InlineDiagnostic[];
  visibleChars?: number;
}

/** Parse before trimming: indented code and source whitespace are significant. */
async function resolveSummary(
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

function createRecord(
  range: Selection,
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
    coveredMessageCount: range.span.end - range.span.start,
    estimatedSavedChars: Math.max(0, range.estimatedOriginalChars - title.length - summary.length),
    createdAt: Date.now(),
  };
}

function success(
  view: RangeView,
  record: DcpBlockRecord,
  validation: Selection,
  idSpaceOptions: PressurePolicy,
  { diagnostics: inlineDiagnostics, visibleChars }: Summary,
) {
  const marginalSavedChars =
    visibleChars === undefined
      ? undefined
      : visibleChars - record.title.length - record.summary.length;
  const hydrated = view.state.blocksById.get(record.blockId);
  const successText = hydrated
    ? formatCompressSuccessResponse(view, hydrated, validation.startAlias, validation.endAlias, {
        ...idSpaceOptions,
        autoExpandedEnd: validation.autoExpandedEnd,
      })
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

/** Literal summaries reach append synchronously. Only inline evaluation opens a race. */
export async function compress(
  session: DcpSession,
  ctx: ExtensionContext,
  toolCallId: string,
  params: Static<typeof CompressParams>,
  signal?: AbortSignal,
) {
  const { sessionManager } = ctx;
  const policy = session.policy(ctx);
  function select() {
    const view = ranges(session.history(ctx), toolCallId);
    const result = view.select(params.startId, params.endId, true);
    if (!result.ok) {
      const text = formatCompressErrorResponse(
        view,
        result.errors,
        policy.pressure,
        result.alignedSuggestion,
      );
      return { error: failure(text, result.errors) };
    }
    return { range: result, active: view.slots[view.limit] };
  }
  const initial = select();
  if (initial.error) return initial.error;
  let range = initial.range;
  let summary: Summary = { text: params.summary.trim(), diagnostics: [] };

  const inline = policy.inline && policy.enabled;
  // Keep literal summaries synchronous. Even when disabled we must reject active self embeds.
  if (params.summary.includes("![[") && (inline || params.summary.includes("self"))) {
    const sessionId = sessionManager.getSessionId();
    const epoch = session.epoch;
    const scope = inline ? buildInlineScope(session.readable(ctx), range.slots) : undefined;
    const result = await resolveSummary(params.summary, scope, initial.active, toolCallId, signal);

    // One revalidation barrier after imports and worker waits; no await before append.
    if (epoch !== session.epoch || sessionId !== sessionManager.getSessionId()) {
      return failure("[DCP] Session or branch changed during compression; no block was written.");
    }
    if (typeof result === "string") return failure(result);
    const current = select();
    if (current.error) return current.error;
    if (!sameRange(range.slots, current.range.slots)) {
      return failure("[DCP] Compression range changed during evaluation; no block was written.");
    }
    summary = result;
    if (scope && range.slots.every((slot) => scope.has(slot.alias))) {
      summary.visibleChars = range.slots.reduce(
        (sum, slot) => sum + scope.get(slot.alias)!.length,
        0,
      );
    }
    range = current.range;
  }

  const record = createRecord(
    range,
    params.title.trim().slice(0, 80),
    summary.text,
    params.priority,
  );

  const next = session.commit(ctx, record);
  return success(ranges(next, toolCallId), record, range, policy.pressure, summary);
}
