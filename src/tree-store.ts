import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type BranchMessageNode,
  type DcpBlockRecord,
  type DcpChildRef,
  type DcpNudgeEventV1,
  type DcpRuntimeState,
  type DcpUserOriginRecord,
  type HydratedDcpBlock,
  type SessionReader,
  type StandardAgentMessage,
  type TimelineSlot,
  isStandardAgentMessage,
} from "./types.ts";

export function computeMessageTextLength(message: AgentMessage): number {
  if (!isStandardAgentMessage(message)) return 0;
  const content = message.content;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;

  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      total += block.text.length;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      total += block.thinking.length;
    } else if (block.type === "toolCall") {
      total += typeof block.name === "string" ? block.name.length : 0;
      try {
        total += JSON.stringify(block.arguments ?? {}).length;
      } catch {
        // ignore
      }
    }
  }
  return total;
}

function parseEntryTimestamp(entry: SessionEntry, message: AgentMessage): number {
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
    return message.timestamp;
  }
  if (typeof entry.timestamp === "string") {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isValidBlockRecord(data: unknown): data is DcpBlockRecord {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  return (
    obj.version === DCP_SCHEMA_VERSION &&
    typeof obj.blockId === "string" &&
    obj.blockId.length > 0 &&
    typeof obj.title === "string" &&
    typeof obj.summary === "string" &&
    typeof obj.priority === "number" &&
    typeof obj.depth === "number" &&
    Array.isArray(obj.children)
  );
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidNudgeEvent(data: unknown): data is DcpNudgeEventV1 {
  if (!data || typeof data !== "object") return false;
  const event = data as Record<string, unknown>;
  if (
    event.version !== 1 ||
    event.source !== "pi-dcp" ||
    event.kind !== "context-pressure" ||
    (event.trigger !== "soft" && event.trigger !== "iteration" && event.trigger !== "critical") ||
    (event.deliveryStrategy !== "user-event" && event.deliveryStrategy !== "tail-append") ||
    ![event.eventId, event.afterEntryId, event.requestKey].every(
      (value) => typeof value === "string" && value.trim().length > 0,
    ) ||
    !isNonNegativeNumber(event.createdAt) ||
    typeof event.text !== "string" ||
    !event.text.startsWith("<dcp-system-reminder>") ||
    !event.text.endsWith("</dcp-system-reminder>")
  )
    return false;

  if (event.observation === undefined) return true;
  if (!event.observation || typeof event.observation !== "object") return false;
  const o = event.observation as Record<string, unknown>;
  return (
    isNonNegativeNumber(o.tokens) &&
    [o.percent, o.softLimit, o.maxLimit].every((v) => v === null || isNonNegativeNumber(v)) &&
    [o.topBlockCount, o.assistantSteps].every((v) => isNonNegativeNumber(v) && Number.isInteger(v))
  );
}

// Match Pi's usage anchor: failed, aborted and zero-usage replies are not samples.
function hasUsageSample(message: StandardAgentMessage): boolean {
  if (
    message.role !== "assistant" ||
    message.stopReason === "error" ||
    message.stopReason === "aborted"
  )
    return false;
  const u = message.usage;
  if (!u) return false;
  const total =
    u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return Number.isFinite(total) && total > 0;
}

function isValidUserOriginRecord(data: unknown): data is DcpUserOriginRecord {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  return (
    obj.version === 1 &&
    typeof obj.entryId === "string" &&
    obj.entryId.length > 0 &&
    obj.origin === "extension"
  );
}

/** True when a branch message is an actual human/RPC user turn (not extension-injected `sendUserMessage`). */
export function isHumanUserMessage(
  state: Pick<DcpRuntimeState, "nonHumanUserEntryIds">,
  node: BranchMessageNode | undefined,
): boolean {
  return Boolean(node && node.role === "user" && !state.nonHumanUserEntryIds.has(node.entryId));
}

/**
 * Deterministically rebuilds the full DcpRuntimeState from a linear branch entry array
 * (root -> active leaf).
 *
 * Key invariants:
 * - Monotonic m1, m2, ... numbering by raw branch order (omitted messages leave gaps).
 * - Monotonic b1, b2, ... numbering for all pi-dcp:block entries (subsumed blocks keep their index).
 * - Never parses @mN@ markers from message text (anti-hallucination hard isolation).
 * - Cycle-safe recursion when resolving block -> leaf entry IDs and entry -> ancestor block chains.
 */
export function buildRuntimeStateFromBranch(
  branchEntries: SessionEntry[],
  leafId: string | null = null,
): DcpRuntimeState {
  const orderedMessages: BranchMessageNode[] = [];
  const msgAliasToId = new Map<string, string>();
  const msgIdToAlias = new Map<string, string>();
  const msgIdToIndex = new Map<string, number>();

  const blocksById = new Map<string, HydratedDcpBlock>();
  const blockAliasToId = new Map<string, string>();
  const parentBlockOf = new Map<string, string>();

  const nudgeEvents: DcpNudgeEventV1[] = [];
  const nudgesByAfterEntryId = new Map<string, DcpNudgeEventV1[]>();
  const nonHumanUserEntryIds = new Set<string>();

  // Match Pi 1.7 buildContextEntries/buildSessionProjection on the already selected branch.
  // Only edits in the retained context participate and the last edit for each entry wins.
  let compactionIdx = branchEntries.length - 1;
  while (compactionIdx >= 0 && branchEntries[compactionIdx]?.type !== "compaction") compactionIdx--;
  const compaction = branchEntries[compactionIdx];
  const firstKeptIdx =
    compaction?.type === "compaction"
      ? branchEntries.findIndex(
          (entry, i) => i < compactionIdx && entry?.id === compaction.firstKeptEntryId,
        )
      : 0;
  const visibleStart = firstKeptIdx === -1 ? compactionIdx + 1 : firstKeptIdx;
  const edits = new Map<string, Extract<SessionEntry, { type: "context_edit" }>["replacement"]>();
  for (let i = visibleStart; i < branchEntries.length; i++) {
    const entry = branchEntries[i];
    if (entry?.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  }

  let msgCounter = 0;
  let blockCounter = 0;
  let hasOmittedTail = false;
  // Branch order, not timestamps or block counts, determines which prompt Pi measured.
  let awaitingPostCompressionUsage = false;
  for (const [branchIdx, entry] of branchEntries.entries()) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "message" && isStandardAgentMessage(entry.message)) {
      const raw = entry.message;
      const alias = `m${++msgCounter}`;
      if (branchIdx < visibleStart) continue;
      const replacement = edits.get(entry.id);
      hasOmittedTail = replacement === null;
      if (hasOmittedTail) continue;
      if (awaitingPostCompressionUsage && hasUsageSample(raw)) awaitingPostCompressionUsage = false;
      const content = replacement?.content ?? raw.content ?? [];
      const message = {
        ...raw,
        content:
          raw.role !== "user" && typeof content === "string"
            ? [{ type: "text", text: content }]
            : content,
      } as StandardAgentMessage;
      const index = orderedMessages.length;
      orderedMessages.push({
        entryId: entry.id,
        alias,
        index,
        role: message.role,
        timestamp: parseEntryTimestamp(entry, message),
        message,
        textLength: computeMessageTextLength(message),
      });
      msgAliasToId.set(alias, entry.id);
      msgIdToAlias.set(entry.id, alias);
      msgIdToIndex.set(entry.id, index);
    } else if (entry.type === "custom" && entry.customType === DCP_NUDGE_CUSTOM_TYPE) {
      const event = entry.data;
      if (!isValidNudgeEvent(event)) continue;
      const atAnchor = nudgesByAfterEntryId.get(event.afterEntryId) ?? [];
      if (atAnchor.some((prior) => prior.requestKey === event.requestKey)) continue;
      atAnchor.push(event);
      nudgesByAfterEntryId.set(event.afterEntryId, atAnchor);
      nudgeEvents.push(event);
    } else if (
      entry.type === "custom" &&
      entry.customType === DCP_USER_ORIGIN_CUSTOM_TYPE &&
      isValidUserOriginRecord(entry.data)
    ) {
      nonHumanUserEntryIds.add(entry.data.entryId);
    } else if (
      entry.type === "custom" &&
      entry.customType === DCP_CUSTOM_TYPE &&
      isValidBlockRecord(entry.data)
    ) {
      const record = entry.data;
      if (blocksById.has(record.blockId)) {
        continue; // Deduplicate defensive guard
      }
      awaitingPostCompressionUsage = true;
      blockCounter++;
      const alias = `b${blockCounter}`;
      const hydrated: HydratedDcpBlock = {
        ...record,
        alias,
        entryId: String(entry.id),
      };
      blocksById.set(record.blockId, hydrated);
      blockAliasToId.set(alias, record.blockId);
    }
  }

  // Pass 2: Build parentBlockOf and direct message ownership (validating children exist in branch)
  const directOwnerOfEntry = new Map<string, HydratedDcpBlock>();

  for (const block of blocksById.values()) {
    for (const child of block.children as DcpChildRef[]) {
      if (!child || typeof child !== "object") continue;
      if (child.kind === "block") {
        if (child.id !== block.blockId && blocksById.has(child.id)) {
          // Guard against cycles before setting parent
          if (!wouldCreateCycle(child.id, block.blockId, parentBlockOf)) {
            parentBlockOf.set(child.id, block.blockId);
          }
        }
      } else if (child.kind === "message") {
        if (msgIdToIndex.has(child.id)) {
          const existing = directOwnerOfEntry.get(child.id);
          // Prefer innermost block (lowest depth) as direct owner
          if (!existing || block.depth < existing.depth) {
            directOwnerOfEntry.set(child.id, block);
          }
        }
      }
    }
  }

  // Pass 3: Resolve recursive leaf entry IDs for every block (with cycle guard)
  const blockToLeafEntryIds = new Map<string, string[]>();

  function collectLeafEntryIds(blockId: string, visiting: Set<string>): string[] {
    const cached = blockToLeafEntryIds.get(blockId);
    if (cached) return cached;

    if (visiting.has(blockId)) return [];
    visiting.add(blockId);

    const block = blocksById.get(blockId);
    if (!block) {
      visiting.delete(blockId);
      return [];
    }

    const collected = new Set<string>();
    for (const child of block.children) {
      if (child.kind === "message") {
        if (msgIdToIndex.has(child.id)) {
          collected.add(child.id);
        }
      } else if (child.kind === "block") {
        if (blocksById.has(child.id)) {
          for (const leafIdItem of collectLeafEntryIds(child.id, visiting)) {
            collected.add(leafIdItem);
          }
        }
      }
    }

    visiting.delete(blockId);
    const sorted = Array.from(collected).sort(
      (a, b) => (msgIdToIndex.get(a) ?? 0) - (msgIdToIndex.get(b) ?? 0),
    );
    blockToLeafEntryIds.set(blockId, sorted);
    return sorted;
  }

  for (const blockId of blocksById.keys()) {
    collectLeafEntryIds(blockId, new Set());
  }

  // Pass 4: Build reverse ancestor chain entryToBlockChain: [leafBlock, ..., topBlock]
  const entryToBlockChain = new Map<string, HydratedDcpBlock[]>();

  for (const [entryId, directBlock] of directOwnerOfEntry.entries()) {
    const chain: HydratedDcpBlock[] = [];
    const visited = new Set<string>();
    let cursor: HydratedDcpBlock | undefined = directBlock;
    while (cursor && !visited.has(cursor.blockId)) {
      visited.add(cursor.blockId);
      chain.push(cursor);
      const parentId = parentBlockOf.get(cursor.blockId);
      cursor = parentId ? blocksById.get(parentId) : undefined;
    }
    entryToBlockChain.set(entryId, chain);
  }

  // Pass 5: Build top-level timelineSlots in strict chronological order
  const topBlockBounds = new Map<string, { startMsgIdx: number; endMsgIdx: number }>();
  for (const block of blocksById.values()) {
    if (parentBlockOf.has(block.blockId)) continue;
    const leafIds = blockToLeafEntryIds.get(block.blockId) ?? [];
    if (leafIds.length === 0) continue;
    const firstIdx = msgIdToIndex.get(leafIds[0])!;
    const lastIdx = msgIdToIndex.get(leafIds[leafIds.length - 1])!;
    topBlockBounds.set(block.blockId, { startMsgIdx: firstIdx, endMsgIdx: lastIdx });
  }

  const timelineSlots: TimelineSlot[] = [];
  const emittedTopBlocks = new Set<string>();

  for (let i = 0; i < orderedMessages.length; i++) {
    const msgNode = orderedMessages[i];
    const chain = entryToBlockChain.get(msgNode.entryId);
    if (chain && chain.length > 0) {
      const topBlock = chain[chain.length - 1];
      if (!emittedTopBlocks.has(topBlock.blockId)) {
        const bounds = topBlockBounds.get(topBlock.blockId);
        if (bounds) {
          emittedTopBlocks.add(topBlock.blockId);
          timelineSlots.push({
            kind: "block",
            alias: topBlock.alias,
            blockId: topBlock.blockId,
            startMsgIdx: bounds.startMsgIdx,
            endMsgIdx: bounds.endMsgIdx,
          });
        }
      }
    } else {
      timelineSlots.push({
        kind: "message",
        alias: msgNode.alias,
        entryId: msgNode.entryId,
        msgIdx: i,
      });
    }
  }

  return {
    leafId,
    branchEntryCount: branchEntries.length,
    nudgeEvents,
    nudgesByAfterEntryId,
    nonHumanUserEntryIds,
    awaitingPostCompressionUsage,
    hasOmittedTail,
    orderedMessages,
    msgAliasToId,
    msgIdToAlias,
    msgIdToIndex,
    blocksById,
    blockAliasToId,
    parentBlockOf,
    timelineSlots,
    entryToBlockChain,
    blockToLeafEntryIds,
  };
}

function wouldCreateCycle(
  childId: string,
  proposedParentId: string,
  parentBlockOf: Map<string, string>,
): boolean {
  let cursor: string | undefined = proposedParentId;
  const visited = new Set<string>();
  while (cursor) {
    if (cursor === childId) return true;
    if (visited.has(cursor)) return true;
    visited.add(cursor);
    cursor = parentBlockOf.get(cursor);
  }
  return false;
}

/**
 * Convenience helper with dirty-check cache for Pi lifecycle hooks.
 */
export class DcpStateCache {
  private cached: DcpRuntimeState | null = null;

  invalidate(): void {
    this.cached = null;
  }

  getOrRebuild(sessionManager: SessionReader): DcpRuntimeState {
    const leafId = sessionManager.getLeafId();
    const branch = sessionManager.getBranch();
    if (
      this.cached &&
      this.cached.leafId === leafId &&
      this.cached.branchEntryCount === branch.length
    ) {
      return this.cached;
    }
    this.cached = buildRuntimeStateFromBranch(branch, leafId);
    return this.cached;
  }
}

export function getTopLevelBlocks(state: DcpRuntimeState): HydratedDcpBlock[] {
  const result: HydratedDcpBlock[] = [];
  for (const slot of state.timelineSlots) {
    if (slot.kind === "block") {
      const block = state.blocksById.get(slot.blockId);
      if (block) result.push(block);
    }
  }
  return result;
}
