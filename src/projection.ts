import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Policy } from "./config.ts";
import { type DcpRuntimeState, type HydratedDcpBlock, type BranchMessageNode } from "./history.ts";
import {
  canonicalJson,
  isStandardAgentMessage,
  toolCalls,
  withAppendedText,
  withPrependedText,
  type StandardAgentMessage,
} from "./messages.ts";
import type { DcpNudgeEventV1 } from "./protocol.ts";
import { prune, type ActiveMessage } from "./pruning.ts";
import { stripAssistantMessageEcho } from "./strip.ts";

export interface VisibleContextBlock {
  /** Branch-local alias is the map key; this immutable identity guards alias reuse. */
  kind: "message" | "block";
  id: string;
  editId?: string;
  text: string;
  /** Visible `text` content blocks only (excludes `[toolCall:...]` JSON). */
  proseText?: string;
}

export interface Projection {
  messages: AgentMessage[];
  visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>;
  anchor?: BranchMessageNode;
}

/**
 * A textual view of the same content the request carries, not a read of the raw log.
 * `proseText` excludes structured tool calls; thinking and images are never copied.
 */
function captureVisibleMessage(
  visible: Map<string, VisibleContextBlock> | undefined,
  node: BranchMessageNode,
  message: StandardAgentMessage,
) {
  if (!visible) return;
  const parts: string[] = [];
  const prose: string[] = [];
  const content =
    typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;
  for (const block of content) {
    if (block.type === "text") {
      parts.push(block.text);
      prose.push(block.text);
    } else if (block.type === "toolCall") {
      try {
        parts.push(`[toolCall:${block.name}] ${JSON.stringify(block.arguments ?? {})}`);
      } catch {
        // An unrenderable content block is not a textual reference target.
      }
    }
  }
  if (parts.length)
    visible.set(node.alias, {
      kind: "message",
      id: node.entryId,
      editId: node.editId,
      text: parts.join("\n"),
      ...(prose.length ? { proseText: prose.join("\n") } : {}),
    });
}

export function buildBlockPlaceholderText(block: HydratedDcpBlock): string {
  return `[DCP Block #${block.alias} | depth:${block.depth} | priority:${block.priority} | covers ${block.coveredMessageCount} msgs | ${block.title}]\n${block.summary}`;
}

/** Identity fields preserved by content-only transforms (e.g. pi-lens edits). */
function messageIdentity(message: StandardAgentMessage): string {
  const toolIds =
    message.role === "toolResult"
      ? [message.toolCallId]
      : toolCalls(message).map((call) => call.id);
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
  nodes: BranchMessageNode[],
): number[] | undefined {
  const candidates = inputMessages.flatMap((message, index) =>
    isStandardAgentMessage(message) ? [{ message, index }] : [],
  );
  const byIdentity = groupBy(candidates, ({ message }) => messageIdentity(message));
  const expected = groupBy(nodes, ({ message }) => messageIdentity(message));
  const positions = new Array<number>(nodes.length);

  for (const [identity, originals] of expected) {
    const matches = byIdentity.get(identity);
    if (!matches || matches.length < originals.length) return undefined;
    if (originals.length === 1 && matches.length === 1) {
      positions[originals[0].start] = matches[0].index;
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
        positions[group[i].start] = matching[i].index;
      }
    }
  }

  for (let i = 1; i < positions.length; i++) {
    if (positions[i] <= positions[i - 1]) return undefined;
  }
  return positions;
}

/** Replay and live delivery both operate only on the private output list. */
export function deliver(
  messages: AgentMessage[],
  event: DcpNudgeEventV1,
  index = messages.length - 1,
) {
  const anchor = messages[index];
  if (!isStandardAgentMessage(anchor)) return;
  if (event.deliveryStrategy === "tail-append")
    messages[index] = withAppendedText(anchor, `\n\n${event.text}`);
  else
    messages.push({
      role: "user",
      content: [{ type: "text", text: event.text }],
      timestamp: event.createdAt,
    });
}

type Item = ActiveMessage | { message: AgentMessage } | { block: HydratedDcpBlock };

// Slot endpoints belong to the retained branch. Conversation injected between
// those endpoints folds too, but system updates must pass through in order.
function fold(input: AgentMessage[], history: DcpRuntimeState, positions: number[]) {
  const items: Item[] = [];
  const active: ActiveMessage[] = [];
  let next = 0;
  let through = -1;
  for (const [index, raw] of input.entries()) {
    if (index <= through && raw.role !== "system") continue;
    const node = history.timelineSlots[next];
    if (!node || positions[node.start] !== index || !isStandardAgentMessage(raw)) {
      items.push({ message: structuredClone(raw) });
      continue;
    }
    next++;
    if (node.kind === "block") {
      items.push({ block: node });
      through = positions[node.end - 1];
    } else {
      const copy = structuredClone(raw);
      const item = {
        node,
        message: copy.role === "assistant" ? stripAssistantMessageEcho(copy) : copy,
      };
      items.push(item);
      active.push(item);
    }
  }
  return { items, active };
}

/** Only persisted active messages may receive a marker or anchor a reminder. */
export function project(
  input: AgentMessage[],
  history: DcpRuntimeState,
  policy: Policy,
): Projection {
  const positions = history.contiguous && alignBranchMessages(input, history.orderedMessages);
  if (!positions) return { messages: input };
  const { items, active } = fold(input, history, positions);
  prune(active, policy.pruning);
  const visibleBlocks = policy.inline ? new Map<string, VisibleContextBlock>() : undefined;
  const messages: AgentMessage[] = [];
  let headers: string[] = [];
  let timestamp = 0;
  function flush() {
    if (headers.length)
      messages.push({ role: "user", content: headers.join("\n\n---\n\n"), timestamp });
    headers = [];
  }
  for (const item of items) {
    if ("block" in item) {
      const { block } = item;
      visibleBlocks?.set(block.alias, {
        kind: "block",
        id: block.blockId,
        text: block.summary,
        proseText: block.summary,
      });
      if (!headers.length) timestamp = block.createdAt;
      headers.push(buildBlockPlaceholderText(block));
      continue;
    }
    if (!("node" in item)) {
      flush();
      messages.push(item.message);
      continue;
    }
    const { node } = item;
    let { message } = item;
    // Read the pruned body before combining user headers, markers or replayed reminders.
    captureVisibleMessage(visibleBlocks, node, message);
    if (headers.length && message.role === "user") {
      message = withPrependedText(message, headers.join("\n\n---\n\n"));
      headers = [];
    } else flush();
    const index = messages.length;
    messages.push(withAppendedText(message, `\n@${node.alias}@`));
    for (const event of history.nudgesByAfterEntryId.get(node.entryId) ?? [])
      deliver(messages, event, index);
  }
  flush();
  const tail = items.at(-1);
  return { messages, visibleBlocks, anchor: tail && "node" in tail ? tail.node : undefined };
}
