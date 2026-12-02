import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { CONTEXT_LIMIT_NUDGE, ITERATION_NUDGE, TURN_NUDGE } from "./prompts.ts";
import type {
  ContextLimitValue,
  DcpContextUsage,
  DcpRuntimeState,
  MessageContentBlock,
  PiDcpConfig,
  StandardAgentMessage,
} from "./types.ts";

export interface ResolvedContextLimits {
  min: number | undefined;
  max: number | undefined;
}

/**
 * Resolves a context limit value (absolute token count or percentage string like "80%")
 * into an absolute token count.
 */
export function resolveContextTokenLimit(
  value: ContextLimitValue | undefined,
  contextWindow: number | undefined
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  }
  const match = value.trim().match(/^(\d+(?:\.\d+)?)%$/);
  if (!match) return undefined;
  const pct = Number.parseFloat(match[1]);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return undefined;
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  return Math.round((pct / 100) * contextWindow);
}

/**
 * 3-tier context limit resolution:
 *   1. Per-model override (`modelMaxLimits` / `modelMinLimits[provider/modelId]`)
 *   2. Global absolute/percentage limit (`maxContextLimit` / `minContextLimit`)
 *   3. Percentage fallback (`maxContextPercent` / `minContextPercent` * contextWindow)
 */
export function resolveContextLimits(
  limits: PiDcpConfig["contextLimits"],
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string
): ResolvedContextLimits {
  const contextWindow =
    contextUsage && Number.isFinite(contextUsage.contextWindow) && contextUsage.contextWindow > 0
      ? contextUsage.contextWindow
      : undefined;

  const resolveOne = (
    perModel: Record<string, ContextLimitValue>,
    globalLimit: ContextLimitValue | undefined,
    fallbackPercent: number
  ): number | undefined => {
    if (modelKey && perModel[modelKey] !== undefined) {
      const resolved = resolveContextTokenLimit(perModel[modelKey], contextWindow);
      if (resolved !== undefined) return resolved;
    }
    if (globalLimit !== undefined) {
      const resolved = resolveContextTokenLimit(globalLimit, contextWindow);
      if (resolved !== undefined) return resolved;
    }
    if (contextWindow !== undefined && fallbackPercent > 0 && fallbackPercent <= 100) {
      return Math.round((fallbackPercent / 100) * contextWindow);
    }
    return undefined;
  };

  return {
    min: resolveOne(limits.modelMinLimits, limits.minContextLimit, limits.minContextPercent),
    max: resolveOne(limits.modelMaxLimits, limits.maxContextLimit, limits.maxContextPercent),
  };
}

/**
 * Estimates token footprint of active top-level compression summaries (~4 chars/token)
 * so `summaryBuffer` can subtract them when checking the max threshold, preventing
 * cascading emergency-compression loops.
 */
export function estimateActiveSummaryTokens(state: DcpRuntimeState): number {
  let chars = 0;
  for (const slot of state.timelineSlots) {
    if (slot.kind !== "block") continue;
    const block = state.blocksById.get(slot.blockId);
    if (!block) continue;
    chars += block.title.length + block.summary.length + 64;
  }
  return Math.ceil(chars / 4);
}

export function evaluateContextThresholds(
  limits: PiDcpConfig["contextLimits"],
  state: DcpRuntimeState,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string
): { overMinLimit: boolean; overMaxLimit: boolean } {
  if (!limits.enabled || !contextUsage || contextUsage.tokens == null) {
    return { overMinLimit: false, overMaxLimit: false };
  }

  const { min, max } = resolveContextLimits(limits, contextUsage, modelKey);
  const rawTokens = contextUsage.tokens;
  const overMinLimit = min !== undefined ? rawTokens >= min : false;

  let effectiveTokensForMax = rawTokens;
  if (limits.summaryBuffer && max !== undefined && rawTokens >= max) {
    const summaryTokens = estimateActiveSummaryTokens(state);
    if (summaryTokens > 0) {
      effectiveTokensForMax = Math.max(0, rawTokens - summaryTokens);
    }
  }
  const overMaxLimit = max !== undefined ? effectiveTokensForMax >= max : false;

  return { overMinLimit, overMaxLimit };
}

/**
 * Session-scoped tracker for anchored nudges, keyed by Pi's immutable branch `entryId`.
 * Anchoring keeps injected nudges pinned to the message where they triggered so
 * prompt-cache prefixes remain byte-stable across subsequent turns until compressed.
 */
export class DcpNudgeTracker {
  public readonly contextLimitAnchors = new Set<string>();
  public readonly turnAnchors = new Set<string>();
  public readonly iterationAnchors = new Set<string>();

  clear(): void {
    this.contextLimitAnchors.clear();
    this.turnAnchors.clear();
    this.iterationAnchors.clear();
  }

  pruneToActiveEntries(activeEntryIds: Set<string>): void {
    for (const set of [this.contextLimitAnchors, this.turnAnchors, this.iterationAnchors]) {
      for (const id of set) {
        if (!activeEntryIds.has(id)) {
          set.delete(id);
        }
      }
    }
  }
}

export interface NudgeCandidateItem {
  kind: "synthetic_block" | "active_message" | "passthrough";
  entryId?: string;
  message: AgentMessage;
}

function hasExistingNudge(message: AgentMessage): boolean {
  if (!("content" in message)) return false;
  const content = (message as StandardAgentMessage).content;
  if (typeof content === "string") {
    return content.includes("<dcp-system-reminder>");
  }
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      part.type === "text" &&
      typeof (part as { text?: unknown }).text === "string" &&
      (part as { text: string }).text.includes("<dcp-system-reminder>")
  );
}

/**
 * Merges nudge text into an existing user or assistant message without creating a
 * standalone synthetic assistant message.
 * - If the message already has a `text` part, appends `\n\n<nudge>` to the last text part.
 * - If an assistant message contains only `toolCall` parts, inserts a text part
 *   immediately before the first `toolCall`.
 */
export function appendNudgeToMessage(
  message: StandardAgentMessage,
  nudgeText: string
): StandardAgentMessage {
  const cloned = structuredClone(message);
  const content = cloned.content;

  if (typeof content === "string") {
    return { ...cloned, content: `${content}\n\n${nudgeText}` } as StandardAgentMessage;
  }

  if (!Array.isArray(content)) {
    return cloned;
  }

  const blocks = [...(content as MessageContentBlock[])];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const blk = blocks[i];
    if (blk && blk.type === "text" && typeof (blk as { text?: unknown }).text === "string") {
      blocks[i] = {
        ...blk,
        text: `${(blk as { text: string }).text}\n\n${nudgeText}`,
      } as MessageContentBlock;
      return { ...cloned, content: blocks } as StandardAgentMessage;
    }
  }

  const firstToolCallIdx = blocks.findIndex((blk) => blk && blk.type === "toolCall");
  if (firstToolCallIdx !== -1) {
    blocks.splice(firstToolCallIdx, 0, { type: "text", text: nudgeText });
    return { ...cloned, content: blocks } as StandardAgentMessage;
  }

  blocks.push({ type: "text", text: nudgeText });
  return { ...cloned, content: blocks } as StandardAgentMessage;
}

/**
 * Evaluates current context usage, records any new anchor in `tracker`, and injects
 * nudge text into anchored active messages.
 *
 * - In default cache-friendly mode (`passivePruning.enabled === false`), all active
 *   anchors remain rendered in place so historical prefixes stay byte-identical.
 * - In capacity-first mode (`passivePruning.enabled === true`), only the latest
 *   active anchor is rendered so old nudges do not accumulate.
 */
export function applyAnchoredNudges<T extends NudgeCandidateItem>(
  items: T[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  tracker: DcpNudgeTracker,
  contextUsage: DcpContextUsage | undefined,
  modelKey?: string
): T[] {
  if (!config.contextLimits.enabled || !contextUsage || items.length === 0) {
    return items;
  }

  const activeEntryIds = new Set<string>();
  const entryIdToIdx = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "active_message" && item.entryId) {
      activeEntryIds.add(item.entryId);
      entryIdToIdx.set(item.entryId, i);
    }
  }

  tracker.pruneToActiveEntries(activeEntryIds);

  const { overMinLimit, overMaxLimit } = evaluateContextThresholds(
    config.contextLimits,
    state,
    contextUsage,
    modelKey
  );

  if (overMinLimit) {
    // Locate latest injectable (user or assistant) active message
    let targetIdx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (
        item.kind === "active_message" &&
        item.entryId &&
        (item.message.role === "user" || item.message.role === "assistant")
      ) {
        targetIdx = i;
        break;
      }
    }

    if (targetIdx !== -1) {
      const targetItem = items[targetIdx];
      const targetId = targetItem.entryId!;
      let nudgeType: "contextLimit" | "turn" | "iteration" | undefined;

      if (overMaxLimit) {
        nudgeType = "contextLimit";
      } else if (targetItem.message.role === "user") {
        nudgeType = "turn";
      } else {
        let assistantSinceUser = 0;
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i].message.role === "user") break;
          if (items[i].message.role === "assistant") assistantSinceUser++;
        }
        if (assistantSinceUser >= config.contextLimits.iterationNudgeThreshold) {
          nudgeType = "iteration";
        }
      }

      if (nudgeType === "contextLimit") {
        tracker.contextLimitAnchors.add(targetId);
      } else if (nudgeType === "turn") {
        addTurnPairAnchorIfAllowed(items, targetIdx, entryIdToIdx, tracker, config.contextLimits.nudgeFrequency);
      } else if (nudgeType === "iteration") {
        addSingleAnchorIfAllowed(
          tracker.iterationAnchors,
          targetId,
          targetIdx,
          entryIdToIdx,
          config.contextLimits.nudgeFrequency
        );
      }
    }
  }

  // Determine which anchored indices should receive nudge text
  const candidateInjections: Array<{ idx: number; text: string }> = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== "active_message" || !item.entryId) continue;
    const role = item.message.role;
    if (role !== "user" && role !== "assistant") continue;

    let nudgeText: string | undefined;
    if (tracker.contextLimitAnchors.has(item.entryId)) {
      nudgeText = CONTEXT_LIMIT_NUDGE;
    } else if (tracker.turnAnchors.has(item.entryId)) {
      const force = config.contextLimits.nudgeForce;
      if (force === "strong" && role !== "user") continue;
      if (force === "soft" && role !== "assistant") continue;
      nudgeText = TURN_NUDGE;
    } else if (tracker.iterationAnchors.has(item.entryId)) {
      nudgeText = ITERATION_NUDGE;
    }

    if (nudgeText && !hasExistingNudge(item.message)) {
      candidateInjections.push({ idx: i, text: nudgeText });
    }
  }

  if (candidateInjections.length === 0) return items;

  // In capacity-first mode (passivePruning enabled), keep only the latest nudge
  const toApply =
    config.passivePruning.enabled && candidateInjections.length > 1
      ? [candidateInjections[candidateInjections.length - 1]]
      : candidateInjections;

  const result = [...items];
  for (const { idx, text } of toApply) {
    const item = result[idx];
    result[idx] = {
      ...item,
      message: appendNudgeToMessage(item.message as StandardAgentMessage, text),
    };
  }

  return result;
}

function addSingleAnchorIfAllowed(
  anchorSet: Set<string>,
  targetId: string,
  targetIdx: number,
  entryIdToIdx: Map<string, number>,
  frequency: number
): void {
  if (anchorSet.has(targetId)) return;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const existingId of anchorSet) {
    const existingIdx = entryIdToIdx.get(existingId);
    if (existingIdx !== undefined) {
      closestDistance = Math.min(closestDistance, Math.abs(targetIdx - existingIdx));
    }
  }
  if (closestDistance >= frequency) {
    anchorSet.add(targetId);
  }
}

/**
 * Anchors a turn nudge on both the triggering user turn and its nearest preceding
 * assistant message so `nudgeForce: "soft"` can render on the preceding assistant
 * while `nudgeForce: "strong"` renders on the user message.
 */
function addTurnPairAnchorIfAllowed<T extends NudgeCandidateItem>(
  items: T[],
  userIdx: number,
  entryIdToIdx: Map<string, number>,
  tracker: DcpNudgeTracker,
  frequency: number
): void {
  const userId = items[userIdx]?.entryId;
  if (!userId || tracker.turnAnchors.has(userId)) return;

  let assistantId: string | undefined;
  for (let i = userIdx - 1; i >= 0; i--) {
    if (items[i].kind === "active_message" && items[i].message.role === "assistant" && items[i].entryId) {
      assistantId = items[i].entryId;
      break;
    }
  }

  let closestDistance = Number.POSITIVE_INFINITY;
  for (const existingId of tracker.turnAnchors) {
    const existingIdx = entryIdToIdx.get(existingId);
    if (existingIdx === undefined) continue;
    if (items[existingIdx]?.message.role !== "user") continue;
    closestDistance = Math.min(closestDistance, Math.abs(userIdx - existingIdx));
  }

  if (closestDistance < frequency) return;

  tracker.turnAnchors.add(userId);
  if (assistantId) {
    tracker.turnAnchors.add(assistantId);
  }
}
