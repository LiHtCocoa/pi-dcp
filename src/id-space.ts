import type { DcpRuntimeState, HydratedDcpBlock, TimelineSlot } from "./types.ts";
import { estimateTokensFromChars, formatTokenCount } from "./tokens.ts";
import { getTopLevelBlocks, isHumanUserMessage } from "./tree-store.ts";
import {
  findActiveTurnStartSlotIdx,
  lastClosedEnd,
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

export interface ActiveRange {
  startAlias: string;
  endAlias: string;
  count: number;
  totalChars: number;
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

function chars(slot: TimelineSlot) {
  return slot.kind === "message" ? slot.textLength : estimateBlockSummaryChars(slot);
}

function sumChars(slots: TimelineSlot[]) {
  return slots.reduce((sum, slot) => sum + chars(slot), 0);
}

function tokenLabel(chars: number) {
  return formatTokenCount(estimateTokensFromChars(chars));
}

function span(first: string, last: string) {
  return first === last ? first : `${first}..${last}`;
}

function safePrefix(state: DcpRuntimeState, options: ValidationOptions) {
  const limit =
    options.activeTurnStartSlotIdx ?? findActiveTurnStartSlotIdx(state, options.currentToolCallId);
  return state.timelineSlots.slice(0, limit);
}

/** Pressure only needs volumes. Do not validate candidates or rescan message bodies here. */
export function computeIdSpaceMetrics(
  state: DcpRuntimeState,
  options: ValidationOptions = {},
): IdSpaceMetrics {
  return measure(state, options).metrics;
}

function measure(state: DcpRuntimeState, options: ValidationOptions) {
  const safe = safePrefix(state, options);
  const active = state.timelineSlots.filter((slot) => slot.kind === "message");
  const activeTotalChars = sumChars(active);
  const blocks = safe.filter((slot) => slot.kind === "block");
  const safeTopBlockChars = sumChars(blocks);
  const compressibleActiveChars = sumChars(safe) - safeTopBlockChars;
  const safeTopBlockTokens = estimateTokensFromChars(safeTopBlockChars);
  const compressibleActiveTokens = estimateTokensFromChars(compressibleActiveChars);
  const total = safeTopBlockTokens + compressibleActiveTokens;
  const metrics: IdSpaceMetrics = {
    topBlockCount: state.timelineSlots.length - active.length,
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
  return { safe, active, blocks, metrics };
}

/** Timeline and per-run volumes must agree about where each active run ends. */
function describeTimeline(slots: TimelineSlot[]) {
  const segments: (string | ActiveRange)[] = [];
  const runs: ActiveRange[] = [];
  let run: ActiveRange | undefined;
  for (const slot of slots) {
    if (slot.kind === "block") {
      segments.push(slot.alias);
      run = undefined;
      continue;
    }
    if (!run) {
      run = { startAlias: slot.alias, endAlias: slot.alias, count: 0, totalChars: 0 };
      runs.push(run);
      segments.push(run);
    }
    run.count++;
    run.endAlias = slot.alias;
    run.totalChars += slot.textLength;
  }
  const labels = segments.map((item) => {
    const label = typeof item === "string" ? item : span(item.startAlias, item.endAlias);
    return `[${label}]`;
  });
  return { timeline: labels.join(" -> ") || "(empty)", runs };
}

export function formatCompactTimeline(slots: TimelineSlot[]) {
  return describeTimeline(slots).timeline;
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
    volume: formatTokenCount(tokens),
  };
}

function analyze(state: DcpRuntimeState, options: IdSpaceRenderOptions) {
  const { safe, active, blocks, metrics } = measure(state, options);
  const dominates = shouldRecommendBlockMerge(metrics, options.blockMergeDominancePercent);
  const users = active.filter((node) => isHumanUserMessage(state, node));
  // Display all human turns, but base candidates only on the safe prefix.
  let before = safe.length - 1;
  while (before >= 0) {
    const slot = safe[before];
    if (slot.kind === "message" && isHumanUserMessage(state, slot)) break;
    before--;
  }
  const latest = safe[before];

  function closedPrefix(limit: number, includeBlocks = false) {
    let start = 0;
    if (!includeBlocks) {
      for (let i = limit - 1; i >= 0; i--) {
        if (safe[i].kind === "block") {
          start = i + 1;
          break;
        }
      }
    }
    if (start >= limit) return;
    const end = lastClosedEnd(state, start, limit);
    return candidate(safe.slice(start, end + 1));
  }

  function exact(startId: string, endId: string) {
    const result = validateCompressRange(state, startId, endId, {
      activeTurnStartSlotIdx: safe.length,
    });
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

type Analysis = ReturnType<typeof analyze>;
type Suggestion = { startId: string; endId: string; reason: string };

function presets(view: Analysis, aligned?: Suggestion) {
  const { blocks, merge, metrics, activeBefore, tail, fullBefore } = view;
  const result: CompressPreset[] = [];
  function add(
    label: string,
    { startId, endId }: Pick<CompressPreset, "startId" | "endId">,
    detail: string,
  ) {
    if (result.some((p) => p.startId === startId && p.endId === endId)) return;
    result.push({ label, startId, endId, detail });
  }
  if (aligned && view.exact(aligned.startId, aligned.endId))
    add("Aligned boundary (closes toolCall/toolResult pair)", aligned, aligned.reason);
  if (merge) {
    const depth = blocks.reduce((max, b) => Math.max(max, b.depth), 0) + 1;
    add(
      merge.slots.length === blocks.length
        ? "Merge existing blocks only"
        : "Merge blocks and intervening messages",
      merge,
      `condenses ${blocks.length} blocks (~${formatTokenCount(metrics.safeTopBlockTokens)} tokens, ${Math.round(metrics.blockSharePercent)}%) -> depth:${depth}`,
    );
  }
  if (activeBefore) {
    const kept = blocks.length ? `, keeps ${span(blocks[0].alias, blocks.at(-1)!.alias)}` : "";
    add(
      "Uncompressed before latest user msg",
      activeBefore,
      `${activeBefore.slots.length} msg(s), ~${activeBefore.volume} tokens${kept}`,
    );
  }
  if (tail)
    add(
      "Uncompressed up to safe tail",
      tail,
      `${tail.slots.length} active msg(s), ~${tail.volume} tokens`,
    );
  if (fullBefore) {
    const merged = fullBefore.slots
      .filter((slot) => slot.kind === "block")
      .map((slot) => slot.alias);
    const count = fullBefore.slots.length - merged.length;
    add(
      "Full history before latest user msg",
      fullBefore,
      merged.length ? `merges ${merged.join(", ")} + ${count} active msg(s)` : `${count} msg(s)`,
    );
  }
  return result;
}

export function generateValidPresets(
  state: DcpRuntimeState,
  options: IdSpaceRenderOptions = {},
  aligned?: Suggestion,
): CompressPreset[] {
  return presets(analyze(state, options), aligned);
}

function describeBlocks(blocks: HydratedDcpBlock[], view: Analysis, includePriority = true) {
  if (!blocks.length) return [];
  const { metrics, merge } = view;
  const lines: string[] = [];
  const percent = Math.round(metrics.blockSharePercent);
  const share = metrics.safeTopBlockCount ? `, ${percent}% of compressible` : "";
  lines.push(
    `Top-level blocks (${blocks.length}, ~${tokenLabel(sumChars(blocks))} tokens${share}):`,
  );
  for (const block of blocks) {
    const priority = !includePriority ? "" : `, p:${block.priority}`;
    lines.push(
      `- ${block.alias} (depth:${block.depth}, ${block.coveredMessageCount} msgs, ~${tokenLabel(chars(block))} tok${priority}): ${block.title}`,
    );
  }
  if (merge) {
    const mixed = merge.slots.length > view.blocks.length ? "; includes intervening messages" : "";
    lines.push(
      `- Block merge candidate: ${merge.label} (${percent}% of compressible context${mixed})`,
    );
  }
  return lines;
}

function snapshot(state: DcpRuntimeState, options: IdSpaceRenderOptions, view: Analysis) {
  const { metrics, users, latest, tail } = view;
  const { timeline, runs } = describeTimeline(state.timelineSlots);
  const lines = [options.heading ?? "--- Valid ID Space (SSOT) ---", `Timeline: ${timeline}`];
  lines.push(...describeBlocks(getTopLevelBlocks(state), view, options.includePriority));
  const ranges = runs.map((run) => {
    const label = span(run.startAlias, run.endAlias);
    return runs.length === 1 ? label : `${label} (~${tokenLabel(run.totalChars)} tok)`;
  });
  const total = `${metrics.activeMessageCount} msgs, ~${formatTokenCount(metrics.activeEstimatedTokens)} tokens`;
  lines.push(
    ranges.length
      ? `Active uncompressed ranges: ${ranges.join(", ")} (${total})`
      : "Active uncompressed ranges: (none)",
  );
  if (users.length) {
    const aliases = users.map((user) => user.alias);
    const list =
      aliases.length <= 6
        ? aliases.join(", ")
        : `${aliases[0]}, ..., ${aliases.slice(-5).join(", ")}`;
    const suffix = aliases.length > 1 ? ` (latest: ${aliases.at(-1)})` : "";
    lines.push(`- User messages: ${list}${suffix}`);
  }
  // Presets offer both choices. The advisory hint only includes blocks when they dominate.
  const before = view.dominates ? view.fullBefore : view.activeBefore;
  let shown: string | undefined;
  if (before && latest && before.tokens >= (options.minCompressibleTokens ?? 0)) {
    shown = before.label;
    lines.push(
      `- Compressible before latest user (${latest.alias}): ${shown} (~${before.volume} tokens)`,
    );
  }
  if (tail && tail.label !== shown)
    lines.push(
      `- Safe compressible tail: ${tail.label} (~${tail.volume} tokens, closed at ${tail.endId})`,
    );
  return lines.join("\n");
}

export function renderIdSpaceSnapshot(
  state: DcpRuntimeState,
  options: IdSpaceRenderOptions = {},
): string {
  return snapshot(state, options, analyze(state, options));
}

export function formatCompressSuccessResponse(
  state: DcpRuntimeState,
  newBlock: Pick<
    HydratedDcpBlock,
    "alias" | "estimatedSavedChars" | "title" | "depth" | "coveredMessageCount"
  >,
  startAlias: string,
  endAlias: string,
  options: IdSpaceRenderOptions = {},
): string {
  const savedLabel = tokenLabel(newBlock.estimatedSavedChars);
  const rangeLabel = span(startAlias, endAlias);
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
  alignedSuggestion?: Suggestion,
): string {
  const header = `[DCP Error] Invalid range: ${errors.join("; ")}.`;
  const view = analyze(state, options);
  const ssot = snapshot(state, { ...options, includePriority: false }, view);
  const choices = presets(view, alignedSuggestion);

  if (choices.length === 0) {
    return `${header}\n\n${ssot}\n\n(No suggested preset is currently available before the active turn.)`;
  }

  const presetLines = ["--- Ready-to-Use Valid Presets (pick one to retry) ---"];
  choices.forEach((p, idx) => {
    presetLines.push(
      `${idx + 1}. [${p.label}] startId="${p.startId}", endId="${p.endId}" (${p.detail})`,
    );
  });

  return `${header}\n\n${ssot}\n\n${presetLines.join("\n")}`;
}
