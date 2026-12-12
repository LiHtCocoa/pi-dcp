import { topLevel } from "./tree-store.ts";
import type { DcpRuntimeState, BranchMessageNode, TimelineSlot } from "./types.ts";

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
  coveredMsgIndices: number[];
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

function toolCalls(node: BranchMessageNode) {
  const { message } = node;
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content
    .filter((part) => part?.type === "toolCall")
    .filter((call) => typeof call.id === "string");
}

export function buildToolPairingIndex(state: DcpRuntimeState) {
  const toolCallToAssistantMsgIdx = new Map<string, number>();
  const toolCallToResultMsgIndices = new Map<string, number[]>();
  const assistantMsgToToolCallIds = new Map<number, string[]>();
  for (const node of state.orderedMessages) {
    const { message, index } = node;
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const results = toolCallToResultMsgIndices.get(message.toolCallId) ?? [];
      results.push(index);
      toolCallToResultMsgIndices.set(message.toolCallId, results);
    } else if (message.role === "assistant") {
      const ids = toolCalls(node).map((call) => call.id);
      if (ids.length) assistantMsgToToolCallIds.set(index, ids);
      for (const id of ids) toolCallToAssistantMsgIdx.set(id, index);
    }
  }
  return { toolCallToAssistantMsgIdx, toolCallToResultMsgIndices, assistantMsgToToolCallIds };
}

function leaves(slot: TimelineSlot) {
  return slot.kind === "block" ? slot.leaves : [slot];
}

// One immutable branch snapshot may serve validation, pressure, presets and the browser.
function indexPairs(state: DcpRuntimeState) {
  const {
    toolCallToAssistantMsgIdx: calls,
    toolCallToResultMsgIndices: results,
    assistantMsgToToolCallIds: ids,
  } = buildToolPairingIndex(state);
  const positions = new Map<number, number>();
  for (const [i, slot] of state.timelineSlots.entries()) {
    for (const node of leaves(slot)) {
      if (!positions.has(node.index)) positions.set(node.index, i);
    }
  }
  function partners({ message, index }: BranchMessageNode): number[] {
    if (message.role === "toolResult") {
      const caller = calls.get(message.toolCallId);
      return caller === undefined ? [] : [caller];
    }
    return ids.get(index)?.flatMap((id) => results.get(id) ?? []) ?? [];
  }
  return { calls, results, positions, partners };
}

const indices = new WeakMap<DcpRuntimeState, ReturnType<typeof indexPairs>>();

function pairing(state: DcpRuntimeState) {
  let index = indices.get(state);
  if (!index) {
    index = indexPairs(state);
    indices.set(state, index);
  }
  return index;
}

/** Explicit host IDs must resolve uniquely in the live batch. Sibling results may
 * follow it, but the executing call's own result must not exist. Idle views instead
 * protect the most recent pending compress, if any. */
export function findActiveTurnStartSlotIdx(
  state: DcpRuntimeState,
  currentToolCallId?: string,
): number {
  const { orderedMessages, timelineSlots } = state;
  for (let i = orderedMessages.length - 1; i >= 0; i--) {
    const node = orderedMessages[i];
    const { message } = node;
    if (currentToolCallId !== undefined) {
      if (message.role === "toolResult" && message.toolCallId !== currentToolCallId) continue;
      if (toolCalls(node).filter((call) => call.id === currentToolCallId).length !== 1) return 0;
    } else if (
      !toolCalls(node).some(
        (call) => call.name === "compress" && !pairing(state).results.has(call.id),
      )
    )
      continue;
    const start = timelineSlots.findIndex((slot) => {
      const last = slot.kind === "block" ? slot.leaves.at(-1) : slot;
      return last !== undefined && last.index >= i;
    });
    return start < 0 ? timelineSlots.length : start;
  }
  return currentToolCallId === undefined ? timelineSlots.length : 0;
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
  const index = state.timelineSlots.indexOf(node);
  if (index >= 0) return index;
  return node.kind === "message"
    ? `"${alias}" is not present in the active timeline`
    : `"${alias}" is not an active top-level block`;
}

/** Grow only from the selected start. A call spanning the whole selection does
 * not constrain an inner range that contains neither endpoint. */
export function lastClosedEnd(state: DcpRuntimeState, start: number, limit: number) {
  const { partners } = pairing(state);
  const included = new Set<number>();
  const missing = new Set<number>();
  let end = -1;
  for (let i = start; i < limit; i++) {
    const slot = state.timelineSlots[i];
    for (const node of leaves(slot)) {
      included.add(node.index);
      missing.delete(node.index);
      for (const partner of partners(node)) {
        if (!included.has(partner)) missing.add(partner);
      }
    }
    if (!missing.size && (i > start || slot.kind !== "block")) end = i;
  }
  return end;
}

function inspectRange(state: DcpRuntimeState, start: number, end: number) {
  const { partners, positions } = pairing(state);
  const slots = state.timelineSlots.slice(start, end + 1);
  const included = new Set(slots.flatMap(leaves));
  const nodes = [...included].sort((a, b) => a.index - b.index);
  const errors: string[] = [];
  for (const node of nodes) {
    for (const index of partners(node)) {
      const other = state.orderedMessages[index];
      if (included.has(other)) continue;
      const position = positions.get(index);
      if (node.role === "assistant") {
        errors.push(
          `${node.alias} contains a toolCall whose matching toolResult (${other.alias}) lies outside the selected range`,
        );
        if (position !== undefined) end = Math.max(end, position);
      } else {
        errors.push(
          `${node.alias} is a toolResult whose initiating assistant toolCall (${other.alias}) lies before the selected range`,
        );
        if (position !== undefined) start = Math.min(start, position);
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
        pairing(state).calls.has(slot.message.toolCallId),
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
    coveredMsgIndices: nodes.map((node) => node.index),
    coveredEntryIds: nodes.map((node) => node.entryId),
    maxChildDepth: slots.reduce(
      (depth, slot) => (slot.kind === "block" ? Math.max(depth, slot.depth) : depth),
      -1,
    ),
    estimatedOriginalChars: nodes.reduce((total, node) => total + node.textLength, 0),
    ...(autoExpandedEnd ? { autoExpandedEnd } : {}),
  };
}
