import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isHumanUserMessage, topLevel } from "./tree-store.ts";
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

/** Pruning placeholders: the only text a superseded slot is ever replaced with. */
const DEDUPED_RESULT_TEXT = "[DCP deduped: identical call superseded by later output]";
const SUPERSEDED_WRITE_TEXT = "[DCP superseded: file later overwritten]";

/**
 * One slot of the projected conversation. Only `active_message` slots carry a durable entry id,
 * so they alone may anchor a replayed reminder or receive an alias marker.
 */
type TaggedMessage =
  | { kind: "synthetic_block"; message: StandardAgentMessage }
  | {
      kind: "active_message";
      node: BranchNode;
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
    result[anchorIndex] = withAppendedText(structuredClone(anchor), `\n\n${event.text}`);
  } else {
    result.splice(anchorIndex + 1, 0, {
      role: "user",
      content: [{ type: "text", text: event.text }],
      timestamp: event.createdAt,
    });
  }
  return result;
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

/**
 * A textual view of the same content the request carries, not a read of the raw log.
 * `proseOnly` drops structured tool calls; thinking and images are never copied.
 */
function visibleMessageText(message: StandardAgentMessage, proseOnly = false): string | undefined {
  if (typeof message.content === "string") return message.content;
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push(block.text);
    else if (!proseOnly && block.type === "toolCall") {
      try {
        parts.push(`[toolCall:${block.name}] ${JSON.stringify(block.arguments ?? {})}`);
      } catch {
        // An unrenderable content block is not a textual reference target.
      }
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

/** Records the visible body of a tagged message for inline references; no-op when disabled. */
function captureVisibleMessage(
  visibleBlocks: Map<string, VisibleContextBlock> | undefined,
  alias: string,
  entryId: string,
  message: StandardAgentMessage,
): void {
  if (!visibleBlocks) return;
  const text = visibleMessageText(message);
  if (text === undefined) return;
  const proseText = visibleMessageText(message, true);
  visibleBlocks.set(alias, {
    kind: "message",
    id: entryId,
    text,
    ...(proseText !== undefined ? { proseText } : {}),
  });
}

export function buildBlockPlaceholderText(block: HydratedDcpBlock): string {
  return `[DCP Block #${block.alias} | depth:${block.depth} | priority:${block.priority} | covers ${block.coveredMessageCount} msgs | ${block.title}]\n${block.summary}`;
}

/**
 * Appends `suffix` to the trailing text block, adding one when the content has no text.
 * Returns a copy: blocks other than the edited one stay shared with `message`.
 */
function withAppendedText(message: StandardAgentMessage, suffix: string): StandardAgentMessage {
  const content = message.content;
  if (typeof content === "string") {
    return withContent(message, `${content}${suffix}`);
  }
  const blocks = Array.isArray(content) ? [...content] : [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.type === "text" && typeof block.text === "string") {
      blocks[i] = { ...block, text: `${block.text}${suffix}` };
      return withContent(message, blocks);
    }
  }
  blocks.push({ type: "text", text: suffix.trimStart() });
  return withContent(message, blocks);
}

/** Prepends `prefix` as its own leading text block, above the message's original content. */
function withPrependedText(message: StandardAgentMessage, prefix: string): StandardAgentMessage {
  const content = message.content;
  if (typeof content === "string") {
    return withContent(message, `${prefix}\n\n---\n\n${content}`);
  }
  if (!Array.isArray(content)) return withContent(message, prefix);
  return withContent(message, [{ type: "text", text: `${prefix}\n\n---\n\n` }, ...content]);
}

function extractWritePath(args: Record<string, unknown> | undefined): string | null {
  if (!args || typeof args !== "object") return null;
  const candidate = args.path ?? args.file_path ?? args.filePath;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim().replace(/^@/, "")
    : null;
}

/** A `toolCall` block's live arguments, reachable from the projected slot that carries it. */
interface ToolCallSite {
  itemIdx: number;
  toolName: string;
  args: Record<string, unknown>;
}

/** Index tool call arguments by call id; pruning rules rewrite these very objects. */
function indexToolCallSites(items: TaggedMessage[]): Map<string, ToolCallSite> {
  const calls = new Map<string, ToolCallSite>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== "active_message" || item.message.role !== "assistant") continue;
    if (!Array.isArray(item.message.content)) continue;
    for (const block of item.message.content) {
      if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
      calls.set(block.id, {
        itemIdx: i,
        toolName: typeof block.name === "string" ? block.name : "",
        args:
          block.arguments && typeof block.arguments === "object"
            ? (block.arguments as Record<string, unknown>)
            : {},
      });
    }
  }
  return calls;
}

/** Human user turns that follow each slot; a slot is protected while that count is small. */
function humanTurnsAfter(items: TaggedMessage[], state: DcpRuntimeState): number[] {
  const turnsAfter = new Array<number>(items.length);
  let laterTurns = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    turnsAfter[i] = laterTurns;
    const item = items[i];
    if (item.kind === "active_message" && isHumanUserMessage(state, item.node)) {
      laterTurns++;
    }
  }
  return turnsAfter;
}

type ToolResultMessage = Extract<StandardAgentMessage, { role: "toolResult" }>;

/** `tool::canonicalArgs` of the call a tool result answers, or undefined when not dedupable. */
function dedupeSignature(
  result: ToolResultMessage,
  calls: Map<string, ToolCallSite>,
  protectedTools: Set<string>,
): string | undefined {
  const callId = result.toolCallId;
  if (typeof callId !== "string") return undefined;
  const call = calls.get(callId);
  if (!call || protectedTools.has(call.toolName)) return undefined;
  return `${call.toolName}::${canonicalJson(call.args)}`;
}

/**
 * Stage 2: optional stateless passive pruning on active uncompressed messages only.
 * `items` is the private working copy, so every rule overwrites it in place and the request
 * messages are never touched. Protects the most recent `protectedRecentTurns` human turns and
 * any tool listed in `protectedTools` (always including `compress`).
 */
function applyPassivePruning(
  items: TaggedMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig["passivePruning"],
): void {
  if (!config.enabled) return;

  const protectedTools = new Set<string>([
    ...BASE_PROTECTED_TOOLS,
    ...(config.protectedTools ?? []),
  ]);
  const turnsAfter = humanTurnsAfter(items, state);
  // Non-tagged slots and the newest turns are never pruned; 0 disables turn protection.
  const prunable = (idx: number): boolean =>
    items[idx].kind === "active_message" && turnsAfter[idx] >= config.protectedRecentTurns;
  const calls = indexToolCallSites(items);

  // Rules 1 and 2 share one reverse traversal: when the newest occurrence of an operation is
  // seen first, every earlier occurrence of it is the stale one and gets overwritten in place.
  const seenSignatures = new Set<string>();
  const seenWritePaths = new Set<string>();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== "active_message") continue;

    if (item.message.role === "toolResult") {
      // Rule 1: identical (toolName + canonical args) results keep only the latest text.
      if (!config.deduplicateTools) continue;
      const signature = dedupeSignature(item.message, calls, protectedTools);
      if (signature === undefined) continue;
      if (seenSignatures.has(signature) && prunable(i)) {
        item.message = withContent(item.message, [{ type: "text", text: DEDUPED_RESULT_TEXT }]);
      }
      seenSignatures.add(signature);
      continue;
    }

    // Rule 2: an earlier `write` to a file written again later loses its `content` argument.
    if (!config.supersedeWrites || protectedTools.has("write")) continue;
    if (item.message.role !== "assistant" || !Array.isArray(item.message.content)) continue;
    // Blocks of one message are written in order too: the last write to a path is the survivor.
    for (let b = item.message.content.length - 1; b >= 0; b--) {
      const block = item.message.content[b];
      if (block?.type !== "toolCall" || block.name !== "write") continue;
      const args =
        block.arguments && typeof block.arguments === "object"
          ? (block.arguments as Record<string, unknown>)
          : undefined;
      const filePath = extractWritePath(args);
      if (!args || !filePath) continue;
      if (seenWritePaths.has(filePath) && prunable(i) && "content" in args) {
        args.content = SUPERSEDED_WRITE_TEXT;
      }
      seenWritePaths.add(filePath);
    }
  }

  // Rule 3: failed calls older than `purgeErrorAfterTurns` keep their error text but lose
  // input arguments above the size threshold, in both the call and its own turn.
  if (!config.purgeErrors) return;
  const threshold = Math.max(1, config.purgeErrorAfterTurns);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== "active_message" || item.message.role !== "toolResult") continue;
    if (item.message.isError !== true || !prunable(i)) continue;
    if (turnsAfter[i] < threshold) continue;
    const callId = item.message.toolCallId;
    const call = typeof callId === "string" ? calls.get(callId) : undefined;
    if (!call || !prunable(call.itemIdx) || protectedTools.has(call.toolName)) continue;
    for (const [key, value] of Object.entries(call.args)) {
      if (typeof value === "string" && value.length > PURGE_ERROR_ARG_THRESHOLD) {
        call.args[key] = `[DCP purged: input of failed call older than ${threshold} turns]`;
      }
    }
  }
}

type BranchNode = DcpRuntimeState["orderedMessages"][number];

/** Identity fields preserved by content-only transforms (e.g. pi-lens edits). */
function messageIdentity(message: StandardAgentMessage): string {
  const toolIds: string[] = [];
  if (message.role === "toolResult") toolIds.push(message.toolCallId);
  if (message.role === "assistant" && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === "toolCall") toolIds.push(block.id);
    }
  }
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

type FoldInterval = { block: HydratedDcpBlock; end: number };

/**
 * A persisted block owns an inclusive runtime interval, not just a set of
 * matched messages. Its first/last surviving leaf entries anchor the interval;
 * intervening injected conversation messages are covered without assigning IDs.
 * Reject corrupt overlapping/non-contiguous ownership before removing anything.
 */
function resolveFoldIntervals(
  aligned: Map<number, BranchNode>,
): Map<number, FoldInterval> | undefined {
  const byStart = new Map<number, FoldInterval>();
  const seen = new Set<HydratedDcpBlock>();
  let current: FoldInterval | undefined;
  for (const [index, node] of aligned) {
    const owner = topLevel(node);
    if (owner.kind === "message") {
      current = undefined;
    } else if (current?.block === owner) {
      current.end = index;
    } else {
      // The same owner cannot appear again after a different durable slot.
      if (seen.has(owner)) return undefined;
      seen.add(owner);
      current = { block: owner, end: index };
      byStart.set(index, current);
    }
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

function foldMessages(
  inputMessages: AgentMessage[],
  aligned: Map<number, BranchNode>,
  intervals: Map<number, FoldInterval>,
  visibleBlocks?: Map<string, VisibleContextBlock>,
): TaggedMessage[] {
  // Stage 1: build the one private working copy in request order. Folded intervals collapse into
  // a single block placeholder; every other message is cloned so no later stage can touch the
  // request or the raw log.
  const items: TaggedMessage[] = [];

  /** Append a slot, folding it into the previous one where role alternation requires it. */
  const append = (item: TaggedMessage): void => {
    const previous = items.at(-1);
    if (item.kind === "synthetic_block" && previous?.kind === "synthetic_block") {
      previous.message = withContent(
        previous.message,
        `${String(previous.message.content)}\n\n---\n\n${String(item.message.content)}`,
      );
      return;
    }
    if (
      item.kind === "active_message" &&
      item.message.role === "user" &&
      previous?.kind === "synthetic_block"
    ) {
      // The summaries of the top-level blocks above a user turn become that turn's header, so
      // adjacent blocks never emit consecutive `user` roles. The slot keeps the user alias and
      // entry id, which stay the anchors for markers and reminder replay.
      items[items.length - 1] = {
        ...item,
        message: withPrependedText(item.message, String(previous.message.content)),
      };
      return;
    }
    items.push(item);
  };

  let coveredThrough = -1;
  for (let index = 0; index < inputMessages.length; index++) {
    const raw = inputMessages[index];
    if (index <= coveredThrough) {
      // System messages carry Pi's prompt/tool configuration, not conversational history.
      // Preserve control-plane updates in their original traversal order.
      if (raw.role === "system") append({ kind: "passthrough", message: structuredClone(raw) });
      continue;
    }

    const interval = intervals.get(index);
    if (interval) {
      const { block } = interval;
      append({
        kind: "synthetic_block",
        message: {
          role: "user",
          content: buildBlockPlaceholderText(block),
          timestamp: block.createdAt,
        },
      });
      if (visibleBlocks) {
        // Captured before merging, so a reference still reads exactly the persisted block body.
        visibleBlocks.set(block.alias, {
          kind: "block",
          id: block.blockId,
          text: block.summary,
          proseText: block.summary,
        });
      }
      coveredThrough = interval.end;
      continue;
    }

    const node = aligned.get(index);
    if (!node || !isStandardAgentMessage(raw)) {
      // Unmatched messages outside folded intervals keep their original order and no DCP ID.
      append({ kind: "passthrough", message: structuredClone(raw) });
      continue;
    }

    const cloned = structuredClone(raw);
    const message = cloned.role === "assistant" ? stripAssistantMessageEcho(cloned) : cloned;
    if (message.role === "user" && visibleBlocks) {
      // Captured before a block header is merged in, so a reference points at the user's words.
      captureVisibleMessage(visibleBlocks, node.alias, node.entryId, message);
    }
    append({
      kind: "active_message",
      node,
      message,
    });
  }

  return items;
}

/** Pure projection plus optional proposed write; no tracker mutation, clock read or I/O. */
export function planContextProjection(
  inputMessages: AgentMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  options: ProjectContextOptions = {},
): NudgeProjectionPlan {
  const aligned = alignBranchMessages(inputMessages, state.orderedMessages);
  const intervals = aligned && resolveFoldIntervals(aligned);
  if (!aligned || !intervals) {
    // Never fold, tag or replay against a guessed durable identity.
    return { messages: inputMessages };
  }

  const visibleBlocks = config.inlineReferences?.enabled
    ? new Map<string, VisibleContextBlock>()
    : undefined;
  const items = foldMessages(inputMessages, aligned, intervals, visibleBlocks);

  // Stage 2: optional stateless passive pruning (only on active uncompressed messages)
  applyPassivePruning(items, state, config.passivePruning);

  // Stage 3: capture the remaining visible bodies after pruning but before markers, then inject the
  // short alias marker on active messages only.
  for (const item of items) {
    if (item.kind !== "active_message") continue;
    if (item.message.role !== "user") {
      captureVisibleMessage(visibleBlocks, item.node.alias, item.node.entryId, item.message);
    }
    item.message = withAppendedText(item.message, `\n@${item.node.alias}@`);
  }

  // Replay only at surviving Stage 1 slots. This happens after pruning and tagging, so event text
  // is never pruned, normalized with a block/user, or tagged as a persistent message.
  const messages: AgentMessage[] = [];
  for (const item of items) {
    let message = item.message;
    const siblings: AgentMessage[] = [];
    if (item.kind === "active_message") {
      for (const event of state.nudgesByAfterEntryId.get(item.node.entryId) ?? []) {
        const [anchor, sibling] = deliverNudge([message], 0, event);
        message = anchor;
        if (sibling) siblings.push(sibling);
      }
    }
    messages.push(message, ...siblings);
  }

  const { contextUsage, nudgeTracker, modelKey, createdAt } = options;
  const projection = visibleBlocks ? { messages, visibleBlocks } : { messages };
  const tail = items.at(-1);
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
    state.nudgesByAfterEntryId.has(tail.node.entryId) ||
    // Recovery omits the failed assistant/tool batch. Even if this reveals a different
    // anchor, it is a retry of the preceding request, not a new delivery opportunity.
    state.hasOmittedTail ||
    !isSafeBoundary(inputMessages.filter(isStandardAgentMessage))
  )
    return { ...projection, pressure };

  const strategy =
    options.requiresAssistantAfterToolResult && tail.message.role === "toolResult"
      ? "tail-append"
      : "user-event";
  const pendingNudge = createNudgeEvent(
    tail.node.entryId,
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
