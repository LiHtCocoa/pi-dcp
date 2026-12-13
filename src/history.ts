import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildSessionProjection, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { checkpoint, recall, type Edge } from "./kernel.ts";
import {
  computeMessageTextLength,
  isStandardAgentMessage,
  toolCalls,
  type StandardAgentMessage,
} from "./messages.ts";
import {
  Block,
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  Nudge,
  Origin,
  type DcpBlockRecord,
  type DcpNudgeEventV1,
} from "./protocol.ts";

export interface Span {
  start: number;
  end: number;
}
interface NodeBase extends Span {
  alias: string;
  entryId: string;
  parent?: HydratedDcpBlock;
  slotIndex: number;
  textLength: number;
}
export interface HydratedDcpBlock extends DcpBlockRecord, NodeBase {
  kind: "block";
  count: number;
}
export interface BranchMessageNode extends NodeBase {
  kind: "message";
  editId?: string;
  human: boolean;
  laterTurns: number;
  timestamp: number;
  message: StandardAgentMessage;
}
export type TimelineSlot = BranchMessageNode | HydratedDcpBlock;
export type DcpRuntimeState = ReturnType<typeof buildRuntimeStateFromBranch>;

export function topLevel(node: TimelineSlot): TimelineSlot {
  while (node.parent) node = node.parent;
  return node;
}

export function ancestors(node?: TimelineSlot): HydratedDcpBlock[] {
  const chain: HydratedDcpBlock[] = [];
  for (let b = node?.parent; b; b = b.parent) chain.push(b);
  return chain;
}

const contains = (block: HydratedDcpBlock, node: TimelineSlot) => ancestors(node).includes(block);

export const messagesOf = (history: DcpRuntimeState, block: HydratedDcpBlock) =>
  recall(history.orderedMessages, block, (node) => contains(block, node));

function include(block: HydratedDcpBlock, child: TimelineSlot) {
  block.start = Math.min(block.start, child.start);
  block.end = Math.max(block.end, child.end);
  block.count += child.kind === "message" ? 1 : child.count;
}

function hasUsage(m: StandardAgentMessage): boolean {
  if (m.role !== "assistant" || m.stopReason === "error" || m.stopReason === "aborted" || !m.usage)
    return false;
  const u = m.usage;
  const total =
    u.totalTokens || (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
  return Number.isFinite(total) && total > 0;
}

export function buildRuntimeStateFromBranch(
  branchEntries: SessionEntry[],
  leafId: string | null = null,
  revision = branchEntries.length,
) {
  const seen = new Set<string>();
  const path = branchEntries.map((e, i) => {
    if (seen.has(e.id)) throw new Error("Duplicate Pi entry ID");
    seen.add(e.id);
    const parentId = branchEntries[i - 1]?.id ?? null;
    return e.parentId === parentId ? e : { ...e, parentId };
  });
  const retained = new Map<string, AgentMessage | undefined>();
  const edits = new Map<string, string>();
  for (const { sourceEntry: e, messages } of buildSessionProjection(path).entries) {
    if (e.type === "context_edit") edits.set(e.targetId, e.id);
    if (e.type === "message") retained.set(e.id, messages[0]);
  }

  const orderedMessages: BranchMessageNode[] = [];
  const byEntryId = new Map<string, BranchMessageNode>();
  const byAlias = new Map<string, TimelineSlot>();
  const blocksById = new Map<string, HydratedDcpBlock>();
  const nudgesByAfterEntryId = new Map<string, DcpNudgeEventV1[]>();
  const nonHuman = new Set<string>();
  let [msgCounter, hasOmittedTail, awaitingPostCompressionUsage] = [0, false, false];

  for (const e of branchEntries) {
    if (e.type === "message" && isStandardAgentMessage(e.message)) {
      const alias = `m${++msgCounter}`;
      if (!retained.has(e.id)) continue;
      const message = retained.get(e.id);
      hasOmittedTail = !message;
      if (!isStandardAgentMessage(message)) continue;
      if (hasUsage(e.message)) awaitingPostCompressionUsage = false;
      const idx = orderedMessages.length;
      const node: BranchMessageNode = {
        kind: "message",
        entryId: e.id,
        editId: edits.get(e.id),
        alias,
        start: idx,
        end: idx + 1,
        human: false,
        laterTurns: 0,
        slotIndex: -1,
        timestamp: Number.isFinite(message.timestamp)
          ? message.timestamp
          : Date.parse(e.timestamp ?? "") || 0,
        message,
        textLength: computeMessageTextLength(message),
      };
      orderedMessages.push(node);
      byAlias.set(alias, node);
      byEntryId.set(e.id, node);
    } else if (e.type === "custom") {
      const d = e.data;
      if (e.customType === DCP_NUDGE_CUSTOM_TYPE && Check(Nudge, d)) {
        const list = nudgesByAfterEntryId.get(d.afterEntryId) ?? [];
        if (!list.some((p) => p.requestKey === d.requestKey)) {
          list.push(d);
          nudgesByAfterEntryId.set(d.afterEntryId, list);
        }
      } else if (e.customType === DCP_USER_ORIGIN_CUSTOM_TYPE && Check(Origin, d)) {
        nonHuman.add(d.entryId);
      } else if (
        e.customType === DCP_CUSTOM_TYPE &&
        Check(Block, d) &&
        !blocksById.has(d.blockId)
      ) {
        awaitingPostCompressionUsage = true;
        const block: HydratedDcpBlock = {
          ...d,
          kind: "block",
          slotIndex: -1,
          textLength: d.title.length + d.summary.length + 64,
          start: Infinity,
          end: 0,
          count: 0,
          alias: `b${blocksById.size + 1}`,
          entryId: String(e.id),
        };
        blocksById.set(block.blockId, block);
        byAlias.set(block.alias, block);
      }
    }
  }

  for (const b of blocksById.values()) {
    for (const c of b.children) {
      if (c.kind === "message") {
        const n = byEntryId.get(c.id);
        if (n && (!n.parent || b.depth < n.parent.depth)) n.parent = b;
      } else {
        const nested = blocksById.get(c.id);
        if (nested && nested !== b && !contains(nested, b)) nested.parent = b;
      }
    }
  }

  const timelineSlots: TimelineSlot[] = [];
  const owners: HydratedDcpBlock[] = [];
  const callers = new Map<string, BranchMessageNode>();
  const completed = new Set<string>();
  const pending: [string, BranchMessageNode][] = [];
  let assistantSteps = 0;

  for (const n of orderedMessages) {
    n.human = n.message.role === "user" && !nonHuman.has(n.entryId);
    if (n.human) assistantSteps = 0;
    if (n.message.role === "assistant") assistantSteps++;
    for (const { id, name } of toolCalls(n.message)) {
      if (typeof id !== "string") continue;
      callers.set(id, n);
      if (name === "compress") pending.push([id, n]);
    }
    if (n.message.role === "toolResult") completed.add(n.message.toolCallId);

    let root: TimelineSlot = n;
    const chain: HydratedDcpBlock[] = [];
    while (root.parent && root.slotIndex < 0) {
      root = root.parent;
      if (root.slotIndex < 0) chain.push(root);
    }
    if (root.slotIndex < 0) {
      root.slotIndex = timelineSlots.length;
      timelineSlots.push(root);
    }
    n.slotIndex = root.slotIndex;
    for (const b of chain.reverse()) {
      b.slotIndex = root.slotIndex;
      owners.push(b);
    }
    if (n.parent) include(n.parent, n);
  }
  const edges: Edge[] = orderedMessages.flatMap((n) => {
    const c = n.message.role === "toolResult" ? callers.get(n.message.toolCallId) : undefined;
    return c ? [[c, n]] : [];
  });
  for (const b of owners.reverse()) {
    if (b.parent) {
      include(b.parent, b);
      b.slotIndex = -1;
    }
  }
  let turns = 0;
  for (let i = timelineSlots.length - 1; i >= 0; i--) {
    const s = timelineSlots[i];
    if (s.kind !== "message") continue;
    s.laterTurns = turns;
    if (s.human) turns++;
  }

  const kernel = checkpoint(timelineSlots, orderedMessages, revision, edges);
  return {
    leafId,
    branchEntryCount: branchEntries.length,
    nudgesByAfterEntryId,
    timelineSlots,
    assistantSteps,
    contiguous: !!kernel,
    kernel,
    edges,
    awaitingPostCompressionUsage,
    hasOmittedTail,
    orderedMessages,
    byEntryId,
    blocksById,
    byAlias,
    pendingCompress: pending.findLast(([id]) => !completed.has(id))?.[1],
  };
}
