import * as crypto from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { LocatorMode } from "./config.ts";
import { getStrategy } from "./locators/registry.ts";
import {
  hasForbiddenAnchorMetadata,
  type ExcerptSpec,
  type LocatorParams,
  type LocatorStrategyContext,
} from "./locators/types.ts";
import type { InlineExpr } from "./inline.ts";
import type { TimelineSlot } from "./history.ts";
import type { InlineDiagnostic } from "./inline.ts";
import {
  readable,
  validateCompression,
  type CompressionVerdictKind,
  type ObligationEntry,
} from "./kernel.ts";
import { buildCleanSlotBodies, type CleanSlotBody } from "./locator.ts";
import {
  estimateTokensFromChars,
  formatTokenCount,
  stripAssistantMessageEcho,
} from "./messages.ts";
import type { VisibleContextBlock } from "./projection.ts";
import { DCP_SCHEMA_VERSION, type DcpBlockRecord } from "./protocol.ts";
import { ranges, renderIdSpaceSnapshot, spanLabel } from "./ranges.ts";
import type { DcpSession } from "./session.ts";
import { resolveCompressSurface } from "./surface.ts";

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

export interface AnchoredCompressParams {
  start: string | readonly string[];
  end: string | readonly string[];
  startOccurrence?: "earliest" | "latest" | number;
  endOccurrence?: "earliest" | "latest" | number;
  title: string;
  summary: string;
  priority?: number;
  obligations?: Record<string, string>;
  resolvedObligations?: string[];
  excerpts?: ExcerptSpec[];
}

export type CompressToolParams = Static<typeof CompressParams> | AnchoredCompressParams;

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
    const key = s.alias;
    const raw = blocks.get(key);
    const vis = readable(blk, slotId(s), blk ? undefined : s.editId, raw);
    if (!vis) continue;
    scope.set(key, vis.text);
    if (vis.proseText !== undefined) scope.set(`${key}.text`, vis.proseText);
  }
  return scope;
}

function precedingText(
  slot: TimelineSlot | undefined,
  callId: string,
  locatorMode: LocatorMode = "seq",
): string | undefined {
  if (slot?.kind !== "message" || slot.message.role !== "assistant") return;
  const parts = stripAssistantMessageEcho(slot.message, locatorMode).content;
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
  idMode: LocatorMode = "seq",
  allowSelf = true,
): Promise<{ text: string; diagnostics: InlineDiagnostic[] } | string> {
  const { parseInline, exprReferencesId, materializeSummary, MAX_DIAGNOSTICS } = await import(
    "./inline.ts"
  );
  let self: string | undefined;
  const tokens = md.includes("self") ? parseInline(md, idMode) : undefined;
  if (tokens?.some((t) => exprReferencesId(t.expr, "self"))) {
    if (!scope)
      return "[DCP] `![[self]]` requires `inlineReferences.enabled`. Pass a literal summary instead.";
    if (!allowSelf)
      return "[DCP] `![[self]]` is disabled by `inlineReferences.allowSelf=false`. Pass a literal summary instead.";
    self = precedingText(active, callId, idMode);
    if (self === undefined)
      return "[DCP] Missing visible assistant text immediately before this tool call for `![[self]]`.";
  }
  if (!scope) return { text: md.trim(), diagnostics: [] };
  const pureSelf = md.trim() === "![[self]]";
  try {
    const diagnostics: InlineDiagnostic[] = [];
    if (self !== undefined) {
      const body = self.includes("![[")
        ? await materializeSummary(self, scope, signal, undefined, idMode).then(
            (r) => (diagnostics.push(...r.diagnostics), r.text),
          )
        : self;
      scope = new Map(scope).set("self", body.trim());
    }
    const res = await materializeSummary(md, scope, signal, tokens, idMode);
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

async function buildQuoteScope(
  md: string,
  strategy: ReturnType<typeof getStrategy>,
  ctx: LocatorStrategyContext,
  rangeSlots: readonly TimelineSlot[],
): Promise<{
  readonly scope: ReadonlyMap<string, string>;
  readonly diagnostics: InlineDiagnostic[];
}> {
  const { parseInline } = await import("./inline.ts");
  const tokens = parseInline(md, strategy.id);
  const ids = new Set<string>();
  const collect = (e: InlineExpr | undefined) => {
    if (!e) return;
    if (e.kind === "ref" && e.id.startsWith("quote:")) ids.add(e.id);
    else if (e.kind === "match") collect(e.source);
  };
  for (const t of tokens) collect(t.expr);
  const within = new Set(rangeSlots.map((s) => s.slotIndex));
  const scope = new Map<string, string>();
  const diagnostics: InlineDiagnostic[] = [];
  for (const id of ids) {
    const anchor = id.slice("quote:".length).trim();
    const rr = strategy.resolveRef(anchor, undefined, ctx, within);
    if (!rr.ok) {
      if (rr.code === "ambiguous") diagnostics.push({ code: "ambiguous", id });
      continue;
    }
    const body = ctx.cleanBodies.find((b) => b.slotIndex === rr.slotIndex);
    if (!body) continue;
    scope.set(id, body.text);
    scope.set(`${id}.text`, body.text);
  }
  return { scope, diagnostics };
}

export async function compress(
  session: DcpSession,
  ctx: ExtensionContext,
  toolCallId: string,
  params: CompressToolParams,
  signal?: AbortSignal,
) {
  const policy = session.policy(ctx);
  const surface = resolveCompressSurface(policy.behavior);
  const { strategy, allowSelf } = surface;
  const mode: LocatorMode = surface.behavior.addressing.mode;
  const view = ranges(session.history(ctx), toolCallId);
  const inlineMode = surface.behavior.reference.kind;

  const cleanBodies = buildCleanSlotBodies(view.state, session.readable(ctx), mode);
  const strategyCtx: LocatorStrategyContext = {
    view,
    cleanBodies,
    slots: view.slots,
    limit: view.limit,
    visibleBlocks: session.readable(ctx),
  };
  const renderSnap = (
    opts: {
      includePriority?: boolean;
      heading?: string;
      view?: typeof view;
      bodies?: readonly CleanSlotBody[];
    } = {},
  ) =>
    strategy.renderSpaceSnapshot(opts.view ?? view, opts.bodies ?? cleanBodies, {
      ...policy.pressure,
      includePriority: opts.includePriority ?? false,
      ...(opts.heading ? { heading: opts.heading } : {}),
    });
  const errSnap = () => renderSnap();
  const resolveRangeFailure = (res: {
    errors?: readonly string[];
    recovery?: string;
    message?: string;
  }) => {
    const errors = [...(res.errors ?? (res.message ? [res.message] : []))];
    if (strategy.injectsMarkers) {
      const recovery = res.recovery ? `\n${res.recovery}` : "";
      return fail(
        `[DCP Error] Invalid range: ${errors.join("; ")}.${recovery}\n\n${errSnap()}`,
        errors,
      );
    }
    return fail(
      `[DCP Error] Invalid range:\n${errors.join("\n")}${res.recovery ? `\n${res.recovery}` : ""}\n\n${errSnap()}`,
      errors,
    );
  };

  // SAFETY: params was validated against the active strategy tool schema before compress().
  const resolved = strategy.resolveRange(params as unknown as LocatorParams, strategyCtx);
  if (!resolved.ok) return resolveRangeFailure(resolved);
  let range = view.select(resolved.startAlias, resolved.endAlias, true);
  const bySlotIndex = new Map<number, CleanSlotBody>(cleanBodies.map((b) => [b.slotIndex, b]));
  const onlySilentAssistantsBetween = (fromIdx: number, toIdxExclusive: number): boolean => {
    if (fromIdx >= toIdxExclusive) return false;
    for (let i = fromIdx; i < toIdxExclusive; i++) {
      const body = bySlotIndex.get(i);
      if (!body || body.kind !== "message" || body.role !== "assistant" || body.locatable) {
        return false;
      }
    }
    return true;
  };
  if (!range.ok && !strategy.injectsMarkers && range.alignedSuggestion) {
    const a = range.alignedSuggestion;
    const startIdx =
      resolved.startSlotIndex ??
      cleanBodies.find((b) => b.alias === resolved.startAlias)?.slotIndex;
    const endIdx =
      resolved.endSlotIndex ?? cleanBodies.find((b) => b.alias === resolved.endAlias)?.slotIndex;
    const alignedStartIdx = cleanBodies.find((b) => b.alias === a.startId)?.slotIndex;
    const alignedEndIdx = cleanBodies.find((b) => b.alias === a.endId)?.slotIndex;
    if (
      startIdx !== undefined &&
      endIdx !== undefined &&
      alignedStartIdx !== undefined &&
      alignedEndIdx !== undefined &&
      alignedEndIdx === endIdx &&
      onlySilentAssistantsBetween(alignedStartIdx, startIdx)
    ) {
      const closed = view.select(a.startId, a.endId, false);
      if (closed.ok) range = closed;
    }
  }
  if (!range.ok) {
    const a = range.alignedSuggestion;
    if (strategy.injectsMarkers) {
      let recovery = "";
      if (a && view.select(a.startId, a.endId).ok) {
        recovery = `Suggested range (closes tool pairs): startId="${a.startId}", endId="${a.endId}".`;
      }
      const failures = [...range.errors];
      return fail(
        `[DCP Error] Invalid range: ${failures.join("; ")}.${recovery ? `\n${recovery}` : ""}\n\n${errSnap()}`,
        failures,
      );
    }
    const startIdx =
      resolved.startSlotIndex ??
      cleanBodies.find((b) => b.alias === resolved.startAlias)?.slotIndex;
    const endIdx =
      resolved.endSlotIndex ?? cleanBodies.find((b) => b.alias === resolved.endAlias)?.slotIndex;
    const reason = !view.state.kernel
      ? "Block ownership is not contiguous"
      : startIdx !== undefined && endIdx !== undefined && startIdx > endIdx
        ? "Reversed range: start anchor appears after end anchor"
        : startIdx === endIdx && startIdx !== undefined && view.slots[startIdx]?.kind === "block"
          ? "Selected anchor is already a single summary block"
          : endIdx !== undefined && endIdx >= view.limit
            ? "Selected range overlaps the active turn"
            : "Selected range splits a toolCall/toolResult pair";
    const alignedStartBody = a ? cleanBodies.find((b) => b.alias === a.startId) : undefined;
    const alignedEndBody = a ? cleanBodies.find((b) => b.alias === a.endId) : undefined;
    const safeBodies = cleanBodies.filter((b) => b.locatable && b.slotIndex < view.limit);
    const kind =
      startIdx !== undefined && endIdx !== undefined && startIdx > endIdx
        ? "reversed"
        : startIdx !== undefined && startIdx === endIdx && view.slots[startIdx]?.kind === "block"
          ? "singleBlock"
          : reason.includes("active turn")
            ? "activeTurn"
            : "rangeBoundary";

    let suggestedStartBody: CleanSlotBody | undefined;
    let suggestedEndBody: CleanSlotBody | undefined;
    if (kind === "rangeBoundary" && a && alignedStartBody && alignedEndBody) {
      const candEnd =
        alignedEndBody.locatable && alignedEndBody.slotIndex < view.limit
          ? alignedEndBody
          : safeBodies.find(
              (b) => b.slotIndex >= alignedEndBody.slotIndex && view.select(a.startId, b.alias).ok,
            );
      if (candEnd) {
        let candStart: CleanSlotBody | undefined;
        if (alignedStartBody.locatable && alignedStartBody.slotIndex < view.limit) {
          if (view.select(alignedStartBody.alias, candEnd.alias).ok) candStart = alignedStartBody;
        } else {
          const innerStart = safeBodies.find(
            (b) =>
              b.slotIndex > alignedStartBody.slotIndex &&
              b.slotIndex <= candEnd.slotIndex &&
              onlySilentAssistantsBetween(alignedStartBody.slotIndex, b.slotIndex) &&
              view.select(a.startId, candEnd.alias).ok,
          );
          if (innerStart) {
            candStart = innerStart;
          } else {
            for (let i = safeBodies.length - 1; i >= 0; i--) {
              const cand = safeBodies[i];
              if (cand.slotIndex < alignedStartBody.slotIndex) {
                if (view.select(cand.alias, candEnd.alias).ok) {
                  candStart = cand;
                  break;
                }
              }
            }
          }
        }
        if (candStart) {
          suggestedStartBody = candStart;
          suggestedEndBody = candEnd;
        }
      }
    }

    const startBody =
      suggestedStartBody ??
      (alignedStartBody?.locatable ? alignedStartBody : undefined) ??
      cleanBodies.find((b) => b.alias === resolved.startAlias);
    const endBody =
      suggestedEndBody ??
      (alignedEndBody?.locatable ? alignedEndBody : undefined) ??
      cleanBodies.find((b) => b.alias === resolved.endAlias);
    let recovery = strategy.formatErrorRecovery({
      kind,
      reason,
      startBody,
      endBody,
      safeBodies,
    });
    if (
      suggestedStartBody &&
      suggestedEndBody &&
      !recovery.includes("Suggested range (closes tool pairs)")
    ) {
      const startAnchor = strategy.anchorForBody(suggestedStartBody, strategyCtx);
      const endAnchor = strategy.anchorForBody(suggestedEndBody, strategyCtx);
      if (
        typeof startAnchor === "string" &&
        typeof endAnchor === "string" &&
        startAnchor &&
        endAnchor &&
        !hasForbiddenAnchorMetadata(startAnchor) &&
        !hasForbiddenAnchorMetadata(endAnchor)
      ) {
        const [startKey, endKey] = strategy.rangeParamNames;
        const suggestionLine = `Suggested range (closes tool pairs): ${startKey}=${JSON.stringify(startAnchor)}, ${endKey}=${JSON.stringify(endAnchor)}.`;
        recovery = recovery ? `${suggestionLine}\n${recovery}` : suggestionLine;
      }
    }
    return fail(
      `[DCP Error] Invalid range: ${reason}.${recovery ? `\n${recovery}` : ""}\n\n${errSnap()}`,
      [reason],
    );
  }

  let summaryText = params.summary.trim();
  let diagnostics: InlineDiagnostic[] = [];
  let visibleChars: number | undefined;
  const hasInlineSyntax = params.summary.includes("![[");
  const inlineActive = policy.enabled && inlineMode === "inline";
  if (hasInlineSyntax && inlineMode !== "inline") {
    if (params.summary.includes("self")) {
      const { parseInline, exprReferencesId } = await import("./inline.ts");
      const tokens = parseInline(params.summary, mode);
      if (tokens.some((t) => exprReferencesId(t.expr, "self"))) {
        return fail(
          inlineMode === "off"
            ? "[DCP] `![[self]]` requires `inlineReferences.enabled`. Pass a literal summary instead."
            : "[DCP] `![[self]]` is not expanded in structured excerpt mode; use inline references mode or pass a literal summary.",
        );
      }
    }
  } else if (hasInlineSyntax && inlineMode === "inline") {
    const current = session.request(ctx);
    let quoteDiagnostics: InlineDiagnostic[] = [];
    let scope: ReadonlyMap<string, string> | undefined;
    if (inlineActive) {
      if (strategy.injectsMarkers) {
        const base = buildInlineScope(session.readable(ctx), range.slots);
        const expanded = new Map(base);
        for (const [key, value] of base) {
          if (key.endsWith(".text")) continue;
          expanded.set(`quote:${key}`, value);
          const prose = base.get(`${key}.text`);
          if (prose !== undefined) expanded.set(`quote:${key}.text`, prose);
        }
        scope = expanded;
      } else {
        const built = await buildQuoteScope(params.summary, strategy, strategyCtx, range.slots);
        scope = built.scope;
        quoteDiagnostics = built.diagnostics;
      }
    }
    const res = await resolveSummary(
      params.summary,
      scope,
      view.slots[view.limit],
      toolCallId,
      signal,
      mode,
      allowSelf,
    );
    if (!current())
      return fail("[DCP] Session or branch changed during compression; no block was written.");
    if (typeof res === "string") return fail(res);
    if (!view.state.kernel?.current(session.history(ctx).kernel))
      return fail("[DCP] Compression range changed during evaluation; no block was written.");
    const merged = [...quoteDiagnostics, ...res.diagnostics];
    const seen = new Set<string>();
    diagnostics = merged.filter((d) => {
      const key = `${d.code}:${d.id ?? ""}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    summaryText = res.text;
    if (strategy.injectsMarkers && scope) {
      if (range.slots.every((s) => scope.has(s.alias)))
        visibleChars = range.slots.reduce((n, s) => n + scope.get(s.alias)!.length, 0);
    }
  }
  if (signal?.aborted) return fail("[DCP] Compression cancelled; no block was written.");

  const excerpts = (params as { excerpts?: ExcerptSpec[] }).excerpts;
  if (inlineMode === "structured" && excerpts?.length) {
    const missing: string[] = [];
    for (const spec of excerpts) {
      const excerptRes = strategy.extractExcerptAsync
        ? await strategy.extractExcerptAsync(spec, range.slots, strategyCtx, signal)
        : strategy.extractExcerpt(spec, range.slots, strategyCtx);
      if (!excerptRes.ok) {
        return fail(`[DCP Error] Invalid excerpt: ${excerptRes.error}.`, [excerptRes.code]);
      }
      for (const line of excerptRes.lines) {
        if (
          summaryText.trim().length > 0 &&
          !summaryText.includes(line) &&
          !missing.includes(line)
        ) {
          missing.push(line);
        }
      }
    }
    if (summaryText.trim().length > 0 && missing.length) {
      summaryText = `${summaryText}\n\nVerbatim excerpts:\n${missing.map((l) => `- ${l}`).join("\n")}`;
    }
  } else if (inlineMode === "inline" && excerpts?.length) {
    return fail(
      "[DCP Error] Inline mode expands ![[quote:<anchor>]] or ![[match(quote:<anchor>, /regex/flags)]] embeds in summary; structured excerpts are not accepted when inlineMode=inline.",
      ["inline-excerpts-not-supported"],
    );
  }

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
    children: range.slots.map((s) => ({
      kind: s.kind,
      id: s.kind === "message" ? s.entryId : s.blockId,
    })),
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

  let baseText: string;
  if (strategy.injectsMarkers) {
    const auto = range.autoExpandedEnd
      ? `\nNote: Auto-expanded endId ${range.autoExpandedEnd.requestedEndAlias} -> ${range.autoExpandedEnd.actualEndAlias} to include matching toolResult(s) (${range.autoExpandedEnd.includedAliases.join(", ")}) and keep toolCall/toolResult pairs atomic.`
      : "";
    baseText = hydrated
      ? `[DCP] Compressed (${spanLabel(range.startAlias, range.endAlias)}) -> new block #${hydrated.alias} (${JSON.stringify(hydrated.title)}, depth: ${hydrated.depth}, ${hydrated.coveredMessageCount} msgs, saved ~${formatTokenCount(savedTok)} tokens).${auto}\n\n${renderIdSpaceSnapshot(nextView, { ...policy.pressure, includePriority: true })}`
      : `[DCP] Compressed (${range.startAlias}..${range.endAlias}) -> ${record.blockId}.`;
  } else {
    const nextCleanBodies = buildCleanSlotBodies(nextView.state, undefined, mode);
    const auto = range.autoExpandedEnd
      ? `\nNote: Auto-expanded the end boundary to include ${range.autoExpandedEnd.includedAliases.length} matching toolResult(s) and keep toolCall/toolResult pairs atomic.`
      : "";
    const nextSnap = strategy.renderSpaceSnapshot(nextView, nextCleanBodies, {
      ...policy.pressure,
      includePriority: true,
    });
    baseText = hydrated
      ? `[DCP] Compressed range -> new summary block (${JSON.stringify(hydrated.title)}, depth: ${hydrated.depth}, ${hydrated.coveredMessageCount} msgs, saved ~${formatTokenCount(savedTok)} tokens).${auto}\n\n${nextSnap}`
      : `[DCP] Compressed range -> ${record.blockId}.`;
  }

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
