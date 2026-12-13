import {
  topLevel,
  type BranchMessageNode,
  type DcpRuntimeState,
  type TimelineSlot,
  type Span,
} from "./history.ts";
import { toolCalls } from "./messages.ts";
import { estimateTokensFromChars } from "./tokens.ts";

export interface AutoExpandedEndInfo {
  requestedEndAlias: string;
  actualEndAlias: string;
  includedAliases: string[];
}

export interface Selection {
  ok: true;
  startAlias: string;
  endAlias: string;
  span: Span;
  slots: TimelineSlot[];
  maxChildDepth: number;
  estimatedOriginalChars: number;
  autoExpandedEnd?: AutoExpandedEndInfo;
}

export interface ValidationFailure {
  ok: false;
  errors: string[];
  alignedSuggestion?: {
    startId: string;
    endId: string;
    reason: string;
  };
}

export type ValidationResult = Selection | ValidationFailure;

/**
 * Fault-tolerant alias normalizer:
 *   "@m0012@" -> "m12"
 *   "#b01"    -> "b1"
 *   "m12:3"   -> "m12"
 *   " M5 "    -> "m5"
 */
export function normalizeAlias(raw: string): string {
  let s = String(raw ?? "").trim();
  // Strip surrounding @ or leading #
  s = s
    .replace(/^[@#]+/, "")
    .replace(/[@#]+$/, "")
    .trim();
  // Strip trailing line/chunk suffix like ":3"
  s = s.replace(/:\d+$/, "").trim();
  const match = /^([mbMB])0*(\d+)$/.exec(s);
  if (match) {
    const prefix = match[1].toLowerCase();
    const num = Number.parseInt(match[2], 10);
    if (Number.isFinite(num) && num > 0) {
      return `${prefix}${num}`;
    }
  }
  return s.toLowerCase();
}

/** Explicit host IDs must resolve uniquely in the live batch. Sibling results may
 * follow it, but the executing call's own result must not exist. Idle views instead
 * protect the most recent pending compress, if any. */
function findActiveTurnStartSlotIdx(state: DcpRuntimeState, currentToolCallId?: string): number {
  if (currentToolCallId === undefined)
    return state.pendingCompress?.slotIndex ?? state.timelineSlots.length;
  for (let i = state.orderedMessages.length - 1; i >= 0; i--) {
    const { message, slotIndex } = state.orderedMessages[i];
    if (message.role === "toolResult" && message.toolCallId !== currentToolCallId) continue;
    const matches = toolCalls(message).filter((call) => call.id === currentToolCallId);
    return matches.length === 1 ? slotIndex : 0;
  }
  return 0;
}

function endpoint(state: DcpRuntimeState, rawId: string): number | string {
  const alias = normalizeAlias(rawId);
  const node = state.byAlias.get(alias);
  if (!node) {
    if (!/^[mb]/.test(alias))
      return `"${rawId}" is an unknown/hallucinated ID (expected active message marker like "m5" or top-level block like "b1")`;
    const kind = alias.startsWith("b") ? "block ID" : "ID";
    return `"${rawId}" (normalized: "${alias}") is an unknown/hallucinated ${kind} in current branch`;
  }
  if (node.parent) {
    const root = topLevel(node).alias;
    return node.kind === "message"
      ? `"${alias}" is already covered by top-level block #${root}`
      : `"${alias}" has already been subsumed by top-level ancestor block #${root}`;
  }
  if (node.slotIndex >= 0) return node.slotIndex;
  return node.kind === "message"
    ? `"${alias}" is not present in the active timeline`
    : `"${alias}" is not an active top-level block`;
}

function* partners(node: BranchMessageNode) {
  for (const exchange of node.exchanges) {
    if (node.message.role === "assistant") yield* exchange.results;
    else if (exchange.caller) yield exchange.caller;
  }
}

/** Grow only from the selected start. A call spanning the whole selection does
 * not constrain an inner range that contains neither endpoint. */
function lastClosedEnd(state: DcpRuntimeState, start: number, limit: number) {
  if (!state.contiguous) return -1;
  let requiredEnd = start;
  let end = -1;
  for (let i = start; i < limit; i++) {
    const slot = state.timelineSlots[i];
    for (let j = slot.start; j < slot.end; j++) {
      const node = state.orderedMessages[j];
      for (const partner of partners(node)) {
        // Growing right can never repair a split at the left boundary.
        if (partner.slotIndex < start) return end;
        requiredEnd = Math.max(requiredEnd, partner.slotIndex);
      }
    }
    if (requiredEnd <= i && (i > start || slot.kind !== "block")) end = i;
  }
  return end;
}

function inspectRange(state: DcpRuntimeState, first: number, last: number) {
  const span = { start: state.timelineSlots[first].start, end: state.timelineSlots[last].end };
  let chars = 0;
  let start = first;
  let end = last;
  const errors: string[] = [];
  for (let i = span.start; i < span.end; i++) {
    const node = state.orderedMessages[i];
    chars += node.textLength;
    for (const other of partners(node)) {
      const position = other.slotIndex;
      if (position >= first && position <= last) continue;
      if (node.message.role === "assistant") {
        errors.push(
          `${node.alias} contains a toolCall whose matching toolResult (${other.alias}) lies outside the selected range`,
        );
        end = Math.max(end, position);
      } else {
        errors.push(
          `${node.alias} is a toolResult whose initiating assistant toolCall (${other.alias}) lies before the selected range`,
        );
        start = Math.min(start, position);
      }
    }
  }
  return { span, chars, errors, start, end };
}

/** Preserve the ten-step suggestion bound. A suggestion may expand both ends;
 * execution can only absorb matching results on the right, never other slots. */
function closePairs(state: DcpRuntimeState, range: ReturnType<typeof inspectRange>, limit: number) {
  for (let step = 0; step < 10 && range.end < limit; step++) {
    const next = inspectRange(state, range.start, range.end);
    if (next.start === range.start && next.end === range.end) return next;
    range = next;
  }
}

function failure(...errors: string[]): ValidationFailure {
  return { ok: false, errors };
}

function select(
  state: DcpRuntimeState,
  limit: number,
  rawStartId: string,
  rawEndId: string,
  autoClose: boolean,
): ValidationResult {
  if (!state.contiguous) return failure("Block ownership is not contiguous on this branch");
  const timeline = state.timelineSlots;
  const first = endpoint(state, rawStartId);
  const last = endpoint(state, rawEndId);
  if (typeof first === "string" || typeof last === "string")
    return failure(...[first, last].filter((x) => typeof x === "string"));
  const startAlias = timeline[first].alias;
  const endAlias = timeline[last].alias;
  if (first > last)
    return failure(
      `Reversed range: startId "${startAlias}" appears after endId "${endAlias}" in timeline order`,
    );
  if (first === last && timeline[first].kind === "block")
    return failure(
      `Degenerate range: "${startAlias}" is already a single top-level block; include at least one additional block or active message to merge`,
    );
  if (last >= limit)
    return failure(
      `Cannot compress the currently executing compress turn (range "${startAlias}..${endAlias}" overlaps active turn starting at slot ${timeline[limit]?.alias ?? "tail"})`,
    );
  let range = inspectRange(state, first, last);
  let autoExpandedEnd: AutoExpandedEndInfo | undefined;
  if (range.errors.length) {
    const closed = closePairs(state, range, limit);
    if (!closed) return { ok: false, errors: range.errors };
    const extra = timeline.slice(last + 1, closed.end + 1);
    const onlyMatchingResults = extra.every(
      (slot) =>
        slot.kind === "message" &&
        slot.message.role === "toolResult" &&
        slot.exchanges[0]?.caller !== undefined,
    );
    if (
      !autoClose ||
      closed.start !== first ||
      !extra.length ||
      !onlyMatchingResults ||
      closed.errors.length
    ) {
      return {
        ok: false,
        errors: range.errors,
        alignedSuggestion: {
          startId: timeline[closed.start].alias,
          endId: timeline[closed.end].alias,
          reason: "Aligned range to keep toolCall/toolResult pairs intact",
        },
      };
    }
    autoExpandedEnd = {
      requestedEndAlias: endAlias,
      actualEndAlias: timeline[closed.end].alias,
      includedAliases: extra.map((slot) => slot.alias),
    };
    range = closed;
  }
  const { span, chars, end } = range;
  const slots = timeline.slice(first, end + 1);
  return {
    ok: true,
    startAlias,
    endAlias: timeline[end].alias,
    span,
    slots,
    maxChildDepth: slots.reduce(
      (depth, slot) => (slot.kind === "block" ? Math.max(depth, slot.depth) : depth),
      -1,
    ),
    estimatedOriginalChars: chars,
    ...(autoExpandedEnd ? { autoExpandedEnd } : {}),
  };
}

/** Lightweight, token-free sizing of the current ID space. */
export interface IdSpaceMetrics {
  topBlockCount: number;
  safeTopBlockCount: number;
  safeTopBlockChars: number;
  safeTopBlockTokens: number;
  /** Percentage (0-100) of safe compressible tokens occupied by top-level blocks. */
  blockSharePercent: number;
  activeMessageCount: number;
  activeTotalChars: number;
  activeEstimatedTokens: number;
  compressibleActiveCount: number;
  compressibleActiveChars: number;
  compressibleActiveTokens: number;
}

export function shouldRecommendBlockMerge(
  metrics: Pick<IdSpaceMetrics, "safeTopBlockCount" | "blockSharePercent">,
  blockMergeDominancePercent = 50,
): boolean {
  return metrics.safeTopBlockCount >= 2 && metrics.blockSharePercent >= blockMergeDominancePercent;
}

export function sumChars(slots: TimelineSlot[]) {
  return slots.reduce((sum, slot) => sum + slot.textLength, 0);
}

export function span(first: string, last: string) {
  return first === last ? first : `${first}..${last}`;
}

export function ranges(state: DcpRuntimeState, currentToolCallId?: string) {
  const limit = state.contiguous ? findActiveTurnStartSlotIdx(state, currentToolCallId) : 0;
  const slots = state.timelineSlots;
  let volumes: ReturnType<typeof measure> | undefined;
  return {
    state,
    slots,
    limit,
    select: (start: string, end: string, autoClose = false) =>
      select(state, limit, start, end, autoClose),
    get volumes() {
      return (volumes ??= measure(slots, limit));
    },
    candidates(dominance?: number) {
      return candidates(this, dominance);
    },
  };
}
export type RangeView = ReturnType<typeof ranges>;

/** Pressure needs only volumes, never the more expensive candidate scan. */
function measure(slots: TimelineSlot[], limit: number) {
  const safe = slots.slice(0, limit);
  const active = slots.filter((slot) => slot.kind === "message");
  const activeTotalChars = sumChars(active);
  const blocks = safe.filter((slot) => slot.kind === "block");
  const safeTopBlockChars = sumChars(blocks);
  const compressibleActiveChars = sumChars(safe) - safeTopBlockChars;
  const safeTopBlockTokens = estimateTokensFromChars(safeTopBlockChars);
  const compressibleActiveTokens = estimateTokensFromChars(compressibleActiveChars);
  const total = safeTopBlockTokens + compressibleActiveTokens;
  const metrics: IdSpaceMetrics = {
    topBlockCount: slots.length - active.length,
    safeTopBlockCount: blocks.length,
    safeTopBlockChars,
    safeTopBlockTokens,
    blockSharePercent: total ? (safeTopBlockTokens / total) * 100 : 0,
    activeMessageCount: active.length,
    activeTotalChars,
    activeEstimatedTokens: estimateTokensFromChars(activeTotalChars),
    compressibleActiveCount: safe.length - blocks.length,
    compressibleActiveChars,
    compressibleActiveTokens,
  };
  const summaries = slots.filter((slot) => slot.kind === "block");
  return {
    safe,
    active,
    blocks,
    metrics,
    summaries,
    summaryTokens: estimateTokensFromChars(sumChars(summaries)),
  };
}

function candidate(slots: TimelineSlot[]) {
  if (!slots.length) return;
  const startId = slots[0].alias;
  const endId = slots.at(-1)!.alias;
  const tokens = estimateTokensFromChars(sumChars(slots));
  return {
    slots,
    startId,
    endId,
    tokens,
    label: span(startId, endId),
  };
}

function candidates(view: RangeView, dominance?: number) {
  const { safe, active, blocks, metrics } = view.volumes;
  const dominates = shouldRecommendBlockMerge(metrics, dominance);
  const users = active.filter((node) => node.human);
  // Display all human turns, but base candidates only on the safe prefix.
  const latest = users.filter((node) => node.slotIndex < safe.length).at(-1);
  const before = latest?.slotIndex ?? 0;

  function closedPrefix(limit: number, includeBlocks = false) {
    let start = 0;
    if (!includeBlocks) {
      const lastBlock = blocks.filter((block) => block.slotIndex < limit).at(-1);
      if (lastBlock) start = lastBlock.slotIndex + 1;
    }
    if (start >= limit) return;
    const end = lastClosedEnd(view.state, start, limit);
    return candidate(safe.slice(start, end + 1));
  }

  function exact(startId: string, endId: string) {
    const result = view.select(startId, endId);
    if (result.ok) return candidate(result.slots);
  }
  const merge = dominates ? exact(blocks[0].alias, blocks.at(-1)!.alias) : undefined;
  return {
    metrics,
    blocks,
    dominates,
    users,
    latest,
    merge,
    exact,
    activeBefore: closedPrefix(before),
    fullBefore: dominates ? closedPrefix(before, true) : undefined,
    tail: closedPrefix(safe.length),
  };
}
