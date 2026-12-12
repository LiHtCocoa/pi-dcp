import type { DcpRuntimeState, HydratedDcpBlock, TimelineSlot } from "./types.ts";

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

interface ToolPairingIndex {
  toolCallToAssistantMsgIdx: Map<string, number>;
  toolCallToResultMsgIndices: Map<string, number[]>;
  assistantMsgToToolCallIds: Map<number, string[]>;
}

export function buildToolPairingIndex(state: DcpRuntimeState): ToolPairingIndex {
  const toolCallToAssistantMsgIdx = new Map<string, number>();
  const toolCallToResultMsgIndices = new Map<string, number[]>();
  const assistantMsgToToolCallIds = new Map<number, string[]>();

  for (const node of state.orderedMessages) {
    const msg = node.message;
    if (node.role === "assistant" && Array.isArray(msg.content)) {
      const callIds: string[] = [];
      for (const block of msg.content) {
        if (
          block &&
          typeof block === "object" &&
          block.type === "toolCall" &&
          typeof block.id === "string"
        ) {
          toolCallToAssistantMsgIdx.set(block.id, node.index);
          callIds.push(block.id);
        }
      }
      if (callIds.length > 0) {
        assistantMsgToToolCallIds.set(node.index, callIds);
      }
    } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      const list = toolCallToResultMsgIndices.get(msg.toolCallId) ?? [];
      list.push(node.index);
      toolCallToResultMsgIndices.set(msg.toolCallId, list);
    }
  }

  return {
    toolCallToAssistantMsgIdx,
    toolCallToResultMsgIndices,
    assistantMsgToToolCallIds,
  };
}

/**
 * Finds the slot index in state.timelineSlots where the currently executing `compress` turn begins.
 * Any slot at index >= returned value is protected from self-compression (EC-06).
 * An unresolved explicit ID protects everything. Without an ID, idle projections protect no slots.
 */
export function findActiveTurnStartSlotIdx(
  state: DcpRuntimeState,
  currentToolCallId?: string,
): number {
  const totalSlots = state.timelineSlots.length;
  if (totalSlots === 0) return 0;

  let targetAssistantMsgIdx: number | undefined;

  if (currentToolCallId !== undefined) {
    // The executing call must belong to the live assistant batch. Sibling
    // results may already follow it, but its own result must not exist yet.
    for (let i = state.orderedMessages.length - 1; i >= 0; i--) {
      const { message } = state.orderedMessages[i];
      if (message.role === "toolResult" && message.toolCallId !== currentToolCallId) continue;
      if (
        message.role === "assistant" &&
        message.content.filter((b) => b.type === "toolCall" && b.id === currentToolCallId)
          .length === 1
      )
        targetAssistantMsgIdx = i;
      break;
    }
    if (targetAssistantMsgIdx === undefined) return 0; // unresolved: no safe prefix
  } else {
    // Fallback: detect the latest assistant message with an unclosed `compress` toolCall
    const pairing = buildToolPairingIndex(state);
    for (let i = state.orderedMessages.length - 1; i >= 0; i--) {
      const node = state.orderedMessages[i];
      if (node.role === "assistant" && Array.isArray(node.message.content)) {
        const hasPendingCompress = node.message.content.some(
          (b) =>
            b &&
            typeof b === "object" &&
            b.type === "toolCall" &&
            b.name === "compress" &&
            typeof b.id === "string" &&
            !pairing.toolCallToResultMsgIndices.get(b.id)?.length,
        );
        if (hasPendingCompress) {
          targetAssistantMsgIdx = node.index;
          break;
        }
      }
    }
  }

  if (targetAssistantMsgIdx === undefined) {
    return totalSlots;
  }

  // Map targetAssistantMsgIdx to its timelineSlot index
  for (let s = 0; s < totalSlots; s++) {
    const slot = state.timelineSlots[s];
    if (slot.kind === "message" && slot.msgIdx >= targetAssistantMsgIdx) {
      return s;
    }
    if (slot.kind === "block" && slot.endMsgIdx >= targetAssistantMsgIdx) {
      return s;
    }
  }
  return totalSlots;
}

function getTopAncestor(blockId: string, state: DcpRuntimeState): HydratedDcpBlock | undefined {
  let cursorId = blockId;
  const visited = new Set<string>();
  while (!visited.has(cursorId)) {
    visited.add(cursorId);
    const parentId = state.parentBlockOf.get(cursorId);
    if (!parentId) break;
    cursorId = parentId;
  }
  return state.blocksById.get(cursorId);
}

function resolveSlotEndpoint(
  rawId: string,
  state: DcpRuntimeState,
): { ok: true; alias: string; slotIdx: number } | { ok: false; error: string } {
  const alias = normalizeAlias(rawId);

  if (alias.startsWith("m")) {
    const entryId = state.msgAliasToId.get(alias);
    if (!entryId) {
      return {
        ok: false,
        error: `"${rawId}" (normalized: "${alias}") is an unknown/hallucinated ID in current branch`,
      };
    }
    const chain = state.entryToBlockChain.get(entryId);
    if (chain && chain.length > 0) {
      const topBlock = chain[chain.length - 1];
      return {
        ok: false,
        error: `"${alias}" is already covered by top-level block #${topBlock.alias}`,
      };
    }
    const slotIdx = state.timelineSlots.findIndex(
      (s) => s.kind === "message" && s.entryId === entryId,
    );
    if (slotIdx === -1) {
      return {
        ok: false,
        error: `"${alias}" is not present in the active timeline`,
      };
    }
    return { ok: true, alias, slotIdx };
  }

  if (alias.startsWith("b")) {
    const blockId = state.blockAliasToId.get(alias);
    if (!blockId) {
      return {
        ok: false,
        error: `"${rawId}" (normalized: "${alias}") is an unknown/hallucinated block ID in current branch`,
      };
    }
    if (state.parentBlockOf.has(blockId)) {
      const topBlock = getTopAncestor(blockId, state);
      return {
        ok: false,
        error: `"${alias}" has already been subsumed by top-level ancestor block #${topBlock?.alias ?? "unknown"}`,
      };
    }
    const slotIdx = state.timelineSlots.findIndex(
      (s) => s.kind === "block" && s.blockId === blockId,
    );
    if (slotIdx === -1) {
      return {
        ok: false,
        error: `"${alias}" is not an active top-level block`,
      };
    }
    return { ok: true, alias, slotIdx };
  }

  return {
    ok: false,
    error: `"${rawId}" is an unknown/hallucinated ID (expected active message marker like "m5" or top-level block like "b1")`,
  };
}

function collectRangeMsgIndices(
  state: DcpRuntimeState,
  startSlotIdx: number,
  endSlotIdx: number,
): number[] {
  const indices = new Set<number>();
  for (let s = startSlotIdx; s <= endSlotIdx; s++) {
    const slot = state.timelineSlots[s];
    if (slot.kind === "message") {
      indices.add(slot.msgIdx);
    } else {
      const leafIds = state.blockToLeafEntryIds.get(slot.blockId) ?? [];
      for (const entryId of leafIds) {
        const idx = state.msgIdToIndex.get(entryId);
        if (idx !== undefined) indices.add(idx);
      }
    }
  }
  return Array.from(indices).sort((a, b) => a - b);
}

function findSlotIndexContainingMsgIdx(state: DcpRuntimeState, msgIdx: number): number {
  for (let s = 0; s < state.timelineSlots.length; s++) {
    const slot = state.timelineSlots[s];
    if (slot.kind === "message" && slot.msgIdx === msgIdx) return s;
    if (slot.kind === "block" && msgIdx >= slot.startMsgIdx && msgIdx <= slot.endMsgIdx) {
      const leafIds = state.blockToLeafEntryIds.get(slot.blockId) ?? [];
      const targetEntryId = state.orderedMessages[msgIdx]?.entryId;
      if (targetEntryId && leafIds.includes(targetEntryId)) return s;
    }
  }
  return -1;
}

function checkToolCallPairing(
  state: DcpRuntimeState,
  pairing: ToolPairingIndex,
  startSlotIdx: number,
  endSlotIdx: number,
  activeTurnStartSlotIdx: number,
):
  | {
      ok: true;
    }
  | {
      ok: false;
      reasons: string[];
      alignedSuggestion?: { startId: string; endId: string; reason: string };
      alignedStartSlotIdx?: number;
      alignedEndSlotIdx?: number;
    } {
  const coveredList = collectRangeMsgIndices(state, startSlotIdx, endSlotIdx);
  const coveredSet = new Set<number>(coveredList);
  const reasons: string[] = [];

  let neededMinSlot = startSlotIdx;
  let neededMaxSlot = endSlotIdx;

  for (const msgIdx of coveredList) {
    const node = state.orderedMessages[msgIdx];
    if (!node) continue;

    if (node.role === "assistant") {
      const callIds = pairing.assistantMsgToToolCallIds.get(msgIdx) ?? [];
      for (const callId of callIds) {
        const resultIndices = pairing.toolCallToResultMsgIndices.get(callId) ?? [];
        for (const resIdx of resultIndices) {
          if (!coveredSet.has(resIdx)) {
            const resNode = state.orderedMessages[resIdx];
            reasons.push(
              `${node.alias} contains a toolCall whose matching toolResult (${resNode?.alias ?? "unknown"}) lies outside the selected range`,
            );
            const resSlot = findSlotIndexContainingMsgIdx(state, resIdx);
            if (resSlot !== -1 && resSlot > neededMaxSlot) {
              neededMaxSlot = resSlot;
            }
          }
        }
      }
    } else if (node.message.role === "toolResult" && typeof node.message.toolCallId === "string") {
      const callIdx = pairing.toolCallToAssistantMsgIdx.get(node.message.toolCallId);
      if (callIdx !== undefined && !coveredSet.has(callIdx)) {
        const callNode = state.orderedMessages[callIdx];
        reasons.push(
          `${node.alias} is a toolResult whose initiating assistant toolCall (${callNode?.alias ?? "unknown"}) lies before the selected range`,
        );
        const callSlot = findSlotIndexContainingMsgIdx(state, callIdx);
        if (callSlot !== -1 && callSlot < neededMinSlot) {
          neededMinSlot = callSlot;
        }
      }
    }
  }

  if (reasons.length === 0) {
    return { ok: true };
  }

  // Iteratively close any transitive pairing dependencies outward
  let alignedStart = neededMinSlot;
  let alignedEnd = neededMaxSlot;
  let converged = false;
  for (let iter = 0; iter < 10; iter++) {
    if (alignedEnd >= activeTurnStartSlotIdx || alignedStart < 0) break;
    const expanded = collectRangeMsgIndices(state, alignedStart, alignedEnd);
    const expandedSet = new Set<number>(expanded);
    let nextStart = alignedStart;
    let nextEnd = alignedEnd;

    for (const msgIdx of expanded) {
      const node = state.orderedMessages[msgIdx];
      if (!node) continue;
      if (node.role === "assistant") {
        for (const callId of pairing.assistantMsgToToolCallIds.get(msgIdx) ?? []) {
          for (const resIdx of pairing.toolCallToResultMsgIndices.get(callId) ?? []) {
            if (!expandedSet.has(resIdx)) {
              const s = findSlotIndexContainingMsgIdx(state, resIdx);
              if (s !== -1 && s > nextEnd) nextEnd = s;
            }
          }
        }
      } else if (
        node.message.role === "toolResult" &&
        typeof node.message.toolCallId === "string"
      ) {
        const callIdx = pairing.toolCallToAssistantMsgIdx.get(node.message.toolCallId);
        if (callIdx !== undefined && !expandedSet.has(callIdx)) {
          const s = findSlotIndexContainingMsgIdx(state, callIdx);
          if (s !== -1 && s < nextStart) nextStart = s;
        }
      }
    }

    if (nextStart === alignedStart && nextEnd === alignedEnd) {
      converged = true;
      break;
    }
    alignedStart = nextStart;
    alignedEnd = nextEnd;
  }

  let alignedSuggestion: { startId: string; endId: string; reason: string } | undefined;
  if (
    converged &&
    alignedStart >= 0 &&
    alignedEnd < activeTurnStartSlotIdx &&
    alignedStart <= alignedEnd
  ) {
    const startSlot = state.timelineSlots[alignedStart];
    const endSlot = state.timelineSlots[alignedEnd];
    if (startSlot && endSlot) {
      alignedSuggestion = {
        startId: startSlot.alias,
        endId: endSlot.alias,
        reason: `Aligned range to keep toolCall/toolResult pairs intact`,
      };
    }
  }

  return {
    ok: false,
    reasons,
    alignedSuggestion,
    ...(alignedSuggestion
      ? { alignedStartSlotIdx: alignedStart, alignedEndSlotIdx: alignedEnd }
      : {}),
  };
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

  const startRes = resolveSlotEndpoint(rawStartId, state);
  const endRes = resolveSlotEndpoint(rawEndId, state);

  const errors: string[] = [];
  if (!startRes.ok) errors.push(startRes.error);
  if (!endRes.ok) errors.push(endRes.error);
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const startSlotIdx = (startRes as { ok: true; alias: string; slotIdx: number }).slotIdx;
  const endSlotIdx = (endRes as { ok: true; alias: string; slotIdx: number }).slotIdx;
  const startAlias = (startRes as { ok: true; alias: string; slotIdx: number }).alias;
  const endAlias = (endRes as { ok: true; alias: string; slotIdx: number }).alias;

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
  if (endSlotIdx >= activeTurnStartSlotIdx || startSlotIdx >= activeTurnStartSlotIdx) {
    return {
      ok: false,
      errors: [
        `Cannot compress the currently executing compress turn (range "${startAlias}..${endAlias}" overlaps active turn starting at slot ${
          state.timelineSlots[activeTurnStartSlotIdx]?.alias ?? "tail"
        })`,
      ],
    };
  }

  // Rule 6: ToolCall / ToolResult atomic pairing protection
  let finalEndSlotIdx = endSlotIdx;
  let finalEndAlias = endAlias;
  let autoExpandedEnd: AutoExpandedEndInfo | undefined;

  const pairing = buildToolPairingIndex(state);
  const pairCheck = checkToolCallPairing(
    state,
    pairing,
    startSlotIdx,
    endSlotIdx,
    activeTurnStartSlotIdx,
  );
  if (!pairCheck.ok) {
    const canAutoExpandEnd =
      options.autoCloseToolPairs === true &&
      pairCheck.alignedStartSlotIdx === startSlotIdx &&
      pairCheck.alignedEndSlotIdx !== undefined &&
      pairCheck.alignedEndSlotIdx > endSlotIdx &&
      pairCheck.alignedEndSlotIdx < activeTurnStartSlotIdx;

    if (canAutoExpandEnd) {
      const candidateEndSlotIdx = pairCheck.alignedEndSlotIdx!;
      const recheck = checkToolCallPairing(
        state,
        pairing,
        startSlotIdx,
        candidateEndSlotIdx,
        activeTurnStartSlotIdx,
      );
      const candidateEndSlot = state.timelineSlots[candidateEndSlotIdx];
      // Never silently absorb unrelated messages or a previously folded block.
      const extra = state.timelineSlots.slice(endSlotIdx + 1, candidateEndSlotIdx + 1);
      const onlyMatchingResults = extra.every((slot) => {
        if (slot.kind !== "message") return false;
        const message = state.orderedMessages[slot.msgIdx].message;
        return (
          message.role === "toolResult" && pairing.toolCallToAssistantMsgIdx.has(message.toolCallId)
        );
      });
      if (recheck.ok && candidateEndSlot && onlyMatchingResults) {
        finalEndSlotIdx = candidateEndSlotIdx;
        finalEndAlias = candidateEndSlot.alias;
        autoExpandedEnd = {
          requestedEndAlias: endAlias,
          actualEndAlias: finalEndAlias,
          includedAliases: extra.map((s) => s.alias),
        };
      }
    }

    if (!autoExpandedEnd) {
      return {
        ok: false,
        errors: pairCheck.reasons,
        alignedSuggestion: pairCheck.alignedSuggestion,
      };
    }
  }

  const slots = state.timelineSlots.slice(startSlotIdx, finalEndSlotIdx + 1);
  const coveredMsgIndices = collectRangeMsgIndices(state, startSlotIdx, finalEndSlotIdx);
  const coveredEntryIds = coveredMsgIndices.map((idx) => state.orderedMessages[idx].entryId);

  let maxChildDepth = -1;
  for (const slot of slots) {
    if (slot.kind === "block") {
      const block = state.blocksById.get(slot.blockId);
      if (block && block.depth > maxChildDepth) {
        maxChildDepth = block.depth;
      }
    }
  }

  let estimatedOriginalChars = 0;
  for (const idx of coveredMsgIndices) {
    estimatedOriginalChars += state.orderedMessages[idx].textLength;
  }

  return {
    ok: true,
    startAlias,
    endAlias: finalEndAlias,
    startSlotIdx,
    endSlotIdx: finalEndSlotIdx,
    slots,
    coveredMsgIndices,
    coveredEntryIds,
    maxChildDepth,
    estimatedOriginalChars,
    ...(autoExpandedEnd ? { autoExpandedEnd } : {}),
  };
}
