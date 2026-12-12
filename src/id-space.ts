import type { DcpRuntimeState, HydratedDcpBlock, TimelineSlot } from "./types.ts";
import { estimateTokensFromChars, formatTokenCount } from "./tokens.ts";
import { isHumanUserMessage } from "./tree-store.ts";
import {
  findActiveTurnStartSlotIdx,
  validateCompressRange,
  type AutoExpandedEndInfo,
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
  /**
   * Minimum share (>0 to 100%) of safe compressible volume for a merge recommendation.
   * Requires at least two safe blocks. Defaults to 50.
   */
  blockMergeDominancePercent?: number;
  /** Minimum size for the before-latest-user hint. */
  minCompressibleTokens?: number;
  /** Optional auto-expansion details to surface in `formatCompressSuccessResponse`. */
  autoExpandedEnd?: AutoExpandedEndInfo;
}

/** Lightweight, token-free sizing of the current ID space. */
export interface IdSpaceMetrics {
  /** Number of top-level (timeline) compression blocks. */
  topBlockCount: number;
  /** Number of top-level blocks inside the safe compressible prefix. */
  safeTopBlockCount: number;
  /** Estimated character footprint of top-level block summaries inside the safe prefix. */
  safeTopBlockChars: number;
  /** Estimated token footprint of top-level block summaries inside the safe prefix. */
  safeTopBlockTokens: number;
  /** Percentage (0-100) of safe compressible tokens occupied by top-level blocks. */
  blockSharePercent: number;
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

export function estimateBlockSummaryChars(
  block: Pick<HydratedDcpBlock, "title" | "summary">,
): number {
  return block.title.length + block.summary.length + 64;
}

export function shouldRecommendBlockMerge(
  metrics: Pick<IdSpaceMetrics, "safeTopBlockCount" | "blockSharePercent">,
  blockMergeDominancePercent = 50,
): boolean {
  return metrics.safeTopBlockCount >= 2 && metrics.blockSharePercent >= blockMergeDominancePercent;
}

/**
 * Lightweight ID-space size metrics shared by the pressure gate and the snapshot renderer.
 * Reuses `BranchMessageNode.textLength`, so no message body is re-scanned.
 */
export function computeIdSpaceMetrics(
  state: DcpRuntimeState,
  options: ValidationOptions = {},
): IdSpaceMetrics {
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ?? findActiveTurnStartSlotIdx(state, options.currentToolCallId);

  let topBlockCount = 0;
  let safeTopBlockCount = 0;
  let safeTopBlockChars = 0;
  let activeMessageCount = 0;
  let activeTotalChars = 0;
  let compressibleActiveCount = 0;
  let compressibleActiveChars = 0;

  for (let slotIdx = 0; slotIdx < state.timelineSlots.length; slotIdx++) {
    const slot = state.timelineSlots[slotIdx];
    if (slot.kind === "block") {
      topBlockCount++;
      if (slotIdx < activeTurnStartSlotIdx) {
        safeTopBlockCount++;
        const block = state.blocksById.get(slot.blockId);
        if (block) safeTopBlockChars += estimateBlockSummaryChars(block);
      }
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

  const safeTopBlockTokens = estimateTokensFromChars(safeTopBlockChars);
  const compressibleActiveTokens = estimateTokensFromChars(compressibleActiveChars);
  const totalCompressibleTokens = safeTopBlockTokens + compressibleActiveTokens;
  const blockSharePercent =
    totalCompressibleTokens > 0 ? (safeTopBlockTokens / totalCompressibleTokens) * 100 : 0;

  return {
    topBlockCount,
    safeTopBlockCount,
    safeTopBlockChars,
    safeTopBlockTokens,
    blockSharePercent,
    activeMessageCount,
    activeTotalChars,
    activeEstimatedTokens: estimateTokensFromChars(activeTotalChars),
    compressibleActiveCount,
    compressibleActiveChars,
    compressibleActiveTokens,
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
      if (isHumanUserMessage(state, node)) return i;
    }
  }
  return -1;
}

function collectHumanUserAliases(state: DcpRuntimeState, limitExclusive: number): string[] {
  const aliases: string[] = [];
  const end = Math.min(limitExclusive, state.timelineSlots.length);
  for (let i = 0; i < end; i++) {
    const slot = state.timelineSlots[i];
    if (slot.kind === "message") {
      const node = state.orderedMessages[slot.msgIdx];
      if (isHumanUserMessage(state, node)) aliases.push(slot.alias);
    }
  }
  return aliases;
}

function formatAliasList(aliases: string[]): string {
  if (aliases.length <= 6) return aliases.join(", ");
  return `${aliases[0]}, ..., ${aliases.slice(-5).join(", ")}`;
}

function sumSlotChars(state: DcpRuntimeState, startSlotIdx: number, endSlotIdx: number): number {
  let chars = 0;
  for (let i = startSlotIdx; i <= endSlotIdx; i++) {
    const slot = state.timelineSlots[i];
    if (!slot) continue;
    if (slot.kind === "message") {
      chars += rangeChars(state, slot);
    } else {
      const blk = state.blocksById.get(slot.blockId);
      if (blk) chars += estimateBlockSummaryChars(blk);
    }
  }
  return chars;
}

/**
 * Finds the trailing contiguous uncompressed active range inside the safe prefix
 * (starting strictly after the last top-level block so `b1` is never dragged in)
 * and closed at a valid `toolCall`/`toolResult` boundary.
 */
function findSafeActiveTailRange(
  state: DcpRuntimeState,
  activeTurnStartSlotIdx: number,
): {
  startSlotIdx: number;
  endSlotIdx: number;
  startAlias: string;
  endAlias: string;
  count: number;
  tokens: number;
} | null {
  const safeSlots = state.timelineSlots.slice(0, activeTurnStartSlotIdx);
  if (safeSlots.length === 0) return null;

  let lastBlockIdx = -1;
  for (let i = safeSlots.length - 1; i >= 0; i--) {
    if (safeSlots[i].kind === "block") {
      lastBlockIdx = i;
      break;
    }
  }
  const startSlotIdx = lastBlockIdx + 1;
  if (startSlotIdx >= safeSlots.length) return null;

  const endSlotIdx = findValidClosedEndSlot(
    state,
    startSlotIdx,
    safeSlots.length - 1,
    activeTurnStartSlotIdx,
  );
  if (endSlotIdx < startSlotIdx) return null;

  const chars = sumSlotChars(state, startSlotIdx, endSlotIdx);
  return {
    startSlotIdx,
    endSlotIdx,
    startAlias: safeSlots[startSlotIdx].alias,
    endAlias: safeSlots[endSlotIdx].alias,
    count: endSlotIdx - startSlotIdx + 1,
    tokens: estimateTokensFromChars(chars),
  };
}

/**
 * Steps backward from `candidateEndSlotIdx` until `[startSlotIdx..endSlotIdx]` passes full validation
 * (including ToolCall/ToolResult atomic pairing). Returns -1 if no valid end slot exists.
 */
function findValidClosedEndSlot(
  state: DcpRuntimeState,
  startSlotIdx: number,
  candidateEndSlotIdx: number,
  activeTurnStartSlotIdx: number,
): number {
  const startSlot = state.timelineSlots[startSlotIdx];
  if (!startSlot) return -1;

  for (
    let endIdx = Math.min(candidateEndSlotIdx, activeTurnStartSlotIdx - 1);
    endIdx >= startSlotIdx;
    endIdx--
  ) {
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
  options: IdSpaceRenderOptions = {},
  alignedSuggestion?: { startId: string; endId: string; reason: string },
): CompressPreset[] {
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ?? findActiveTurnStartSlotIdx(state, options.currentToolCallId);

  const safeSlots = state.timelineSlots.slice(0, activeTurnStartSlotIdx);
  if (safeSlots.length === 0) return [];

  const metrics = computeIdSpaceMetrics(state, { activeTurnStartSlotIdx });
  const recommendBlockMerge = shouldRecommendBlockMerge(
    metrics,
    options.blockMergeDominancePercent,
  );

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
      alignedSuggestion.reason,
    );
  }

  const firstSlotIdx = 0;
  const firstSlot = safeSlots[firstSlotIdx];
  const latestUserSlotIdx = findLatestUserSlotIdx(state, activeTurnStartSlotIdx);

  // Top-level blocks within safe prefix
  const topBlockIndices: number[] = [];
  for (let i = 0; i < safeSlots.length; i++) {
    if (safeSlots[i].kind === "block") topBlockIndices.push(i);
  }

  const addBlockMergePreset = () => {
    if (topBlockIndices.length < 2) return;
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
      topBlockIndices.at(-1)! - topBlockIndices[0] + 1 === topBlockIndices.length
        ? "Merge existing blocks only"
        : "Merge blocks and intervening messages",
      firstBlkSlot.alias,
      lastBlkSlot.alias,
      `condenses ${topBlockIndices.length} blocks (~${formatTokenCount(
        metrics.safeTopBlockTokens,
      )} tokens, ${Math.round(metrics.blockSharePercent)}%) -> depth:${maxDepth + 1}`,
    );
  };

  // When top-level blocks dominate, surface block consolidation first
  if (recommendBlockMerge) {
    addBlockMergePreset();
  }

  // Active messages before latest human user msg (after the last block before that user msg)
  if (latestUserSlotIdx > 0) {
    let lastBlockBeforeUser = -1;
    for (let i = latestUserSlotIdx - 1; i >= 0; i--) {
      if (safeSlots[i].kind === "block") {
        lastBlockBeforeUser = i;
        break;
      }
    }
    const activeStartBeforeUser = lastBlockBeforeUser + 1;
    if (activeStartBeforeUser < latestUserSlotIdx) {
      const closedEnd = findValidClosedEndSlot(
        state,
        activeStartBeforeUser,
        latestUserSlotIdx - 1,
        activeTurnStartSlotIdx,
      );
      if (closedEnd >= activeStartBeforeUser) {
        const startSlot = safeSlots[activeStartBeforeUser];
        const endSlot = safeSlots[closedEnd];
        const count = closedEnd - activeStartBeforeUser + 1;
        const tokens = estimateTokensFromChars(
          sumSlotChars(state, activeStartBeforeUser, closedEnd),
        );
        let keptBlocks = "";
        if (topBlockIndices.length > 0) {
          keptBlocks = `, keeps ${safeSlots[topBlockIndices[0]].alias}`;
          if (topBlockIndices.length > 1)
            keptBlocks += `..${safeSlots[topBlockIndices.at(-1)!].alias}`;
        }
        tryAddPreset(
          "Uncompressed before latest user msg",
          startSlot.alias,
          endSlot.alias,
          `${count} msg(s), ~${formatTokenCount(tokens)} tokens${keptBlocks}`,
        );
      }
    }
  }

  // Trailing uncompressed active run up to safe closed tail (never drags in prior blocks)
  const safeTail = findSafeActiveTailRange(state, activeTurnStartSlotIdx);
  if (safeTail) {
    tryAddPreset(
      "Uncompressed up to safe tail",
      safeTail.startAlias,
      safeTail.endAlias,
      `${safeTail.count} active msg(s), ~${formatTokenCount(safeTail.tokens)} tokens`,
    );
  }

  // With no blocks the uncompressed preset already covers the full prefix.
  if (latestUserSlotIdx > 0 && recommendBlockMerge) {
    const lastBeforeUserSlotIdx = findValidClosedEndSlot(
      state,
      firstSlotIdx,
      latestUserSlotIdx - 1,
      activeTurnStartSlotIdx,
    );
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
  }

  return presets;
}

/**
 * Renders the compact SSOT Valid ID Space snapshot (~80-150 tokens).
 */
export function renderIdSpaceSnapshot(
  state: DcpRuntimeState,
  options: IdSpaceRenderOptions = {},
): string {
  const activeTurnStartSlotIdx =
    options.activeTurnStartSlotIdx ?? findActiveTurnStartSlotIdx(state, options.currentToolCallId);
  const includePriority = options.includePriority ?? true;
  const metrics = computeIdSpaceMetrics(state, { activeTurnStartSlotIdx });
  const recommendBlockMerge = shouldRecommendBlockMerge(
    metrics,
    options.blockMergeDominancePercent,
  );
  const { minCompressibleTokens } = options;

  const lines: string[] = [options.heading ?? "--- Valid ID Space (SSOT) ---"];
  lines.push(`Timeline: ${formatCompactTimeline(state.timelineSlots)}`);

  const topBlocks: HydratedDcpBlock[] = [];
  const safeBlockAliases: string[] = [];
  for (let i = 0; i < state.timelineSlots.length; i++) {
    const slot = state.timelineSlots[i];
    if (slot.kind === "block") {
      const blk = state.blocksById.get(slot.blockId);
      if (blk) {
        topBlocks.push(blk);
        if (i < activeTurnStartSlotIdx) safeBlockAliases.push(blk.alias);
      }
    }
  }

  if (topBlocks.length > 0) {
    const totalBlockTokens = estimateTokensFromChars(
      topBlocks.reduce((sum, blk) => sum + estimateBlockSummaryChars(blk), 0),
    );
    const shareNote =
      metrics.safeTopBlockCount > 0
        ? `, ${Math.round(metrics.blockSharePercent)}% of compressible`
        : "";
    lines.push(
      `Top-level blocks (${topBlocks.length}, ~${formatTokenCount(totalBlockTokens)} tokens${shareNote}):`,
    );
    for (const blk of topBlocks) {
      const blkTokens = formatTokenCount(estimateTokensFromChars(estimateBlockSummaryChars(blk)));
      const meta = includePriority
        ? `depth:${blk.depth}, ${blk.coveredMessageCount} msgs, ~${blkTokens} tok, p:${blk.priority}`
        : `depth:${blk.depth}, ${blk.coveredMessageCount} msgs, ~${blkTokens} tok`;
      lines.push(`- ${blk.alias} (${meta}): ${blk.title}`);
    }
    const first = safeBlockAliases[0];
    const last = safeBlockAliases.at(-1);
    if (recommendBlockMerge && first && last) {
      const candidate = validateCompressRange(state, first, last, { activeTurnStartSlotIdx });
      if (candidate.ok) {
        const mixed = candidate.slots.some((slot) => slot.kind === "message");
        lines.push(
          `- Block merge candidate: ${first}..${last} (${Math.round(metrics.blockSharePercent)}% of compressible context${mixed ? "; includes intervening messages" : ""})`,
        );
      }
    }
  }

  const activeRanges = collapseActiveRanges(state.timelineSlots, state);
  if (activeRanges.length === 0) {
    lines.push("Active uncompressed ranges: (none)");
  } else {
    const totalActive = activeRanges.reduce((sum, r) => sum + r.count, 0);
    const totalChars = activeRanges.reduce((sum, r) => sum + r.totalChars, 0);
    const rangeStr = activeRanges
      .map((r) => {
        const span = r.startAlias === r.endAlias ? r.startAlias : `${r.startAlias}..${r.endAlias}`;
        if (activeRanges.length === 1) return span;
        return `${span} (~${formatTokenCount(estimateTokensFromChars(r.totalChars))} tok)`;
      })
      .join(", ");
    lines.push(
      `Active uncompressed ranges: ${rangeStr} (${totalActive} msgs, ~${formatTokenCount(
        estimateTokensFromChars(totalChars),
      )} tokens)`,
    );
  }

  const humanUserAliases = collectHumanUserAliases(state, state.timelineSlots.length);
  if (humanUserAliases.length > 0) {
    const latestHumanAlias = humanUserAliases[humanUserAliases.length - 1];
    const userLine =
      humanUserAliases.length === 1
        ? `- User messages: ${latestHumanAlias}`
        : `- User messages: ${formatAliasList(humanUserAliases)} (latest: ${latestHumanAlias})`;
    lines.push(userLine);
  }

  let beforeUserRangeKey: string | null = null;
  const latestUserSlotIdx = findLatestUserSlotIdx(state, activeTurnStartSlotIdx);
  if (latestUserSlotIdx > 0) {
    const latestUserAlias = state.timelineSlots[latestUserSlotIdx].alias;
    // Prefer uncompressed active messages after the latest block before the user message,
    // avoiding re-folding an existing `b1` unless blocks dominate.
    let startIdx = 0;
    if (!recommendBlockMerge) {
      for (let i = latestUserSlotIdx - 1; i >= 0; i--) {
        if (state.timelineSlots[i].kind === "block") {
          startIdx = i + 1;
          break;
        }
      }
    }
    if (startIdx < latestUserSlotIdx) {
      const closedEnd = findValidClosedEndSlot(
        state,
        startIdx,
        latestUserSlotIdx - 1,
        activeTurnStartSlotIdx,
      );
      if (closedEnd >= startIdx) {
        const tokens = estimateTokensFromChars(sumSlotChars(state, startIdx, closedEnd));
        if (minCompressibleTokens === undefined || tokens >= minCompressibleTokens) {
          const sAlias = state.timelineSlots[startIdx].alias;
          const eAlias = state.timelineSlots[closedEnd].alias;
          const span = sAlias === eAlias ? sAlias : `${sAlias}..${eAlias}`;
          beforeUserRangeKey = `${sAlias}..${eAlias}`;
          lines.push(
            `- Compressible before latest user (${latestUserAlias}): ${span} (~${formatTokenCount(
              tokens,
            )} tokens)`,
          );
        }
      }
    }
  }

  const safeTail = findSafeActiveTailRange(state, activeTurnStartSlotIdx);
  if (safeTail && `${safeTail.startAlias}..${safeTail.endAlias}` !== beforeUserRangeKey) {
    const span =
      safeTail.startAlias === safeTail.endAlias
        ? safeTail.startAlias
        : `${safeTail.startAlias}..${safeTail.endAlias}`;
    lines.push(
      `- Safe compressible tail: ${span} (~${formatTokenCount(
        safeTail.tokens,
      )} tokens, closed at ${safeTail.endAlias})`,
    );
  }

  return lines.join("\n");
}

export function formatCompressSuccessResponse(
  state: DcpRuntimeState,
  newBlock: HydratedDcpBlock,
  startAlias: string,
  endAlias: string,
  options: IdSpaceRenderOptions = {},
): string {
  const savedLabel = formatTokenCount(estimateTokensFromChars(newBlock.estimatedSavedChars));
  const rangeLabel = startAlias === endAlias ? startAlias : `${startAlias}..${endAlias}`;
  const header = `[DCP] Compressed (${rangeLabel}) -> new block #${newBlock.alias} (${JSON.stringify(
    newBlock.title,
  )}, depth: ${newBlock.depth}, ${newBlock.coveredMessageCount} msgs, saved ~${savedLabel} tokens).`;

  const autoNote = options.autoExpandedEnd
    ? `\nNote: Auto-expanded endId ${options.autoExpandedEnd.requestedEndAlias} -> ${
        options.autoExpandedEnd.actualEndAlias
      } to include matching toolResult(s) (${options.autoExpandedEnd.includedAliases.join(
        ", ",
      )}) and keep toolCall/toolResult pairs atomic.`
    : "";

  const ssot = renderIdSpaceSnapshot(state, { ...options, includePriority: true });
  return `${header}${autoNote}\n\n${ssot}`;
}

export function formatCompressErrorResponse(
  state: DcpRuntimeState,
  errors: string[],
  options: IdSpaceRenderOptions = {},
  alignedSuggestion?: { startId: string; endId: string; reason: string },
): string {
  const header = `[DCP Error] Invalid range: ${errors.join("; ")}.`;
  const ssot = renderIdSpaceSnapshot(state, { ...options, includePriority: false });
  const presets = generateValidPresets(state, options, alignedSuggestion);

  if (presets.length === 0) {
    return `${header}\n\n${ssot}\n\n(No suggested preset is currently available before the active turn.)`;
  }

  const presetLines = ["--- Ready-to-Use Valid Presets (pick one to retry) ---"];
  presets.forEach((p, idx) => {
    presetLines.push(
      `${idx + 1}. [${p.label}] startId="${p.startId}", endId="${p.endId}" (${p.detail})`,
    );
  });

  return `${header}\n\n${ssot}\n\n${presetLines.join("\n")}`;
}
