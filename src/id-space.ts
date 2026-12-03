import type { DcpRuntimeState, HydratedDcpBlock, TimelineSlot } from "./types.ts";
import { estimateTokensFromChars, formatTokenCount } from "./tokens.ts";
import {
  findActiveTurnStartSlotIdx,
  validateCompressRange,
  type ValidationOptions,
} from "./validator.ts";

export interface CompressPreset {
  label: string;
  startId: string;
  endId: string;
  detail: string;
}

export interface IdSpaceRenderOptions extends ValidationOptions {
  /** Whether to include detailed block priority in top-level block list (true on success, compact on error) */
  includePriority?: boolean;
  /**
   * Heading line. Defaults to the `compress` tool's authoritative wording; pressure reminders
   * pass `"--- Current ID Space ---"` since the same snapshot is advisory there, not a contract.
   */
  heading?: string;
}

/** Lightweight, token-free sizing of the current ID space. */
export interface IdSpaceMetrics {
  /** Number of top-level (timeline) compression blocks. */
  topBlockCount: number;
  /** Number of uncompressed messages still rendered in the timeline. */
  activeMessageCount: number;
  /** Sum of `textLength` across every active message. */
  activeTotalChars: number;
  /** Token estimate of `activeTotalChars`. */
  activeEstimatedTokens: number;
  /** Active messages inside the safe compressible prefix (before the active turn). */
  compressibleActiveCount: number;
  /** Character total of those safe-prefix active messages. */
  compressibleActiveChars: number;
  /** Token estimate of `compressibleActiveChars` — what the net-yield gate compares against. */
  compressibleActiveTokens: number;
}

export interface ActiveRange {
  startAlias: string;
  endAlias: string;
  count: number;
  /** Sum of `textLength` over every message in this contiguous active run. */
  totalChars: number;
}

function rangeChars(state: DcpRuntimeState, slot: TimelineSlot): number {
  return slot.kind === "message" ? (state.orderedMessages[slot.msgIdx]?.textLength ?? 0) : 0;
}

function collapseActiveRanges(slots: TimelineSlot[], state: DcpRuntimeState): ActiveRange[] {
  const ranges: ActiveRange[] = [];
  let runStart: TimelineSlot | null = null;
  let runEnd: TimelineSlot | null = null;
  let runCount = 0;
  let runChars = 0;

  const flush = () => {
    if (runStart && runEnd) {
      ranges.push({
        startAlias: runStart.alias,
        endAlias: runEnd.alias,
        count: runCount,
        totalChars: runChars,
      });
    }
    runStart = null;
    runEnd = null;
    runCount = 0;
    runChars = 0;
  };

  for (const slot of slots) {
    if (slot.kind === "message") {
      if (!runStart) runStart = slot;
      runEnd = slot;
      runCount++;
      runChars += rangeChars(state, slot);
    } else {
      flush();
    }
  }
  flush();
  return ranges;
}

/**
 * Lightweight ID-space size metrics shared by the pressure gate and the snapshot renderer.
 * Reuses `BranchMessageNode.textLength`, so no message body is re-scanned.
 */
export function computeIdSpaceMetrics(
  state: DcpRuntimeState,
  options: ValidationOptions = {}
): IdSpaceMetrics {
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ??
    findActiveTurnStartSlotIdx(state, options.currentToolCallId);

  let topBlockCount = 0;
  let activeMessageCount = 0;
  let activeTotalChars = 0;
  let compressibleActiveCount = 0;
  let compressibleActiveChars = 0;

  for (let slotIdx = 0; slotIdx < state.timelineSlots.length; slotIdx++) {
    const slot = state.timelineSlots[slotIdx];
    if (slot.kind === "block") {
      topBlockCount++;
      continue;
    }
    const chars = rangeChars(state, slot);
    activeMessageCount++;
    activeTotalChars += chars;
    // Only the safe prefix (before the active turn) can be folded right now
    if (slotIdx < activeTurnStartSlotIdx) {
      compressibleActiveCount++;
      compressibleActiveChars += chars;
    }
  }

  return {
    topBlockCount,
    activeMessageCount,
    activeTotalChars,
    activeEstimatedTokens: estimateTokensFromChars(activeTotalChars),
    compressibleActiveCount,
    compressibleActiveChars,
    compressibleActiveTokens: estimateTokensFromChars(compressibleActiveChars),
  };
}

/**
 * Collapses timelineSlots into a compact single-line timeline:
 *   "[b1] -> [b2] -> [m19..m34]"
 */
export function formatCompactTimeline(slots: TimelineSlot[]): string {
  if (slots.length === 0) return "(empty)";

  const tokens: string[] = [];
  let runStart: string | null = null;
  let runEnd: string | null = null;

  const flushRun = () => {
    if (runStart && runEnd) {
      tokens.push(runStart === runEnd ? `[${runStart}]` : `[${runStart}..${runEnd}]`);
    }
    runStart = null;
    runEnd = null;
  };

  for (const slot of slots) {
    if (slot.kind === "block") {
      flushRun();
      tokens.push(`[${slot.alias}]`);
    } else {
      if (!runStart) runStart = slot.alias;
      runEnd = slot.alias;
    }
  }
  flushRun();
  return tokens.join(" -> ");
}

function findLatestUserSlotIdx(state: DcpRuntimeState, limitExclusive: number): number {
  for (let i = Math.min(limitExclusive, state.timelineSlots.length) - 1; i >= 0; i--) {
    const slot = state.timelineSlots[i];
    if (slot.kind === "message") {
      const node = state.orderedMessages[slot.msgIdx];
      if (node?.role === "user") return i;
    }
  }
  return -1;
}

/**
 * Steps backward from `candidateEndSlotIdx` until `[startSlotIdx..endSlotIdx]` passes full validation
 * (including ToolCall/ToolResult atomic pairing). Returns -1 if no valid end slot exists.
 */
function findValidClosedEndSlot(
  state: DcpRuntimeState,
  startSlotIdx: number,
  candidateEndSlotIdx: number,
  activeTurnStartSlotIdx: number
): number {
  const startSlot = state.timelineSlots[startSlotIdx];
  if (!startSlot) return -1;

  for (let endIdx = Math.min(candidateEndSlotIdx, activeTurnStartSlotIdx - 1); endIdx >= startSlotIdx; endIdx--) {
    const endSlot = state.timelineSlots[endIdx];
    if (!endSlot) continue;
    const check = validateCompressRange(state, startSlot.alias, endSlot.alias, {
      activeTurnStartSlotIdx,
    });
    if (check.ok) {
      return endIdx;
    }
  }
  return -1;
}

/**
 * Generates ready-to-use, 100% pre-validated retry presets when compress fails.
 * Every emitted preset is guaranteed to pass validateCompressRange().
 */
export function generateValidPresets(
  state: DcpRuntimeState,
  options: ValidationOptions = {},
  alignedSuggestion?: { startId: string; endId: string; reason: string }
): CompressPreset[] {
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ??
    findActiveTurnStartSlotIdx(state, options.currentToolCallId);

  const safeSlots = state.timelineSlots.slice(0, activeTurnStartSlotIdx);
  if (safeSlots.length === 0) return [];

  const presets: CompressPreset[] = [];
  const seenKeys = new Set<string>();

  const tryAddPreset = (label: string, startId: string, endId: string, detail: string) => {
    const key = `${startId}..${endId}`;
    if (seenKeys.has(key)) return;
    const check = validateCompressRange(state, startId, endId, { activeTurnStartSlotIdx });
    if (!check.ok) return;
    seenKeys.add(key);
    presets.push({ label, startId, endId, detail });
  };

  // Optional Priority 0: Exact outward-aligned boundary when a toolCall/toolResult pair was torn
  if (alignedSuggestion) {
    tryAddPreset(
      "Aligned boundary (closes toolCall/toolResult pair)",
      alignedSuggestion.startId,
      alignedSuggestion.endId,
      alignedSuggestion.reason
    );
  }

  const firstSlotIdx = 0;
  const firstSlot = safeSlots[firstSlotIdx];
  const latestUserSlotIdx = findLatestUserSlotIdx(state, activeTurnStartSlotIdx);
  const firstActiveMsgSlotIdx = safeSlots.findIndex((s) => s.kind === "message");

  // Top-level blocks within safe prefix
  const topBlockIndices: number[] = [];
  for (let i = 0; i < safeSlots.length; i++) {
    if (safeSlots[i].kind === "block") topBlockIndices.push(i);
  }

  // Anchor: lastBeforeUserSlot (closed before latest user message)
  let lastBeforeUserSlotIdx = -1;
  if (latestUserSlotIdx > 0) {
    lastBeforeUserSlotIdx = findValidClosedEndSlot(
      state,
      firstSlotIdx,
      latestUserSlotIdx - 1,
      activeTurnStartSlotIdx
    );
  }

  // Preset 1: Full history before latest user msg
  if (lastBeforeUserSlotIdx >= firstSlotIdx) {
    const endSlot = safeSlots[lastBeforeUserSlotIdx];
    const slice = safeSlots.slice(firstSlotIdx, lastBeforeUserSlotIdx + 1);
    const blocks = slice.filter((s) => s.kind === "block").map((s) => s.alias);
    const activeCount = slice.filter((s) => s.kind === "message").length;
    const detail =
      blocks.length > 0
        ? `merges ${blocks.join(", ")} + ${activeCount} active msg(s)`
        : `${activeCount} msg(s)`;
    tryAddPreset("Full history before latest user msg", firstSlot.alias, endSlot.alias, detail);
  }

  // Preset 2: Uncompressed active messages before latest user msg (keeps existing top-level blocks)
  if (
    topBlockIndices.length > 0 &&
    firstActiveMsgSlotIdx !== -1 &&
    firstActiveMsgSlotIdx !== firstSlotIdx &&
    latestUserSlotIdx > firstActiveMsgSlotIdx
  ) {
    const closedEnd = findValidClosedEndSlot(
      state,
      firstActiveMsgSlotIdx,
      latestUserSlotIdx - 1,
      activeTurnStartSlotIdx
    );
    if (closedEnd >= firstActiveMsgSlotIdx) {
      const startSlot = safeSlots[firstActiveMsgSlotIdx];
      const endSlot = safeSlots[closedEnd];
      const count = closedEnd - firstActiveMsgSlotIdx + 1;
      const keptBlocks =
        topBlockIndices.length === 1
          ? safeSlots[topBlockIndices[0]].alias
          : `${safeSlots[topBlockIndices[0]].alias}..${safeSlots[topBlockIndices[topBlockIndices.length - 1]].alias}`;
      tryAddPreset(
        "Uncompressed before latest user msg",
        startSlot.alias,
        endSlot.alias,
        `${count} msg(s), keeps ${keptBlocks}`
      );
    }
  }

  // Preset 3: All uncompressed up to safe tail
  if (firstActiveMsgSlotIdx !== -1) {
    const lastSafeEnd = findValidClosedEndSlot(
      state,
      firstActiveMsgSlotIdx,
      safeSlots.length - 1,
      activeTurnStartSlotIdx
    );
    if (lastSafeEnd >= firstActiveMsgSlotIdx && lastSafeEnd > lastBeforeUserSlotIdx) {
      const startSlot = safeSlots[firstActiveMsgSlotIdx];
      const endSlot = safeSlots[lastSafeEnd];
      const msgCount = safeSlots
        .slice(firstActiveMsgSlotIdx, lastSafeEnd + 1)
        .filter((s) => s.kind === "message").length;
      tryAddPreset(
        "All uncompressed up to safe tail",
        startSlot.alias,
        endSlot.alias,
        `${msgCount} active msg(s)`
      );
    }
  }

  // Preset 4: Merge existing top-level blocks only (hierarchical elevation)
  if (topBlockIndices.length >= 2) {
    const firstBlkSlot = safeSlots[topBlockIndices[0]];
    const lastBlkSlot = safeSlots[topBlockIndices[topBlockIndices.length - 1]];
    let maxDepth = 0;
    for (const idx of topBlockIndices) {
      const slot = safeSlots[idx];
      if (slot.kind === "block") {
        const blk = state.blocksById.get(slot.blockId);
        if (blk && blk.depth > maxDepth) maxDepth = blk.depth;
      }
    }
    tryAddPreset(
      "Merge existing blocks only",
      firstBlkSlot.alias,
      lastBlkSlot.alias,
      `condenses ${topBlockIndices.length} blocks -> depth:${maxDepth + 1}`
    );
  }

  return presets;
}

/**
 * Renders the compact SSOT Valid ID Space snapshot (~80-150 tokens).
 */
export function renderIdSpaceSnapshot(
  state: DcpRuntimeState,
  options: IdSpaceRenderOptions = {}
): string {
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ??
    findActiveTurnStartSlotIdx(state, options.currentToolCallId);
  const includePriority = options.includePriority ?? true;

  const lines: string[] = [options.heading ?? "--- Valid ID Space (SSOT) ---"];
  lines.push(`Timeline: ${formatCompactTimeline(state.timelineSlots)}`);

  const topBlocks: HydratedDcpBlock[] = [];
  for (const slot of state.timelineSlots) {
    if (slot.kind === "block") {
      const blk = state.blocksById.get(slot.blockId);
      if (blk) topBlocks.push(blk);
    }
  }

  if (topBlocks.length === 0) {
    lines.push("Top-level blocks: (none)");
  } else {
    lines.push("Top-level blocks:");
    for (const blk of topBlocks) {
      const meta = includePriority
        ? `depth:${blk.depth}, ${blk.coveredMessageCount} msgs, p:${blk.priority}`
        : `depth:${blk.depth}, ${blk.coveredMessageCount} msgs`;
      lines.push(`- ${blk.alias} (${meta}): ${blk.title}`);
    }
  }

  const activeRanges = collapseActiveRanges(state.timelineSlots, state);
  if (activeRanges.length === 0) {
    lines.push("Active uncompressed ranges: (none)");
  } else {
    const totalActive = activeRanges.reduce((sum, r) => sum + r.count, 0);
    const totalChars = activeRanges.reduce((sum, r) => sum + r.totalChars, 0);
    const rangeStr = activeRanges
      .map((r) => (r.startAlias === r.endAlias ? r.startAlias : `${r.startAlias}..${r.endAlias}`))
      .join(", ");
    lines.push(
      `Active uncompressed ranges: ${rangeStr} (${totalActive} msgs, ~${formatTokenCount(
        estimateTokensFromChars(totalChars)
      )} tokens)`
    );
  }

  const latestUserSlotIdx = findLatestUserSlotIdx(state, activeTurnStartSlotIdx);
  if (latestUserSlotIdx !== -1) {
    const latestUserSlot = state.timelineSlots[latestUserSlotIdx];
    lines.push(`- Latest user message: ${latestUserSlot.alias}`);

    const firstActiveBeforeUser = state.timelineSlots
      .slice(0, latestUserSlotIdx)
      .findIndex((s) => s.kind === "message");
    if (firstActiveBeforeUser !== -1) {
      const closedEnd = findValidClosedEndSlot(
        state,
        firstActiveBeforeUser,
        latestUserSlotIdx - 1,
        activeTurnStartSlotIdx
      );
      if (closedEnd >= firstActiveBeforeUser) {
        const sAlias = state.timelineSlots[firstActiveBeforeUser].alias;
        const eAlias = state.timelineSlots[closedEnd].alias;
        lines.push(
          `- Compressible before latest user msg: ${sAlias === eAlias ? sAlias : `${sAlias}..${eAlias}`}`
        );
      }
    }
  }

  return lines.join("\n");
}

export function formatCompressSuccessResponse(
  state: DcpRuntimeState,
  newBlock: HydratedDcpBlock,
  startAlias: string,
  endAlias: string,
  options: ValidationOptions = {}
): string {
  const savedLabel = formatTokenCount(estimateTokensFromChars(newBlock.estimatedSavedChars));
  const rangeLabel = startAlias === endAlias ? startAlias : `${startAlias}..${endAlias}`;
  const header = `[DCP] Compressed (${rangeLabel}) -> new block #${newBlock.alias} (${JSON.stringify(
    newBlock.title
  )}, depth: ${newBlock.depth}, ${newBlock.coveredMessageCount} msgs, saved ~${savedLabel} tokens).`;

  const ssot = renderIdSpaceSnapshot(state, { ...options, includePriority: true });
  return `${header}\n\n${ssot}`;
}

export function formatCompressErrorResponse(
  state: DcpRuntimeState,
  errors: string[],
  options: ValidationOptions = {},
  alignedSuggestion?: { startId: string; endId: string; reason: string }
): string {
  const header = `[DCP Error] Invalid range: ${errors.join("; ")}.`;
  const ssot = renderIdSpaceSnapshot(state, { ...options, includePriority: false });
  const presets = generateValidPresets(state, options, alignedSuggestion);

  if (presets.length === 0) {
    return `${header}\n\n${ssot}\n\n(No compressible range is currently available before the active turn.)`;
  }

  const presetLines = ["--- Ready-to-Use Valid Presets (pick one to retry) ---"];
  presets.forEach((p, idx) => {
    presetLines.push(
      `${idx + 1}. [${p.label}] startId="${p.startId}", endId="${p.endId}" (${p.detail})`
    );
  });

  return `${header}\n\n${ssot}\n\n${presetLines.join("\n")}`;
}
