import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { BASE_PROTECTED_TOOLS, type LocatorMode, type Policy } from "./config.ts";
import type { BranchMessageNode, DcpRuntimeState, HydratedDcpBlock } from "./history.ts";
import { prunable } from "./kernel.ts";
import { getStrategy } from "./locators/registry.ts";
import {
  canonicalJson,
  isStandardAgentMessage,
  messageText,
  stripAssistantMessageEcho,
  toolCalls,
  withAppendedText,
  withContent,
  withPrependedText,
  type StandardAgentMessage,
} from "./messages.ts";
import type { DcpNudgeEventV1 } from "./protocol.ts";

export interface ActiveMessage {
  node: BranchMessageNode;
  message: StandardAgentMessage;
}
export interface VisibleContextBlock {
  kind: "message" | "block";
  id: string;
  editId?: string;
  text: string;
  proseText?: string;
}
export interface Projection {
  messages: AgentMessage[];
  visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>;
  anchor?: BranchMessageNode;
}

export const buildBlockPlaceholderText = (
  b: HydratedDcpBlock,
  locatorMode: LocatorMode = "seq",
): string =>
  getStrategy(locatorMode).blockPlaceholder({
    alias: b.alias,
    depth: b.depth,
    priority: b.priority,
    coveredMessageCount: b.coveredMessageCount,
    title: b.title,
    summary: b.summary,
  });

export function prune(items: ActiveMessage[], config: Policy["pruning"]): void {
  if (!config.enabled) return;
  const prot = new Set<string>([...BASE_PROTECTED_TOOLS, ...(config.protectedTools ?? [])]);
  const ok = (item: ActiveMessage, name: string) =>
    prunable(item.node.laterTurns, config.protectedRecentTurns, prot.has(name));

  const calls = new Map<
    string,
    { item: ActiveMessage; name: string; args: Record<string, unknown> }
  >();
  for (const item of items) {
    for (const c of toolCalls(item.message)) {
      if (typeof c.id === "string") {
        calls.set(c.id, {
          item,
          name: typeof c.name === "string" ? c.name : "",
          args: c.arguments && typeof c.arguments === "object" ? c.arguments : {},
        });
      }
    }
  }

  const [seenSigs, seenWrites] = [new Set<string>(), new Set<string>()];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.message.role === "toolResult") {
      if (!config.deduplicateTools) continue;
      const call = calls.get(item.message.toolCallId);
      if (!call) continue;
      const sig = `${call.name}::${canonicalJson(call.args)}`;
      if (seenSigs.has(sig) && ok(item, call.name)) {
        item.message = withContent(item.message, [
          { type: "text", text: "[DCP deduped: identical call superseded by later output]" },
        ]);
      }
      seenSigs.add(sig);
    } else if (config.supersedeWrites) {
      for (const c of toolCalls(item.message).reverse()) {
        if (c.name !== "write" || !c.arguments) continue;
        const raw = c.arguments.path ?? c.arguments.file_path ?? c.arguments.filePath;
        const p = typeof raw === "string" ? raw.trim().replace(/^@/, "") : "";
        if (!p) continue;
        if (seenWrites.has(p) && ok(item, "write") && "content" in c.arguments) {
          c.arguments.content = "[DCP superseded: file later overwritten]";
        }
        seenWrites.add(p);
      }
    }
  }

  if (!config.purgeErrors) return;
  const turns = Math.max(1, config.purgeErrorAfterTurns);
  for (const item of items) {
    if (item.message.role !== "toolResult" || !item.message.isError || item.node.laterTurns < turns)
      continue;
    const call = calls.get(item.message.toolCallId);
    if (!call || !ok(item, call.name) || !ok(call.item, call.name)) continue;
    for (const [k, v] of Object.entries(call.args)) {
      if (typeof v === "string" && v.length > 500) {
        call.args[k] = `[DCP purged: input of failed call older than ${turns} turns]`;
      }
    }
  }
}

const msgKey = (m: StandardAgentMessage) =>
  JSON.stringify([
    m.role,
    m.timestamp,
    m.role === "toolResult" ? [m.toolCallId] : toolCalls(m).map((c) => c.id),
  ]);

function alignBranchMessages(input: AgentMessage[], nodes: BranchMessageNode[]) {
  const byId = Map.groupBy(
    input.flatMap((message, index) =>
      isStandardAgentMessage(message) ? [{ message, index }] : [],
    ),
    ({ message }) => msgKey(message),
  );
  const pos = new Array<number>(nodes.length);
  for (const [id, orig] of Map.groupBy(nodes, ({ message }) => msgKey(message))) {
    const hits = byId.get(id);
    if (!hits || hits.length < orig.length) return;
    if (orig.length === 1 && hits.length === 1) {
      pos[orig[0].start] = hits[0].index;
      continue;
    }
    const byContent = Map.groupBy(hits, ({ message }) => canonicalJson(message.content));
    for (const [c, group] of Map.groupBy(orig, ({ message }) => canonicalJson(message.content))) {
      const m = byContent.get(c);
      if (!m || m.length !== group.length) return;
      for (let i = 0; i < group.length; i++) pos[group[i].start] = m[i].index;
    }
  }
  return pos;
}

export function deliver(
  messages: AgentMessage[],
  event: DcpNudgeEventV1,
  index = messages.length - 1,
) {
  const anchor = messages[index];
  if (!isStandardAgentMessage(anchor)) return;
  if (event.deliveryStrategy === "tail-append") {
    messages[index] = withAppendedText(anchor, `\n\n${event.text}`);
  } else {
    messages.push({
      role: "user",
      content: [{ type: "text", text: event.text }],
      timestamp: event.createdAt,
    });
  }
}

type Item = ActiveMessage | { message: AgentMessage } | { block: HydratedDcpBlock };

export function project(
  input: AgentMessage[],
  history: DcpRuntimeState,
  policy: Policy,
): Projection {
  const pos = history.kernel && alignBranchMessages(input, history.orderedMessages);
  const plan =
    pos &&
    history.kernel?.project(
      pos,
      input.map((m) => m.role === "system"),
    );
  if (!plan) return { messages: input };

  const mode: LocatorMode = policy.locatorMode ?? "seq";
  const strategy = getStrategy(mode);

  const items: Item[] = [];
  const active: ActiveMessage[] = [];
  for (const [i, node] of plan.entries()) {
    if (node === "hide") continue;
    if (node === "pass") items.push({ message: structuredClone(input[i]) });
    else if (node.kind === "block") items.push({ block: node });
    else {
      const copy = structuredClone(input[i]) as StandardAgentMessage;
      const item: ActiveMessage = {
        node,
        message: copy.role === "assistant" ? stripAssistantMessageEcho(copy, mode) : copy,
      };
      items.push(item);
      active.push(item);
    }
  }
  prune(active, policy.pruning);

  const visibleBlocks =
    policy.inline || !strategy.injectsMarkers ? new Map<string, VisibleContextBlock>() : undefined;
  const messages: AgentMessage[] = [];
  let headers: string[] = [];
  let headerTs = 0;
  const flush = () => {
    if (headers.length)
      messages.push({ role: "user", content: headers.join("\n\n---\n\n"), timestamp: headerTs });
    headers = [];
  };

  for (const item of items) {
    if ("block" in item) {
      const b = item.block;
      const vis: VisibleContextBlock = {
        kind: "block",
        id: b.blockId,
        text: b.summary,
        proseText: b.summary,
      };
      visibleBlocks?.set(b.alias, vis);
      if (!headers.length) headerTs = b.createdAt;
      headers.push(buildBlockPlaceholderText(b, mode));
      continue;
    }
    if (!("node" in item)) {
      flush();
      messages.push(item.message);
      continue;
    }
    const { node } = item;
    let { message } = item;
    const body = visibleBlocks ? messageText(message) : undefined;
    if (body) {
      if (strategy.usesProseOnly) {
        if (body.proseText !== undefined) {
          visibleBlocks!.set(node.alias, {
            kind: "message",
            id: node.entryId,
            editId: node.editId,
            text: body.proseText,
            proseText: body.proseText,
          });
        }
      } else {
        const vis: VisibleContextBlock = {
          kind: "message",
          id: node.entryId,
          editId: node.editId,
          ...body,
        };
        visibleBlocks!.set(node.alias, vis);
      }
    }
    if (headers.length && message.role === "user") {
      message = withPrependedText(message, headers.join("\n\n---\n\n"));
      headers = [];
    } else flush();
    const index = messages.length;
    messages.push(
      strategy.injectsMarkers
        ? (strategy.tagMessage(message, node.alias) as StandardAgentMessage)
        : message,
    );
    for (const ev of history.nudgesByAfterEntryId.get(node.entryId) ?? [])
      deliver(messages, ev, index);
  }
  flush();
  const tail = items.at(-1);
  return { messages, visibleBlocks, anchor: tail && "node" in tail ? tail.node : undefined };
}
