import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  computeMessageTextLength,
  isStandardAgentMessage,
  toolCalls,
  type StandardAgentMessage,
} from "./messages.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type DcpBlockRecord,
  type DcpNudgeEventV1,
  type DcpUserOriginRecord,
} from "./protocol.ts";

/** Half-open positions in retained history, never raw mN numbers. */
export interface Span {
  start: number;
  end: number;
}

interface TimelineNode extends Span {
  alias: string;
  entryId: string;
  parent?: HydratedDcpBlock;
  /** Visible root position for messages and top-level blocks; -1 for nested or empty blocks. */
  slotIndex: number;
  textLength: number;
}

export interface HydratedDcpBlock extends DcpBlockRecord, TimelineNode {
  kind: "block";
  /** If smaller than end - start, this record has holes. */
  count: number;
}

export interface BranchMessageNode extends TimelineNode {
  kind: "message";
  /** Last retained replacement, distinct from the stable source entry ID. */
  editId?: string;
  /** User turns injected by extensions do not count as human input. */
  human: boolean;
  /** Number of later human turns on the visible timeline (used by pruning). */
  laterTurns: number;
  timestamp: number;
  message: StandardAgentMessage;
  /** Parallel calls keep their original order. A result belongs to just one exchange. */
  exchanges: ToolExchange[];
}

/** Shared by call ID, even if an imported transcript reuses that ID. */
export interface ToolExchange {
  caller?: BranchMessageNode;
  results: BranchMessageNode[];
}

export type TimelineSlot = BranchMessageNode | HydratedDcpBlock;

export interface DcpRuntimeState {
  leafId: string | null;
  branchEntryCount: number;

  nudgesByAfterEntryId: Map<string, DcpNudgeEventV1[]>;
  assistantSteps: number;
  /** A split owner cannot be represented by a single visible interval. */
  contiguous: boolean;
  pendingCompress?: BranchMessageNode;
  /** Latest compression has not yet been reflected in a retained assistant usage sample. */
  awaitingPostCompressionUsage: boolean;
  /** Latest raw standard entry was omitted by a context edit (e.g. auto-retry). */
  hasOmittedTail: boolean;

  orderedMessages: BranchMessageNode[];
  byEntryId: Map<string, BranchMessageNode>;
  blocksById: Map<string, HydratedDcpBlock>;
  byAlias: Map<string, TimelineSlot>;
  /** Only roots are visible. Covered nodes remain addressable by alias for diagnostics. */
  timelineSlots: TimelineSlot[];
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
  const edits = new Map<string, Extract<SessionEntry, { type: "context_edit" }>>();
  for (let i = visibleStart; i < branchEntries.length; i++) {
    const entry = branchEntries[i];
    if (entry?.type === "context_edit") edits.set(entry.targetId, entry);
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
 * - Each retained message has one owner, even for duplicate or cyclic child references.
 */
export function buildRuntimeStateFromBranch(
  branchEntries: SessionEntry[],
  leafId: string | null = null,
): DcpRuntimeState {
  const orderedMessages: BranchMessageNode[] = [];
  const byEntryId = new Map<string, BranchMessageNode>();
  const byAlias = new Map<string, TimelineSlot>();
  const blocksById = new Map<string, HydratedDcpBlock>();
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
      const edit = edits.get(entry.id);
      const replacement = edit?.replacement;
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
        editId: edit?.id,
        alias,
        start: index,
        end: index + 1,
        human: false,
        laterTurns: 0,
        slotIndex: -1,
        exchanges: [],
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
        slotIndex: -1,
        textLength: record.title.length + record.summary.length + 64,
        start: Infinity,
        end: 0,
        count: 0,
        alias: `b${blocksById.size + 1}`,
        entryId: String(entry.id),
      };
      blocksById.set(block.blockId, block);
      byAlias.set(block.alias, block);
    }
  }

  linkBlocks(blocksById, byEntryId);
  return {
    leafId,
    branchEntryCount: branchEntries.length,
    nudgesByAfterEntryId,
    ...buildTimeline(orderedMessages, nonHumanUserEntryIds),
    awaitingPostCompressionUsage,
    hasOmittedTail,
    orderedMessages,
    byEntryId,
    blocksById,
    byAlias,
    pendingCompress: linkTools(orderedMessages),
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
        if (nested && nested !== block && !contains(nested, block)) nested.parent = block;
      }
    }
  }
}

function contains(block: HydratedDcpBlock, node: TimelineSlot) {
  for (let current = node.parent; current; current = current.parent)
    if (current === block) return true;
  return false;
}

/** Invalid sparse records must never reveal intervening text, even in recall. */
export function messagesOf(history: DcpRuntimeState, block: HydratedDcpBlock) {
  const messages = history.orderedMessages.slice(block.start, block.end);
  return messages.length === block.count
    ? messages
    : messages.filter((node) => contains(block, node));
}

function include(block: HydratedDcpBlock, child: TimelineSlot) {
  block.start = Math.min(block.start, child.start);
  block.end = Math.max(block.end, child.end);
  block.count += child.kind === "message" ? 1 : child.count;
}

// Discover each owner path once. The reverse order is child-before-parent even for
// imported forward references. Only roots need to be contiguous to project safely.
function buildTimeline(messages: BranchMessageNode[], nonHuman: Set<string>) {
  const timelineSlots: TimelineSlot[] = [];
  const owners: HydratedDcpBlock[] = [];
  let assistantSteps = 0;
  for (const node of messages) {
    node.human = node.message.role === "user" && !nonHuman.has(node.entryId);
    if (node.human) assistantSteps = 0;
    if (node.message.role === "assistant") assistantSteps++;

    let root: TimelineSlot = node;
    const path: HydratedDcpBlock[] = [];
    while (root.parent && root.slotIndex < 0) {
      root = root.parent;
      if (root.slotIndex < 0) path.push(root);
    }
    if (root.slotIndex < 0) {
      root.slotIndex = timelineSlots.length;
      timelineSlots.push(root);
    }
    node.slotIndex = root.slotIndex;
    for (const block of path.reverse()) {
      block.slotIndex = root.slotIndex;
      owners.push(block);
    }
    if (node.parent) include(node.parent, node);
  }
  let contiguous = true;
  for (const block of owners.reverse()) {
    if (block.parent) {
      include(block.parent, block);
      block.slotIndex = -1;
    } else if (block.count !== block.end - block.start) contiguous = false;
  }
  // Pressure counts raw assistant steps, but pruning protects only visible human turns.
  let turns = 0;
  for (let i = timelineSlots.length - 1; i >= 0; i--) {
    const slot = timelineSlots[i];
    if (slot.kind !== "message") continue;
    slot.laterTurns = turns;
    if (slot.human) turns++;
  }
  return { timelineSlots, contiguous, assistantSteps };
}

// Keep one result list per ID, not a copy per occurrence of a reused call ID.
// Results point back to the last caller, matching the host's ID lookup.
function linkTools(messages: BranchMessageNode[]) {
  const exchanges = new Map<string, ToolExchange>();
  function exchange(id: string): ToolExchange {
    const group = exchanges.get(id) ?? { results: [] };
    exchanges.set(id, group);
    return group;
  }
  let pending: BranchMessageNode | undefined;
  for (const node of messages) {
    const { message } = node;
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    const group = exchange(message.toolCallId);
    group.results.push(node);
    node.exchanges.push(group);
  }
  for (const node of messages) {
    for (const call of toolCalls(node.message)) {
      if (typeof call.id !== "string") continue;
      const group = exchange(call.id);
      group.caller = node;
      node.exchanges.push(group);
      if (!group.results.length && call.name === "compress") pending = node;
    }
  }
  return pending;
}

export function getTopLevelBlocks(state: DcpRuntimeState): HydratedDcpBlock[] {
  return state.timelineSlots.filter((slot) => slot.kind === "block");
}
