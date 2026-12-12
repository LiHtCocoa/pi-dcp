import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type BranchMessageNode,
  type DcpBlockRecord,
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

// Match Pi 1.7: only the last edit in the retained context wins for each entry.
function retainedContext(branchEntries: SessionEntry[]) {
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
  return { visibleStart, edits };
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
  const byEntryId = new Map<string, BranchMessageNode>();
  const byAlias = new Map<string, TimelineSlot>();
  const blocksById = new Map<string, HydratedDcpBlock>();
  const nudgeEvents: DcpNudgeEventV1[] = [];
  const nudgesByAfterEntryId = new Map<string, DcpNudgeEventV1[]>();
  const nonHumanUserEntryIds = new Set<string>();

  const { visibleStart, edits } = retainedContext(branchEntries);
  let msgCounter = 0;
  let hasOmittedTail = false;
  // Branch order, not timestamps or block counts, determines which prompt Pi measured.
  let awaitingPostCompressionUsage = false;
  for (const [branchIdx, entry] of branchEntries.entries()) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "message" && isStandardAgentMessage(entry.message)) {
      const raw = entry.message;
      msgCounter++;
      const alias = `m${msgCounter}`;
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
      const node: BranchMessageNode = {
        kind: "message",
        entryId: entry.id,
        alias,
        index,
        role: message.role,
        timestamp: parseEntryTimestamp(entry, message),
        message,
        textLength: computeMessageTextLength(message),
      };
      orderedMessages.push(node);
      byAlias.set(alias, node);
      byEntryId.set(entry.id, node);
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
      if (blocksById.has(record.blockId)) continue;
      awaitingPostCompressionUsage = true;
      const block: HydratedDcpBlock = {
        ...record,
        kind: "block",
        parent: undefined,
        leaves: [],
        alias: `b${blocksById.size + 1}`,
        entryId: String(entry.id),
      };
      blocksById.set(block.blockId, block);
      byAlias.set(block.alias, block);
    }
  }

  linkBlocks(blocksById, byEntryId);
  // Emit a root at its first retained message. Empty blocks have no timeline position.
  const roots = new Set<TimelineSlot>();
  for (const node of orderedMessages) {
    const root = topLevel(node);
    if (root.kind === "message" || root.leaves.length) roots.add(root);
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
    byEntryId,
    blocksById,
    byAlias,
    timelineSlots: [...roots],
  };
}

export function topLevel(node: TimelineSlot): TimelineSlot {
  while (node.parent) node = node.parent;
  return node;
}

export function ancestors(node?: TimelineSlot): HydratedDcpBlock[] {
  const chain: HydratedDcpBlock[] = [];
  for (let block = node?.parent; block; block = block.parent) chain.push(block);
  return chain;
}

function linkBlocks(
  blocks: Map<string, HydratedDcpBlock>,
  messages: Map<string, BranchMessageNode>,
) {
  // Link after reading the entire branch: records may reference later entries. Ignore
  // missing children and cyclic parent edges; innermost owner wins for duplicate messages.
  for (const block of blocks.values()) {
    for (const child of block.children) {
      if (child?.kind === "message") {
        const node = messages.get(child.id);
        if (node && (!node.parent || block.depth < node.parent.depth)) node.parent = block;
      } else if (child?.kind === "block") {
        const nested = blocks.get(child.id);
        if (nested && nested !== block && !ancestors(block).includes(nested)) nested.parent = block;
      }
    }
  }

  collectLeaves(blocks, messages);
}

function collectLeaves(
  blocks: Map<string, HydratedDcpBlock>,
  messages: Map<string, BranchMessageNode>,
) {
  // Leaf coverage follows the original records, not ownership: corrupt overlapping
  // blocks can still recall the same message. Mark before descending to break cycles.
  const visited = new Set<HydratedDcpBlock>();
  function collect(block: HydratedDcpBlock) {
    if (visited.has(block)) return;
    visited.add(block);
    const leaves = new Set<BranchMessageNode>();
    for (const child of block.children) {
      if (child?.kind === "message") {
        const node = messages.get(child.id);
        if (node) leaves.add(node);
      } else if (child?.kind === "block") {
        const nested = blocks.get(child.id);
        if (!nested) continue;
        collect(nested);
        for (const node of nested.leaves) leaves.add(node);
      }
    }
    block.leaves = [...leaves].sort((a, b) => a.index - b.index);
  }
  for (const block of blocks.values()) collect(block);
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
  return state.timelineSlots.filter((slot) => slot.kind === "block");
}
