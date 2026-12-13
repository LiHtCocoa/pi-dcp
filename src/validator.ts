import { toolCalls, topLevel } from "./tree-store.ts";
import type { BranchMessageNode, DcpRuntimeState, TimelineSlot } from "./types.ts";

export interface ValidationOptions {
  /** The toolCallId of the currently executing `compress` call, used for EC-06 self-compression protection */
  currentToolCallId?: string;
  /** Optional precomputed active turn start slot index */
  activeTurnStartSlotIdx?: number;
  /**
   * When true, automatically expand `endId` forward (strictly within the safe prefix)
   * if `endId` splits a `toolCall` from its matching `toolResult`(s). Backward splits at
   * `startId` or expansions crossing into the active turn are still rejected.
   */
  autoCloseToolPairs?: boolean;
}

export interface AutoExpandedEndInfo {
  requestedEndAlias: string;
  actualEndAlias: string;
  includedAliases: string[];
}

export interface ValidationSuccess {
  ok: true;
  startAlias: string;
  endAlias: string;
  startSlotIdx: number;
  endSlotIdx: number;
  slots: TimelineSlot[];
  coveredEntryIds: string[];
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

export type ValidationResult = ValidationSuccess | ValidationFailure;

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

function leaves(slot: TimelineSlot) {
  return slot.kind === "block" ? slot.leaves : [slot];
}

/** Explicit host IDs must resolve uniquely in the live batch. Sibling results may
 * follow it, but the executing call's own result must not exist. Idle views instead
 * protect the most recent pending compress, if any. */
export function findActiveTurnStartSlotIdx(
  state: DcpRuntimeState,
  currentToolCallId?: string,
): number {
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
export function lastClosedEnd(state: DcpRuntimeState, start: number, limit: number) {
  if (!state.contiguous) return -1;
  let requiredEnd = start;
  let end = -1;
  for (let i = start; i < limit; i++) {
    const slot = state.timelineSlots[i];
    for (const node of leaves(slot)) {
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
  const slots = state.timelineSlots.slice(first, last + 1);
  const nodes = slots.flatMap(leaves);
  let start = first;
  let end = last;
  const errors: string[] = [];
  for (const node of nodes) {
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
  return { slots, nodes, errors, start, end };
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

/**
 * Strictly validates a compress(startId, endId) request against all 6 design rules:
 * 1. Existence check (rejects hallucinated IDs)
 * 2. Top-level activity check (rejects already covered messages or subsumed blocks)
 * 3. Chronological order check (startSlotIdx <= endSlotIdx)
 * 4. Single-block degeneracy guard (cannot re-wrap a single existing top-level block)
 * 5. Active executing turn protection (cannot self-compress the current compress turn)
 * 6. ToolCall / ToolResult atomic pairing protection (prevents LLM API 400 errors)
 */
export function validateCompressRange(
  state: DcpRuntimeState,
  rawStartId: string,
  rawEndId: string,
  options: ValidationOptions = {},
): ValidationResult {
  if (!state.contiguous)
    return { ok: false, errors: ["Block ownership is not contiguous on this branch"] };
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ?? findActiveTurnStartSlotIdx(state, options.currentToolCallId);

  const startSlotIdx = endpoint(state, rawStartId);
  const endSlotIdx = endpoint(state, rawEndId);
  if (typeof startSlotIdx === "string" || typeof endSlotIdx === "string") {
    return {
      ok: false,
      errors: [startSlotIdx, endSlotIdx].filter((item) => typeof item === "string"),
    };
  }
  const timeline = state.timelineSlots;
  const startAlias = timeline[startSlotIdx].alias;
  const endAlias = timeline[endSlotIdx].alias;
  // Rule 3: Chronological order
  if (startSlotIdx > endSlotIdx) {
    return {
      ok: false,
      errors: [
        `Reversed range: startId "${startAlias}" appears after endId "${endAlias}" in timeline order`,
      ],
    };
  }

  // Rule 4: Single-block degeneracy guard
  if (startSlotIdx === endSlotIdx && state.timelineSlots[startSlotIdx]?.kind === "block") {
    return {
      ok: false,
      errors: [
        `Degenerate range: "${startAlias}" is already a single top-level block; include at least one additional block or active message to merge`,
      ],
    };
  }

  // Rule 5: Active executing turn protection
  if (endSlotIdx >= activeTurnStartSlotIdx) {
    return {
      ok: false,
      errors: [
        `Cannot compress the currently executing compress turn (range "${startAlias}..${endAlias}" overlaps active turn starting at slot ${
          state.timelineSlots[activeTurnStartSlotIdx]?.alias ?? "tail"
        })`,
      ],
    };
  }

  let range = inspectRange(state, startSlotIdx, endSlotIdx);
  let autoExpandedEnd: AutoExpandedEndInfo | undefined;
  if (range.errors.length) {
    const closed = closePairs(state, range, activeTurnStartSlotIdx);
    if (!closed) return { ok: false, errors: range.errors };
    const extra = timeline.slice(endSlotIdx + 1, closed.end + 1);
    const onlyMatchingResults = extra.every(
      (slot) =>
        slot.kind === "message" &&
        slot.message.role === "toolResult" &&
        slot.exchanges[0]?.caller !== undefined,
    );
    if (
      !options.autoCloseToolPairs ||
      closed.start !== startSlotIdx ||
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
  const { slots, nodes, end } = range;
  return {
    ok: true,
    startAlias,
    endAlias: timeline[end].alias,
    startSlotIdx,
    endSlotIdx: end,
    slots,
    coveredEntryIds: nodes.map((node) => node.entryId),
    maxChildDepth: slots.reduce(
      (depth, slot) => (slot.kind === "block" ? Math.max(depth, slot.depth) : depth),
      -1,
    ),
    estimatedOriginalChars: nodes.reduce((total, node) => total + node.textLength, 0),
    ...(autoExpandedEnd ? { autoExpandedEnd } : {}),
  };
}
