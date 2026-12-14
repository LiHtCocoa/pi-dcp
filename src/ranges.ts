import { topLevel, type DcpRuntimeState, type Span, type TimelineSlot } from "./history.ts";
import { estimateTokensFromChars, formatTokenCount, toolCalls } from "./messages.ts";

export interface IdSpaceRenderOptions {
  includePriority?: boolean;
  heading?: string;
  blockMergeDominancePercent?: number;
}

const sumChars = (slots: TimelineSlot[]) => slots.reduce((s, x) => s + x.textLength, 0);
export const spanLabel = (a: string, b: string) => (a === b ? a : `${a}..${b}`);
const tok = (chars: number) => formatTokenCount(estimateTokensFromChars(chars));
const fail = (errors: string[], aligned?: { startId: string; endId: string }) => ({
  ok: false as const,
  errors,
  alignedSuggestion: aligned,
});

function normalizeAlias(raw: string): string {
  const s = String(raw ?? "")
    .trim()
    .replace(/^[@#]+|[@#]+$/g, "")
    .replace(/:\d+$/, "")
    .trim()
    .toLowerCase();
  const m = /^([mb])(\d+)$/.exec(s);
  return m && Number(m[2]) > 0 ? `${m[1]}${Number(m[2])}` : s;
}

function activeTurnLimit(state: DcpRuntimeState, callId?: string): number {
  if (callId === undefined) return state.pendingCompress?.slotIndex ?? state.timelineSlots.length;
  for (let i = state.orderedMessages.length - 1; i >= 0; i--) {
    const { message, slotIndex } = state.orderedMessages[i];
    if (message.role === "toolResult" && message.toolCallId !== callId) continue;
    return toolCalls(message).filter((c) => c.id === callId).length === 1 ? slotIndex : 0;
  }
  return 0;
}

function resolveSlot(state: DcpRuntimeState, rawId: string): number | string {
  const alias = normalizeAlias(rawId);
  const node = state.byAlias.get(alias);
  if (!node) return `"${rawId}" is not a valid active ID`;
  if (node.parent) return `"${alias}" is already covered by #${topLevel(node).alias}`;
  return node.slotIndex >= 0 ? node.slotIndex : `"${alias}" is not in the active timeline`;
}

function lastClosedEnd(state: DcpRuntimeState, start: number, limit: number): number {
  const needs = new Map<number, number>();
  for (const [c, r] of state.edges) {
    const [a, b] = [Math.min(c.slotIndex, r.slotIndex), Math.max(c.slotIndex, r.slotIndex)];
    if (a < start) {
      if (b >= start) limit = Math.min(limit, b);
    } else needs.set(a, Math.max(b, needs.get(a) ?? a));
  }
  let [req, end] = [start, -1];
  for (let i = start; i < limit; i++) {
    req = Math.max(req, needs.get(i) ?? i);
    if (req <= i) end = i;
  }
  return end;
}

function widenForTools(state: DcpRuntimeState, first: number, last: number) {
  let [start, end] = [first, last];
  const errors: string[] = [];
  for (const [c, r] of state.edges) {
    const [a, b] = [c.slotIndex, r.slotIndex];
    const inA = first <= a && a <= last;
    if (inA === (first <= b && b <= last)) continue;
    [start, end] = [Math.min(start, a, b), Math.max(end, a, b)];
    errors.push(
      inA
        ? `${c.alias} result (${r.alias}) outside range`
        : `${r.alias} call (${c.alias}) precedes range`,
    );
  }
  return { start, end, errors };
}

function selectRange(
  state: DcpRuntimeState,
  limit: number,
  rawStart: string,
  rawEnd: string,
  autoClose: boolean,
) {
  if (!state.kernel) return fail(["Block ownership is not contiguous"]);
  const slots = state.timelineSlots;
  const [first, last] = [resolveSlot(state, rawStart), resolveSlot(state, rawEnd)];
  if (typeof first === "string" || typeof last === "string") {
    return fail([first, last].filter((x): x is string => typeof x === "string"));
  }
  const [startAlias, endAlias] = [slots[first].alias, slots[last].alias];
  let end = last;
  let ticket = state.kernel.authorize(first, last + 1, limit);
  let autoExpandedEnd:
    | { requestedEndAlias: string; actualEndAlias: string; includedAliases: string[] }
    | undefined;

  if (!ticket) {
    if (first > last) return fail([`Reversed range: ${startAlias}..${endAlias}`]);
    if (first === last && slots[first].kind === "block")
      return fail([`${startAlias} is already a single block`]);
    if (last >= limit) return fail([`${startAlias}..${endAlias} overlaps active turn`]);
    let prop = widenForTools(state, first, last);
    const { errors } = prop;
    while (prop.end < limit) {
      const next = widenForTools(state, prop.start, prop.end);
      if (next.start === prop.start && next.end === prop.end) break;
      prop = next;
    }
    ticket = state.kernel.authorize(prop.start, prop.end + 1, limit);
    if (!ticket) return fail(errors);
    end = prop.end;
    if (
      !autoClose ||
      prop.start !== first ||
      !state.kernel.absorb(first, last + 1, end + 1, limit)
    ) {
      return fail(errors, { startId: slots[prop.start].alias, endId: slots[end].alias });
    }
    autoExpandedEnd = {
      requestedEndAlias: endAlias,
      actualEndAlias: slots[end].alias,
      includedAliases: ticket.slots.slice(last + 1 - first).map((s) => s.alias),
    };
  }
  return {
    ok: true as const,
    startAlias,
    endAlias: slots[end].alias,
    span: ticket.span as Span,
    slots: ticket.slots,
    maxChildDepth: ticket.slots.reduce(
      (d, s) => (s.kind === "block" ? Math.max(d, s.depth) : d),
      -1,
    ),
    estimatedOriginalChars: sumChars(
      state.orderedMessages.slice(ticket.span.start, ticket.span.end),
    ),
    ...(autoExpandedEnd ? { autoExpandedEnd } : {}),
  };
}

export function ranges(state: DcpRuntimeState, callId?: string) {
  const limit = state.kernel ? activeTurnLimit(state, callId) : 0;
  const slots = state.timelineSlots;
  const safe = slots.slice(0, limit);
  const allBlocks = slots.filter((s) => s.kind === "block");
  const safeBlocks = safe.filter((s) => s.kind === "block");
  const safeBlockTokens = estimateTokensFromChars(sumChars(safeBlocks));
  const compressibleActiveTokens = estimateTokensFromChars(sumChars(safe) - sumChars(safeBlocks));
  const totalSafe = safeBlockTokens + compressibleActiveTokens;
  return {
    state,
    slots,
    limit,
    safe,
    allBlocks,
    safeBlocks,
    summaryTokens: estimateTokensFromChars(sumChars(allBlocks)),
    topBlockCount: allBlocks.length,
    safeTopBlockCount: safeBlocks.length,
    blockSharePercent: totalSafe ? (safeBlockTokens / totalSafe) * 100 : 0,
    compressibleActiveTokens,
    select: (start: string, end: string, autoClose = false) =>
      selectRange(state, limit, start, end, autoClose),
  };
}

export type RangeView = ReturnType<typeof ranges>;

export function renderIdSpaceSnapshot(view: RangeView, opts: IdSpaceRenderOptions = {}): string {
  const exact = (a: string, b: string) => {
    const r = view.select(a, b);
    if (!r.ok || !r.slots.length) return;
    const [s, e] = [r.slots[0].alias, r.slots.at(-1)!.alias];
    return { label: spanLabel(s, e), endId: e, tok: tok(sumChars(r.slots)) };
  };
  const dominance = opts.blockMergeDominancePercent ?? 50;
  const merge =
    view.safeTopBlockCount >= 2 && view.blockSharePercent >= dominance
      ? exact(view.safeBlocks[0].alias, view.safeBlocks.at(-1)!.alias)
      : undefined;
  const tailStart = view.safeBlocks.length ? view.safeBlocks.at(-1)!.slotIndex + 1 : 0;
  const tailEnd =
    tailStart < view.safe.length ? lastClosedEnd(view.state, tailStart, view.safe.length) : -1;
  const tail =
    tailEnd >= tailStart ? exact(view.safe[tailStart].alias, view.safe[tailEnd].alias) : undefined;

  const [segments, runs]: [string[], string[]] = [[], []];
  for (let i = 0; i < view.slots.length; i++) {
    const s = view.slots[i];
    if (s.kind === "block") segments.push(`[${s.alias}]`);
    else {
      let j = i;
      while (view.slots[j + 1]?.kind === "message") j++;
      const lbl = spanLabel(s.alias, view.slots[j].alias);
      segments.push(`[${lbl}]`);
      runs.push(lbl);
      i = j;
    }
  }
  const lines = [
    opts.heading ?? "--- Valid ID Space (SSOT) ---",
    `Timeline: ${segments.join(" -> ") || "(empty)"}`,
  ];
  if (view.allBlocks.length) {
    const pct = Math.round(view.blockSharePercent);
    const share = view.safeTopBlockCount ? `, ${pct}% of compressible` : "";
    lines.push(
      `Top-level blocks (${view.allBlocks.length}, ~${tok(sumChars(view.allBlocks))} tok${share}):`,
    );
    for (const b of view.allBlocks) {
      const p = opts.includePriority === false ? "" : `, p:${b.priority}`;
      lines.push(
        `- ${b.alias} (d:${b.depth}, ${b.coveredMessageCount} msgs, ~${tok(b.textLength)} tok${p}): ${b.title}`,
      );
    }
    if (merge) lines.push(`- Block merge candidate: ${merge.label} (${pct}% of compressible)`);
  }
  const active = view.slots.filter((s) => s.kind === "message");
  lines.push(
    runs.length
      ? `Active uncompressed ranges: ${runs.join(", ")} (${active.length} msgs, ~${tok(sumChars(active))} tokens)`
      : "Active uncompressed ranges: (none)",
  );
  const users = active.filter((n) => n.human).map((u) => u.alias);
  if (users.length) {
    const list =
      users.length <= 6 ? users.join(", ") : `${users[0]}, ..., ${users.slice(-5).join(", ")}`;
    lines.push(`- User messages: ${list}${users.length > 1 ? ` (latest: ${users.at(-1)})` : ""}`);
  }
  if (tail) lines.push(`- Safe tail: ${tail.label} (~${tail.tok} tok, closed at ${tail.endId})`);
  return lines.join("\n");
}
