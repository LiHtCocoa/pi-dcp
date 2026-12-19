import * as crypto from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { TimelineSlot } from "./history.ts";
import type { InlineDiagnostic } from "./inline.ts";
import {
  readable,
  validateCompression,
  type CompressionVerdictKind,
  type ObligationEntry,
} from "./kernel.ts";
import {
  estimateTokensFromChars,
  formatTokenCount,
  stripAssistantMessageEcho,
} from "./messages.ts";
import type { VisibleContextBlock } from "./projection.ts";
import { DCP_SCHEMA_VERSION, type DcpBlockRecord } from "./protocol.ts";
import { ranges, renderIdSpaceSnapshot, spanLabel } from "./ranges.ts";
import type { DcpSession } from "./session.ts";

export const CompressParams = Type.Object({
  startId: Type.String({
    description: "Start boundary: active message ('m5') or top-level block ('b1').",
  }),
  endId: Type.String({ description: "Inclusive end boundary ('m18' / 'b2') at or after startId." }),
  title: Type.String({ description: "Concise semantic title for this topic (max 80 chars)." }),
  summary: Type.String({
    description:
      'Self-contained summary keeping decisions, paths, symbols, facts, and constraints. With inline references enabled, pass "![[self]]" to reuse immediately preceding assistant text.',
  }),
  priority: Type.Optional(
    Type.Number({ minimum: 1, maximum: 5, default: 3, description: "Importance 1..5." }),
  ),
  obligations: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "Hard key/value obligations carried by this block (must appear verbatim in summary and be carried forward on nested re-folds unless resolved).",
    }),
  ),
  resolvedObligations: Type.Optional(
    Type.Array(Type.String(), {
      description: "Obligation keys from covered child blocks explicitly discharged by this fold.",
    }),
  ),
});

type ScopeSlot =
  | { kind: "message"; alias: string; entryId: string; editId?: string }
  | { kind: "block"; alias: string; blockId: string };

const slotId = (s: ScopeSlot) => (s.kind === "message" ? s.entryId : s.blockId);

export function buildInlineScope(
  blocks: ReadonlyMap<string, VisibleContextBlock> | undefined,
  slots: readonly ScopeSlot[],
): ReadonlyMap<string, string> {
  const scope = new Map<string, string>();
  if (!blocks) return scope;
  for (const s of slots) {
    const blk = s.kind === "block";
    const vis = readable(blk, slotId(s), blk ? undefined : s.editId, blocks.get(s.alias));
    if (!vis) continue;
    scope.set(s.alias, vis.text);
    if (vis.proseText !== undefined) scope.set(`${s.alias}.text`, vis.proseText);
  }
  return scope;
}

function precedingText(slot: TimelineSlot | undefined, callId: string): string | undefined {
  if (slot?.kind !== "message" || slot.message.role !== "assistant") return;
  const parts = stripAssistantMessageEcho(slot.message).content;
  if (!Array.isArray(parts)) return;
  const idxs = parts.flatMap((p, i) => (p?.type === "toolCall" && p.id === callId ? [i] : []));
  const prev = idxs.length === 1 ? parts[idxs[0] - 1] : undefined;
  return prev?.type === "text" && prev.text.trim() ? prev.text : undefined;
}

const QUALITY_MESSAGES: Record<Exclude<CompressionVerdictKind, "accepted">, string> = {
  "empty-title": "Title must not be empty or whitespace-only.",
  "empty-summary": "Summary must not be empty or whitespace-only.",
  "invalid-obligation": "Obligation keys and values must be non-empty.",
  "duplicate-obligation": "Conflicting or duplicate hard obligations must be resolved explicitly.",
  "missing-obligation": "Summary omitted one or more required or carried-over hard obligations.",
  "mutated-obligation": "Summary mutated the value of a required or carried-over hard obligation.",
  "summary-omits-obligation":
    "Summary text must verbatim retain every declared hard obligation value.",
};

function collectRequiredObligations(
  slots: readonly TimelineSlot[],
  resolved: readonly string[] | undefined,
  extra: Readonly<Record<string, string>> | undefined,
): ObligationEntry[] {
  const discharged = new Set((resolved ?? []).map((k) => k.trim()));
  const out: ObligationEntry[] = [];
  const add = (key: string, value: string) => {
    if (out.some((e) => e.key === key && e.value === value)) return;
    out.push({ key, value });
  };
  for (const s of slots) {
    if (s.kind !== "block" || !s.obligations) continue;
    for (const [k, v] of Object.entries(s.obligations)) {
      if (!discharged.has(k.trim())) add(k, v);
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (!discharged.has(k.trim())) add(k, v);
    }
  }
  return out;
}

const fail = (text: string, errors?: string[]) => ({
  content: [{ type: "text" as const, text }],
  details: { ok: false as const, ...(errors ? { errors } : {}) },
  isError: true,
});

async function resolveSummary(
  md: string,
  scope: ReadonlyMap<string, string> | undefined,
  active: TimelineSlot | undefined,
  callId: string,
  signal?: AbortSignal,
): Promise<{ text: string; diagnostics: InlineDiagnostic[] } | string> {
  const { parseInline, exprReferencesId, materializeSummary, MAX_DIAGNOSTICS } = await import(
    "./inline.ts"
  );
  let self: string | undefined;
  const tokens = md.includes("self") ? parseInline(md) : undefined;
  if (tokens?.some((t) => exprReferencesId(t.expr, "self"))) {
    if (!scope)
      return "[DCP] `![[self]]` requires `inlineReferences.enabled`. Pass a literal summary instead.";
    self = precedingText(active, callId);
    if (self === undefined)
      return "[DCP] Missing visible assistant text immediately before this tool call for `![[self]]`.";
  }
  if (!scope) return { text: md.trim(), diagnostics: [] };
  const pureSelf = md.trim() === "![[self]]";
  try {
    const diagnostics: InlineDiagnostic[] = [];
    if (self !== undefined) {
      const body = self.includes("![[")
        ? await materializeSummary(self, scope, signal).then(
            (r) => (diagnostics.push(...r.diagnostics), r.text),
          )
        : self;
      scope = new Map(scope).set("self", body.trim());
    }
    const res = await materializeSummary(md, scope, signal, tokens);
    return {
      text: pureSelf ? res.text.trim() : res.text,
      diagnostics: [...diagnostics, ...res.diagnostics].slice(0, MAX_DIAGNOSTICS),
    };
  } catch {
    return {
      text: pureSelf && self !== undefined ? self.trim() : md,
      diagnostics: [{ code: "evaluation_failed" }],
    };
  }
}

export async function compress(
  session: DcpSession,
  ctx: ExtensionContext,
  toolCallId: string,
  params: Static<typeof CompressParams>,
  signal?: AbortSignal,
) {
  const policy = session.policy(ctx);
  const view = ranges(session.history(ctx), toolCallId);
  const range = view.select(params.startId, params.endId, true);
  if (!range.ok) {
    const a = range.alignedSuggestion;
    const hint =
      a && view.select(a.startId, a.endId).ok
        ? `\nSuggested range (closes tool pairs): startId="${a.startId}", endId="${a.endId}".`
        : "";
    const snap = renderIdSpaceSnapshot(view, { ...policy.pressure, includePriority: false });
    return fail(
      `[DCP Error] Invalid range: ${range.errors.join("; ")}.${hint}\n\n${snap}`,
      range.errors,
    );
  }

  let summaryText = params.summary.trim();
  let diagnostics: InlineDiagnostic[] = [];
  let visibleChars: number | undefined;
  const inline = policy.inline && policy.enabled;
  if (params.summary.includes("![[") && (inline || params.summary.includes("self"))) {
    const current = session.request(ctx);
    const scope = inline ? buildInlineScope(session.readable(ctx), range.slots) : undefined;
    const res = await resolveSummary(
      params.summary,
      scope,
      view.slots[view.limit],
      toolCallId,
      signal,
    );
    if (!current())
      return fail("[DCP] Session or branch changed during compression; no block was written.");
    if (typeof res === "string") return fail(res);
    if (!view.state.kernel?.current(session.history(ctx).kernel))
      return fail("[DCP] Compression range changed during evaluation; no block was written.");
    [summaryText, diagnostics] = [res.text, res.diagnostics];
    if (scope && range.slots.every((s) => scope.has(s.alias)))
      visibleChars = range.slots.reduce((n, s) => n + scope.get(s.alias)!.length, 0);
  }
  if (signal?.aborted) return fail("[DCP] Compression cancelled; no block was written.");

  const title = params.title.trim().slice(0, 80);
  const requiredObligations = collectRequiredObligations(
    range.slots,
    params.resolvedObligations,
    session.requiredObligations?.(ctx),
  );
  const declaredObligations: ObligationEntry[] = params.obligations
    ? Object.entries(params.obligations).map(([key, value]) => ({ key, value }))
    : [];
  const verdict = validateCompression({
    title,
    summary: summaryText,
    required: requiredObligations,
    declared: declaredObligations,
  });
  if (verdict !== "accepted") {
    return fail(
      `[DCP Error] Compression rejected (good-compression violation: ${verdict}): ${QUALITY_MESSAGES[verdict]}`,
      [verdict],
    );
  }
  const persistedObligations = declaredObligations.length
    ? Object.fromEntries(declaredObligations.map((o) => [o.key, o.value]))
    : undefined;
  const record: DcpBlockRecord = {
    version: DCP_SCHEMA_VERSION,
    blockId: `blk_${crypto.randomUUID().replace(/-/g, "")}`,
    title,
    summary: summaryText,
    priority: Math.min(5, Math.max(1, Math.round(params.priority ?? 3))),
    depth: Math.max(0, range.maxChildDepth + 1),
    children: range.slots.map((s) => ({ kind: s.kind, id: slotId(s) })),
    coveredMessageCount: range.span.end - range.span.start,
    estimatedSavedChars: Math.max(
      0,
      range.estimatedOriginalChars - title.length - summaryText.length,
    ),
    createdAt: Date.now(),
    ...(persistedObligations ? { obligations: persistedObligations } : {}),
  };
  if (view.state.blocksById.has(record.blockId))
    return fail("[DCP] Duplicate block ID; no block was written.");

  const nextView = ranges(session.commit(ctx, record), toolCallId);
  const hydrated = nextView.state.blocksById.get(record.blockId);
  const marginalSavedChars =
    visibleChars === undefined ? undefined : visibleChars - title.length - summaryText.length;
  const savedTok = estimateTokensFromChars(record.estimatedSavedChars);
  const auto = range.autoExpandedEnd
    ? `\nNote: Auto-expanded endId ${range.autoExpandedEnd.requestedEndAlias} -> ${range.autoExpandedEnd.actualEndAlias} to include matching toolResult(s) (${range.autoExpandedEnd.includedAliases.join(", ")}) and keep toolCall/toolResult pairs atomic.`
    : "";
  const baseText = hydrated
    ? `[DCP] Compressed (${spanLabel(range.startAlias, range.endAlias)}) -> new block #${hydrated.alias} (${JSON.stringify(hydrated.title)}, depth: ${hydrated.depth}, ${hydrated.coveredMessageCount} msgs, saved ~${formatTokenCount(savedTok)} tokens).${auto}\n\n${renderIdSpaceSnapshot(nextView, { ...policy.pressure, includePriority: true })}`
    : `[DCP] Compressed (${range.startAlias}..${range.endAlias}) -> ${record.blockId}.`;
  const notes = diagnostics.slice(0, 8).map((d) => (d.id ? `${d.code} (${d.id})` : d.code));
  const extra =
    (notes.length
      ? `\nInline notes: ${notes.join(", ")}${diagnostics.length > 8 ? ` (+${diagnostics.length - 8} more)` : ""}`
      : "") +
    (marginalSavedChars === undefined
      ? ""
      : `\nEstimated visible-body change: ${-marginalSavedChars} chars (negative means smaller).`);

  return {
    content: [{ type: "text" as const, text: `${baseText}${extra}` }],
    details: {
      ok: true as const,
      blockId: record.blockId,
      alias: hydrated?.alias,
      depth: record.depth,
      coveredMessageCount: record.coveredMessageCount,
      estimatedSavedChars: record.estimatedSavedChars,
      estimatedSavedTokens: estimateTokensFromChars(record.estimatedSavedChars),
      ...(range.autoExpandedEnd ? { autoExpandedEnd: range.autoExpandedEnd } : {}),
      ...(diagnostics.length ? { inlineDiagnostics: diagnostics } : {}),
      ...(marginalSavedChars === undefined ? {} : { marginalSavedChars }),
    },
  };
}
