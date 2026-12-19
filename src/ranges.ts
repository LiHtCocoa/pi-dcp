import { topLevel, type DcpRuntimeState, type Span, type TimelineSlot } from "./history.ts";
import { estimateTokensFromChars, formatTokenCount, toolCalls } from "./messages.ts";

export interface IdSpaceRenderOptions {
  includePriority?: boolean;
  heading?: string;
  blockMergeDominancePercent?: number;
  labelOf?: (alias: string) => string;
}

export type SpaceSegment =
  | { readonly kind: "block"; readonly block: Extract<TimelineSlot, { kind: "block" }> }
  | {
      readonly kind: "run";
      readonly startIndex: number;
      readonly endIndex: number;
      readonly start: Extract<TimelineSlot, { kind: "message" }>;
      readonly end: Extract<TimelineSlot, { kind: "message" }>;
      readonly slots: readonly Extract<TimelineSlot, { kind: "message" }>[];
      readonly chars: number;
    };

export interface SpaceSpanSummary {
  readonly startSlot: TimelineSlot;
  readonly endSlot: TimelineSlot;
  readonly slots: readonly TimelineSlot[];
  readonly chars: number;
  readonly tokens: string;
}

export interface SpaceTopology {
  readonly segments: readonly SpaceSegment[];
  readonly runs: readonly Extract<SpaceSegment, { kind: "run" }>[];
  readonly blocks: readonly Extract<TimelineSlot, { kind: "block" }>[];
  readonly activeMessages: readonly Extract<TimelineSlot, { kind: "message" }>[];
  readonly userMilestones: readonly Extract<TimelineSlot, { kind: "message" }>[];
  readonly blockSharePercent: number;
  readonly safeTopBlockCount: number;
  readonly mergeCandidate?: SpaceSpanSummary;
  readonly safeTail?: SpaceSpanSummary;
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

function resolveSlot(
  state: DcpRuntimeState,
  rawId: string,
  labelOf: (alias: string) => string,
): number | string {
  const alias = normalizeAlias(rawId);
  const node = state.byAlias.get(alias);
  if (!node) return `"${rawId}" is not a valid active ID`;
  if (node.parent)
    return `"${labelOf(alias)}" is already covered by #${labelOf(topLevel(node).alias)}`;
  return node.slotIndex >= 0 ? node.slotIndex : `"${labelOf(alias)}" is not in the active timeline`;
}

function lastClosedEnd(state: DcpRuntimeState, start: number, limit: number): number {
  const needs = new Map<number, number>();
  for (const [c, r] of state?.edges ?? []) {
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

function widenForTools(
  state: DcpRuntimeState,
  first: number,
  last: number,
  labelOf: (alias: string) => string,
) {
  let [start, end] = [first, last];
  const errors: string[] = [];
  for (const [c, r] of state.edges) {
    const [a, b] = [c.slotIndex, r.slotIndex];
    const inA = first <= a && a <= last;
    if (inA === (first <= b && b <= last)) continue;
    [start, end] = [Math.min(start, a, b), Math.max(end, a, b)];
    errors.push(
      inA
        ? `${labelOf(c.alias)} result (${labelOf(r.alias)}) outside range`
        : `${labelOf(r.alias)} call (${labelOf(c.alias)}) precedes range`,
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
  labelOf: (alias: string) => string = (a) => a,
) {
  if (!state.kernel) return fail(["Block ownership is not contiguous"]);
  const slots = state.timelineSlots;
  const [first, last] = [
    resolveSlot(state, rawStart, labelOf),
    resolveSlot(state, rawEnd, labelOf),
  ];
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
    if (first > last) return fail([`Reversed range: ${labelOf(startAlias)}..${labelOf(endAlias)}`]);
    if (first === last && slots[first].kind === "block")
      return fail([`${labelOf(startAlias)} is already a single block`]);
    if (last >= limit)
      return fail([`${labelOf(startAlias)}..${labelOf(endAlias)} overlaps active turn`]);
    let prop = widenForTools(state, first, last, labelOf);
    const { errors } = prop;
    while (prop.end < limit) {
      const next = widenForTools(state, prop.start, prop.end, labelOf);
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
    select: (start: string, end: string, autoClose = false, labelOf?: (alias: string) => string) =>
      selectRange(state, limit, start, end, autoClose, labelOf),
  };
}

export type RangeView = ReturnType<typeof ranges>;

export function buildSpaceTopology(
  view: RangeView,
  opts: { readonly blockMergeDominancePercent?: number; readonly safeOnly?: boolean } = {},
): SpaceTopology {
  const selectSpan = (a: string, b: string): SpaceSpanSummary | undefined => {
    const r = view.select(a, b);
    if (!r.ok || !r.slots.length) return undefined;
    const chars = sumChars(r.slots);
    return {
      startSlot: r.slots[0],
      endSlot: r.slots.at(-1)!,
      slots: r.slots,
      chars,
      tokens: tok(chars),
    };
  };
  const dominance = opts.blockMergeDominancePercent ?? 50;
  const mergeCandidate =
    view.safeTopBlockCount >= 2 && view.blockSharePercent >= dominance
      ? selectSpan(view.safeBlocks[0].alias, view.safeBlocks.at(-1)!.alias)
      : undefined;
  const tailStart = view.safeBlocks.length ? view.safeBlocks.at(-1)!.slotIndex + 1 : 0;
  const tailEnd =
    tailStart < view.safe.length ? lastClosedEnd(view.state, tailStart, view.safe.length) : -1;
  const safeTail =
    tailEnd >= tailStart
      ? selectSpan(view.safe[tailStart].alias, view.safe[tailEnd].alias)
      : undefined;

  const sourceSlots = opts.safeOnly ? view.safe : view.slots;
  const segments: SpaceSegment[] = [];
  const runs: Extract<SpaceSegment, { kind: "run" }>[] = [];
  const blocks: Extract<TimelineSlot, { kind: "block" }>[] = [];
  const activeMessages: Extract<TimelineSlot, { kind: "message" }>[] = [];
  for (let i = 0; i < sourceSlots.length; i++) {
    const s = sourceSlots[i];
    if (s.kind === "block") {
      segments.push({ kind: "block", block: s });
      blocks.push(s);
    } else {
      let j = i;
      const runSlots: Extract<TimelineSlot, { kind: "message" }>[] = [s];
      activeMessages.push(s);
      while (sourceSlots[j + 1]?.kind === "message") {
        j++;
        const next = sourceSlots[j] as Extract<TimelineSlot, { kind: "message" }>;
        runSlots.push(next);
        activeMessages.push(next);
      }
      const run: Extract<SpaceSegment, { kind: "run" }> = {
        kind: "run",
        startIndex: s.slotIndex,
        endIndex: runSlots.at(-1)!.slotIndex,
        start: s,
        end: runSlots.at(-1)!,
        slots: runSlots,
        chars: sumChars(runSlots),
      };
      segments.push(run);
      runs.push(run);
      i = j;
    }
  }
  const userMilestones = activeMessages.filter((n) => n.human);
  return {
    segments,
    runs,
    blocks,
    activeMessages,
    userMilestones,
    blockSharePercent: view.blockSharePercent,
    safeTopBlockCount: view.safeTopBlockCount,
    ...(mergeCandidate ? { mergeCandidate } : {}),
    ...(safeTail ? { safeTail } : {}),
  };
}

export function renderIdSpaceSnapshot(view: RangeView, opts: IdSpaceRenderOptions = {}): string {
  const label = opts.labelOf ?? ((a: string) => a);
  const topo = buildSpaceTopology(view, {
    blockMergeDominancePercent: opts.blockMergeDominancePercent,
  });
  const segments = topo.segments.map((seg) =>
    seg.kind === "block"
      ? `[${label(seg.block.alias)}]`
      : `[${spanLabel(label(seg.start.alias), label(seg.end.alias))}]`,
  );
  const runs = topo.runs.map((run) => spanLabel(label(run.start.alias), label(run.end.alias)));
  const lines = [
    opts.heading ?? "--- Valid ID Space (SSOT) ---",
    `Timeline: ${segments.join(" -> ") || "(empty)"}`,
  ];
  if (topo.blocks.length) {
    const pct = Math.round(topo.blockSharePercent);
    const share = topo.safeTopBlockCount ? `, ${pct}% of compressible` : "";
    lines.push(
      `Top-level blocks (${topo.blocks.length}, ~${tok(sumChars(topo.blocks as TimelineSlot[]))} tok${share}):`,
    );
    for (const b of topo.blocks) {
      const p = opts.includePriority === false ? "" : `, p:${b.priority}`;
      lines.push(
        `- ${label(b.alias)} (d:${b.depth}, ${b.coveredMessageCount} msgs, ~${tok(b.textLength)} tok${p}): ${b.title}`,
      );
    }
    if (topo.mergeCandidate) {
      const mergeLabel = spanLabel(
        label(topo.mergeCandidate.startSlot.alias),
        label(topo.mergeCandidate.endSlot.alias),
      );
      lines.push(`- Block merge candidate: ${mergeLabel} (${pct}% of compressible)`);
    }
  }
  lines.push(
    runs.length
      ? `Active uncompressed ranges: ${runs.join(", ")} (${topo.activeMessages.length} msgs, ~${tok(sumChars(topo.activeMessages as TimelineSlot[]))} tokens)`
      : "Active uncompressed ranges: (none)",
  );
  const users = topo.userMilestones.map((u) => label(u.alias));
  if (users.length) {
    const list =
      users.length <= 6 ? users.join(", ") : `${users[0]}, ..., ${users.slice(-5).join(", ")}`;
    lines.push(`- User messages: ${list}${users.length > 1 ? ` (latest: ${users.at(-1)})` : ""}`);
  }
  if (topo.safeTail) {
    const tailStart = label(topo.safeTail.startSlot.alias);
    const tailEnd = label(topo.safeTail.endSlot.alias);
    lines.push(
      `- Safe tail: ${spanLabel(tailStart, tailEnd)} (~${topo.safeTail.tokens} tok, closed at ${tailEnd})`,
    );
  }
  return lines.join("\n");
}
