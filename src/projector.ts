import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isHumanUserMessage } from "./tree-store.ts";
import { BASE_PROTECTED_TOOLS } from "./config.ts";
import {
  createNudgeEvent,
  evaluateNudgePressure,
  type DcpNudgeTracker,
  type NudgePressure,
} from "./nudges.ts";
import { stripAssistantMessageEcho } from "./strip.ts";
import {
  type DcpContextUsage,
  type DcpNudgeEventV1,
  type DcpRuntimeState,
  type HydratedDcpBlock,
  type MessageContentBlock,
  type PiDcpConfig,
  type StandardAgentMessage,
  type VisibleContextBlock,
  isStandardAgentMessage,
} from "./types.ts";

const PURGE_ERROR_ARG_THRESHOLD = 500;

type TaggedMessage =
  | { kind: "synthetic_block"; alias: string; message: StandardAgentMessage }
  | {
      kind: "active_message";
      alias: string;
      entryId: string;
      msgIdx: number;
      message: StandardAgentMessage;
    }
  | { kind: "passthrough"; message: AgentMessage };

export interface ProjectContextOptions {
  contextUsage?: DcpContextUsage;
  modelKey?: string;
  nudgeTracker?: DcpNudgeTracker;
  requiresAssistantAfterToolResult?: boolean;
  /** Whether the `codemode` tool is currently active in the session (gates codemode-only tips). */
  codemodeActive?: boolean;
  /** Clock input supplied by the caller only for a new durable event. */
  createdAt?: number;
}

export interface NudgeProjectionPlan {
  /** Base projection including only previously persisted reminders. */
  messages: AgentMessage[];
  /** Logical, visible text bodies; no synthetic headers, markers or reminders. */
  visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>;
  pendingNudge?: DcpNudgeEventV1;
  pressure?: NudgePressure;
}

/** Apply a persisted event to its anchor in a projection, never to durable messages. */
export function deliverNudge(
  messages: AgentMessage[],
  anchorIndex: number,
  event: DcpNudgeEventV1,
): AgentMessage[] {
  const anchor = messages[anchorIndex];
  if (!isStandardAgentMessage(anchor)) return messages;
  const result = messages.slice();
  if (event.deliveryStrategy === "tail-append") {
    result[anchorIndex] = appendTextToMessage(anchor, `\n\n${event.text}`);
  } else {
    result.splice(anchorIndex + 1, 0, {
      role: "user",
      content: [{ type: "text", text: event.text }],
      timestamp: event.createdAt,
    });
  }
  return result;
}

function deepCloneMessage<T>(message: T): T {
  return structuredClone(message);
}

/**
 * Replaces a message's content while preserving every other field.
 * SAFETY: the three standard roles share the `role`/`content`/`timestamp` shape;
 * widening the union to `{...msg, content}` keeps one of them and only swaps content.
 */
function withContent(
  message: StandardAgentMessage,
  content: string | MessageContentBlock[],
): StandardAgentMessage {
  return { ...message, content } as StandardAgentMessage;
}

/**
 * Recursively canonicalizes JSON values by sorting object keys deterministically.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

/** A textual view of the same content the request carries, not a read of the raw log.
 * Structured tool calls are rendered as inert text; thinking and images are not copied.
 */
function visibleMessageText(message: StandardAgentMessage): string | undefined {
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push(block.text);
    else if (block.type === "toolCall") {
      try {
        parts.push(`[toolCall:${block.name}] ${JSON.stringify(block.arguments ?? {})}`);
      } catch {
        // An unrenderable content block is not a textual reference target.
      }
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

/** Visible prose text only (excludes structured `[toolCall:...]` blocks). */
function visibleMessageProseText(message: StandardAgentMessage): string | undefined {
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push(block.text);
  }
  return parts.length ? parts.join("\n") : undefined;
}

export function buildBlockPlaceholderText(block: HydratedDcpBlock): string {
  return `[DCP Block #${block.alias} | depth:${block.depth} | priority:${block.priority} | covers ${block.coveredMessageCount} msgs | ${block.title}]\n${block.summary}`;
}

function appendTextToMessage(message: StandardAgentMessage, suffix: string): StandardAgentMessage {
  const cloned = deepCloneMessage(message);
  const content = cloned.content;

  if (typeof content === "string") {
    return withContent(cloned, `${content}${suffix}`);
  }
  if (Array.isArray(content)) {
    // Append to the last text block if present; otherwise push a new text block
    const blocks = [...(content as MessageContentBlock[])];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const blk = blocks[i];
      if (blk && blk.type === "text" && typeof (blk as { text?: unknown }).text === "string") {
        blocks[i] = {
          ...blk,
          text: `${(blk as { text: string }).text}${suffix}`,
        } as MessageContentBlock;
        return withContent(cloned, blocks);
      }
    }
    blocks.push({ type: "text", text: suffix.trimStart() });
    return withContent(cloned, blocks);
  }
  return withContent(cloned, [{ type: "text", text: suffix.trimStart() }]);
}

function prependTextToUserMessage(
  message: StandardAgentMessage,
  prefix: string,
): StandardAgentMessage {
  const cloned = deepCloneMessage(message);
  const content = cloned.content;

  if (typeof content === "string") {
    return withContent(cloned, `${prefix}\n\n---\n\n${content}`);
  }
  if (Array.isArray(content)) {
    return withContent(cloned, [
      { type: "text", text: `${prefix}\n\n---\n\n` },
      ...(content as MessageContentBlock[]),
    ]);
  }
  return withContent(cloned, `${prefix}`);
}

function extractWritePath(args: Record<string, unknown> | undefined): string | null {
  if (!args || typeof args !== "object") return null;
  const candidate = args.path ?? args.file_path ?? args.filePath;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim().replace(/^@/, "")
    : null;
}

/**
 * Stage 2: Optional stateless passive pruning on active uncompressed messages only.
 * Never mutates inputs; protects the most recent `protectedRecentTurns` user turns
 * and any tool listed in `protectedTools` (always including `compress`).
 */
function applyPassivePruning(
  items: TaggedMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig["passivePruning"],
): TaggedMessage[] {
  if (!config.enabled) return items;

  const protectedToolSet = new Set<string>([
    ...BASE_PROTECTED_TOOLS,
    ...(config.protectedTools ?? []),
  ]);

  // Assign turn index to each item (extension notifications do not age protected turns)
  const turnIndices: number[] = [];
  let currentTurn = 0;
  for (const item of items) {
    if (
      item.kind === "active_message" &&
      isHumanUserMessage(state, state.orderedMessages[item.msgIdx])
    ) {
      currentTurn++;
    }
    turnIndices.push(currentTurn);
  }
  const latestTurn = currentTurn;
  const isProtected = (idx: number): boolean => {
    if (items[idx].kind !== "active_message") return true;
    if (config.protectedRecentTurns <= 0) return false;
    return latestTurn - turnIndices[idx] < config.protectedRecentTurns;
  };

  // Build map from toolCallId -> { assistantItemIdx, toolName, args }
  const callInfoById = new Map<
    string,
    { itemIdx: number; blockIdx: number; toolName: string; args: Record<string, unknown> }
  >();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== "active_message" || item.message.role !== "assistant") continue;
    if (!Array.isArray(item.message.content)) continue;
    for (let b = 0; b < item.message.content.length; b++) {
      const blk = item.message.content[b];
      if (blk && blk.type === "toolCall" && typeof blk.id === "string") {
        callInfoById.set(blk.id, {
          itemIdx: i,
          blockIdx: b,
          toolName: typeof blk.name === "string" ? blk.name : "",
          args:
            blk.arguments && typeof blk.arguments === "object"
              ? (blk.arguments as Record<string, unknown>)
              : {},
        });
      }
    }
  }

  // Clone items so Stage 2 remains strictly pure
  const result: TaggedMessage[] = items.map((item): TaggedMessage => {
    if (item.kind === "passthrough") {
      return { kind: "passthrough", message: deepCloneMessage(item.message) };
    }
    if (item.kind === "synthetic_block") {
      return {
        kind: "synthetic_block",
        alias: item.alias,
        message: deepCloneMessage(item.message),
      };
    }
    return {
      kind: "active_message",
      alias: item.alias,
      entryId: item.entryId,
      msgIdx: item.msgIdx,
      message: deepCloneMessage(item.message),
    };
  });

  // Rule 1: Deduplication — identical (toolName + canonical args), keep only latest toolResult
  if (config.deduplicateTools) {
    const signatureToResultIndices = new Map<string, number[]>();
    for (let i = 0; i < result.length; i++) {
      const item = result[i];
      if (item.kind !== "active_message" || item.message.role !== "toolResult") continue;
      const callId = item.message.toolCallId;
      if (typeof callId !== "string") continue;
      const callInfo = callInfoById.get(callId);
      if (!callInfo) continue;
      if (protectedToolSet.has(callInfo.toolName)) continue;

      const sig = `${callInfo.toolName}::${canonicalJson(callInfo.args)}`;
      const list = signatureToResultIndices.get(sig) ?? [];
      list.push(i);
      signatureToResultIndices.set(sig, list);
    }

    for (const indices of signatureToResultIndices.values()) {
      if (indices.length <= 1) continue;
      // Keep the last occurrence; prune earlier ones that are outside protectedRecentTurns
      for (let k = 0; k < indices.length - 1; k++) {
        const idx = indices[k];
        if (isProtected(idx)) continue;
        const dedupTarget = result[idx];
        if (dedupTarget.kind !== "active_message") continue;
        dedupTarget.message = withContent(dedupTarget.message, [
          {
            type: "text",
            text: "[DCP deduped: identical call superseded by later output]",
          },
        ]);
      }
    }
  }

  // Rule 2: Supersede Writes — earlier `write` calls to the same file path have `content` replaced
  if (config.supersedeWrites && !protectedToolSet.has("write")) {
    const pathToWriteCalls = new Map<string, Array<{ itemIdx: number; blockIdx: number }>>();
    for (let i = 0; i < result.length; i++) {
      const item = result[i];
      if (item.kind !== "active_message" || item.message.role !== "assistant") continue;
      if (!Array.isArray(item.message.content)) continue;
      for (let b = 0; b < item.message.content.length; b++) {
        const blk = item.message.content[b];
        if (blk && blk.type === "toolCall" && blk.name === "write") {
          const filePath = extractWritePath(blk.arguments as Record<string, unknown> | undefined);
          if (!filePath) continue;
          const list = pathToWriteCalls.get(filePath) ?? [];
          list.push({ itemIdx: i, blockIdx: b });
          pathToWriteCalls.set(filePath, list);
        }
      }
    }

    for (const calls of pathToWriteCalls.values()) {
      if (calls.length <= 1) continue;
      for (let k = 0; k < calls.length - 1; k++) {
        const { itemIdx, blockIdx } = calls[k];
        if (isProtected(itemIdx)) continue;
        const writeTarget = result[itemIdx];
        if (writeTarget.kind !== "active_message") continue;
        if (!Array.isArray(writeTarget.message.content)) continue;
        const contentArr = writeTarget.message.content as MessageContentBlock[];
        const blk = contentArr[blockIdx];
        if (blk && blk.type === "toolCall" && blk.arguments && typeof blk.arguments === "object") {
          const args = blk.arguments as Record<string, unknown>;
          if ("content" in args) {
            args.content = "[DCP superseded: file later overwritten]";
          }
        }
      }
    }
  }

  // Rule 3: Purge Errors — for isError toolResults older than purgeErrorAfterTurns,
  // keep error result text itself, purge large (>500 chars) input args in corresponding toolCall
  if (config.purgeErrors) {
    const threshold = Math.max(1, config.purgeErrorAfterTurns);
    for (let i = 0; i < result.length; i++) {
      const item = result[i];
      if (item.kind !== "active_message" || item.message.role !== "toolResult") continue;
      if (item.message.isError !== true) continue;
      if (isProtected(i)) continue;

      const ageTurns = latestTurn - turnIndices[i];
      if (ageTurns < threshold) continue;

      const callId = item.message.toolCallId;
      if (typeof callId !== "string") continue;
      const callInfo = callInfoById.get(callId);
      if (!callInfo || isProtected(callInfo.itemIdx)) continue;
      if (protectedToolSet.has(callInfo.toolName)) continue;

      const callTarget = result[callInfo.itemIdx];
      if (callTarget.kind !== "active_message") continue;
      if (!Array.isArray(callTarget.message.content)) continue;
      const contentArr = callTarget.message.content as MessageContentBlock[];
      const blk = contentArr[callInfo.blockIdx];
      if (blk && blk.type === "toolCall" && blk.arguments && typeof blk.arguments === "object") {
        const args = blk.arguments as Record<string, unknown>;
        for (const [key, val] of Object.entries(args)) {
          if (typeof val === "string" && val.length > PURGE_ERROR_ARG_THRESHOLD) {
            args[key] = `[DCP purged: input of failed call older than ${threshold} turns]`;
          }
        }
      }
    }
  }

  return result;
}

type BranchNode = DcpRuntimeState["orderedMessages"][number];

/** Identity fields preserved by content-only transforms (e.g. pi-lens edits). */
function messageIdentity(message: StandardAgentMessage): string {
  const toolIds =
    message.role === "toolResult"
      ? [message.toolCallId]
      : message.role === "assistant" && Array.isArray(message.content)
        ? message.content.flatMap((b) => (b?.type === "toolCall" ? [b.id] : []))
        : [];
  return JSON.stringify([message.role, message.timestamp, toolIds]);
}

function groupBy<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

/**
 * Align the persisted standard messages as an ordered subsequence of the request.
 * Other extensions may inject or convert messages (e.g. pi-bump's invisible Continue).
 * Such messages have no DCP entry ID: they can be covered by a block's interval,
 * but never independently tagged or used as durable nudge anchors.
 * Missing, reordered or ambiguous persisted identities still fail closed.
 */
function alignBranchMessages(
  inputMessages: AgentMessage[],
  nodes: BranchNode[],
): Map<number, BranchNode> | undefined {
  const candidates = inputMessages.flatMap((message, index) =>
    isStandardAgentMessage(message) ? [{ message, index }] : [],
  );
  const byIdentity = groupBy(candidates, ({ message }) => messageIdentity(message));
  const expected = groupBy(nodes, ({ message }) => messageIdentity(message));
  const positions = new Map<string, number>();

  for (const [identity, originals] of expected) {
    const matches = byIdentity.get(identity);
    if (!matches || matches.length < originals.length) return undefined;
    if (originals.length === 1 && matches.length === 1) {
      positions.set(originals[0].entryId, matches[0].index);
      continue;
    }

    // Timestamp collisions are possible, especially with parallel tool results or
    // injected user messages. Use exact content only to disambiguate collisions;
    // the normal unique-identity path still permits content-only transforms.
    const byContent = groupBy(matches, ({ message }) => canonicalJson(message.content));
    const expectedContent = groupBy(originals, ({ message }) => canonicalJson(message.content));
    for (const [content, group] of expectedContent) {
      const matching = byContent.get(content);
      // Extra identical candidates are indistinguishable from the durable message.
      if (!matching || matching.length !== group.length) return undefined;
      for (let i = 0; i < group.length; i++) {
        positions.set(group[i].entryId, matching[i].index);
      }
    }
  }

  const aligned = new Map<number, BranchNode>();
  let previous = -1;
  for (const node of nodes) {
    const index = positions.get(node.entryId);
    if (index === undefined || index <= previous) return undefined;
    aligned.set(index, node);
    previous = index;
  }
  return aligned;
}

type FoldInterval = { block: HydratedDcpBlock; start: number; end: number };

/**
 * A persisted block owns an inclusive runtime interval, not just a set of
 * matched messages. Its first/last surviving leaf entries anchor the interval;
 * intervening injected conversation messages are covered without assigning IDs.
 * Reject corrupt overlapping/non-contiguous ownership before removing anything.
 */
function resolveFoldIntervals(
  aligned: Map<number, BranchNode>,
  state: DcpRuntimeState,
): Map<number, FoldInterval> | undefined {
  const intervals = new Map<string, FoldInterval>();
  const ownerAt = new Map<number, string>();
  for (const [index, node] of aligned) {
    const block = state.entryToBlockChain.get(node.entryId)?.at(-1);
    if (!block) continue;
    ownerAt.set(index, block.blockId);
    const range = intervals.get(block.blockId);
    if (range) range.end = index;
    else intervals.set(block.blockId, { block, start: index, end: index });
  }

  const byStart = new Map<number, FoldInterval>();
  let previousEnd = -1;
  for (const range of intervals.values()) {
    if (range.start <= previousEnd) return undefined;
    for (let i = range.start; i <= range.end; i++) {
      if (aligned.has(i) && ownerAt.get(i) !== range.block.blockId) return undefined;
    }
    byStart.set(range.start, range);
    previousEnd = range.end;
  }
  return byStart;
}

/** No halfway tool batch may be split by a standalone reminder. */
function isSafeBoundary(messages: StandardAgentMessage[]): boolean {
  const tail = messages.at(-1);
  if (!tail) return false;
  if (tail.role === "user") return true;
  const resultIds = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "toolResult") {
      if (!message.toolCallId || resultIds.has(message.toolCallId)) return false;
      resultIds.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
    if (message.stopReason === "error" || message.stopReason === "aborted") return false;
    const callIds = message.content.flatMap((b) => (b?.type === "toolCall" ? [b.id] : []));
    return callIds.length === resultIds.size && callIds.every((id) => resultIds.delete(id));
  }
  return false;
}

/** Pure projection plus optional proposed write; no tracker mutation, clock read or I/O. */
export function planContextProjection(
  inputMessages: AgentMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  options: ProjectContextOptions = {},
): NudgeProjectionPlan {
  const standard = inputMessages.filter(isStandardAgentMessage);
  const aligned = alignBranchMessages(inputMessages, state.orderedMessages);
  if (!aligned) {
    // Never fold, tag or replay against a guessed durable identity.
    return { messages: inputMessages };
  }

  const intervals = resolveFoldIntervals(aligned, state);
  if (!intervals) return { messages: inputMessages };

  // Stage 1: Fold inclusive runtime intervals in place, preserving order outside them.
  const stage1: TaggedMessage[] = [];
  let coveredThrough = -1;

  for (let i = 0; i < inputMessages.length; i++) {
    const rawMsg = inputMessages[i];
    if (i <= coveredThrough) {
      // System messages carry Pi's prompt/tool configuration, not conversational
      // history. Preserve control-plane updates in their original traversal order.
      if (rawMsg.role === "system") {
        stage1.push({ kind: "passthrough", message: deepCloneMessage(rawMsg) });
      }
      continue;
    }

    const interval = intervals.get(i);
    if (interval) {
      const { block, end } = interval;
      stage1.push({
        kind: "synthetic_block",
        alias: block.alias,
        message: {
          role: "user",
          content: buildBlockPlaceholderText(block),
          timestamp: block.createdAt,
        },
      });
      coveredThrough = end;
      continue;
    }

    const node = aligned.get(i);
    if (node && isStandardAgentMessage(rawMsg)) {
      const cloned = deepCloneMessage(rawMsg);
      const cleaned = cloned.role === "assistant" ? stripAssistantMessageEcho(cloned) : cloned;
      stage1.push({
        kind: "active_message",
        alias: node.alias,
        entryId: node.entryId,
        msgIdx: node.index,
        message: cleaned,
      });
    } else {
      // Unmatched messages outside folded intervals keep their original order and no DCP ID.
      stage1.push({ kind: "passthrough", message: deepCloneMessage(rawMsg) });
    }
  }

  // Capture logical block/user bodies BEFORE role normalization merges their boundaries.
  // Non-user messages are refreshed after passive pruning below.
  const visibleBlocks = config.inlineReferences?.enabled
    ? new Map<string, VisibleContextBlock>()
    : undefined;
  if (visibleBlocks) {
    for (const item of stage1) {
      if (item.kind === "synthetic_block") {
        const id = state.blockAliasToId.get(item.alias);
        const block = id && state.blocksById.get(id);
        if (block) {
          visibleBlocks.set(item.alias, {
            kind: "block",
            id: block.blockId,
            text: block.summary,
            proseText: block.summary,
          });
        }
      } else if (item.kind === "active_message" && item.message.role === "user") {
        const text = visibleMessageText(item.message);
        if (text !== undefined) {
          const proseText = visibleMessageProseText(item.message);
          visibleBlocks.set(item.alias, {
            kind: "message",
            id: item.entryId,
            text,
            ...(proseText !== undefined ? { proseText } : {}),
          });
        }
      }
    }
  }

  // Stage 1b: Adjacent role normalization for synthetic blocks
  // Prevents consecutive `user`-role messages when multiple top-level blocks are adjacent
  // or when a synthetic block immediately precedes an active `user` message.
  const normalized: TaggedMessage[] = [];
  for (const item of stage1) {
    const prev = normalized[normalized.length - 1];
    if (item.kind === "synthetic_block" && prev?.kind === "synthetic_block") {
      prev.message = withContent(
        prev.message,
        `${String(prev.message.content)}\n\n---\n\n${String(item.message.content)}`,
      );
    } else if (
      item.kind === "active_message" &&
      item.message.role === "user" &&
      prev?.kind === "synthetic_block"
    ) {
      // Merge the synthetic block summary header above the active user message so role alternation stays valid
      // while preserving item.alias and item.entryId for Stage 3/4.
      normalized[normalized.length - 1] = {
        kind: "active_message",
        alias: item.alias,
        entryId: item.entryId,
        msgIdx: item.msgIdx,
        message: prependTextToUserMessage(item.message, String(prev.message.content)),
      };
    } else {
      normalized.push(item);
    }
  }

  // Stage 2: Optional stateless passive pruning (only on active uncompressed messages)
  const stage2 = applyPassivePruning(normalized, state, config.passivePruning);
  if (visibleBlocks) {
    for (const item of stage2) {
      if (item.kind !== "active_message" || item.message.role === "user") continue;
      const text = visibleMessageText(item.message);
      if (text !== undefined) {
        const proseText = visibleMessageProseText(item.message);
        visibleBlocks.set(item.alias, {
          kind: "message",
          id: item.entryId,
          text,
          ...(proseText !== undefined ? { proseText } : {}),
        });
      }
    }
  }

  // Stage 3: Short alias marker injection (\n@mN@) on active messages only
  const stage3: TaggedMessage[] = stage2.map((item) => {
    if (item.kind === "active_message" && item.alias) {
      return {
        ...item,
        message: appendTextToMessage(item.message, `\n@${item.alias}@`),
      };
    }
    return item;
  });

  // Replay only at surviving Stage 1 slots. Do this after pruning/tagging so event text
  // is never pruned, normalized with a block/user, or tagged as a persistent message.
  const messages: AgentMessage[] = [];
  for (const item of stage3) {
    let message = item.message;
    const siblings: AgentMessage[] = [];
    if (item.kind === "active_message") {
      for (const event of state.nudgesByAfterEntryId.get(item.entryId) ?? []) {
        const [anchor, sibling] = deliverNudge([message], 0, event);
        message = anchor;
        if (sibling) siblings.push(sibling);
      }
    }
    messages.push(message, ...siblings);
  }

  const { contextUsage, nudgeTracker, modelKey, createdAt } = options;
  const tail = stage3.at(-1);
  const projection = visibleBlocks ? { messages, visibleBlocks } : { messages };
  // Pi still measures the pre-fold prompt until a later assistant reports usage.
  // Keep replaying anchored reminders, but neither plan a new one nor advance the watermark.
  if (
    state.awaitingPostCompressionUsage ||
    !contextUsage ||
    !nudgeTracker ||
    tail?.kind !== "active_message"
  ) {
    return projection;
  }
  const pressure = evaluateNudgePressure(state, config, nudgeTracker, contextUsage, modelKey);
  if (
    createdAt === undefined ||
    state.nudgesByAfterEntryId.has(tail.entryId) ||
    // Recovery omits the failed assistant/tool batch. Even if this reveals a different
    // anchor, it is a retry of the preceding request, not a new delivery opportunity.
    state.hasOmittedTail ||
    !isSafeBoundary(standard)
  )
    return { ...projection, pressure };

  const strategy =
    options.requiresAssistantAfterToolResult && tail.message.role === "toolResult"
      ? "tail-append"
      : "user-event";
  const pendingNudge = createNudgeEvent(
    tail.entryId,
    strategy,
    state,
    config,
    pressure,
    createdAt,
    modelKey,
    options.codemodeActive,
  );
  return { ...projection, pressure, pendingNudge };
}

/** Read-only projection for callers that do not commit new reminders. */
export function projectContextMessages(
  inputMessages: AgentMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
): AgentMessage[] {
  return planContextProjection(inputMessages, state, config).messages;
}
