import type { AgentMessage } from "@earendil-works/pi-agent-core";
/**
 * The three message roles DCP understands.
 * Other AgentMessage variants (system, bashExecution, custom) never enter the
 * runtime state, which only tracks standard role messages from the branch.
 */
export type StandardAgentMessage = Extract<
  AgentMessage,
  { role: "user" | "assistant" | "toolResult" }
>;

export type MessageContentBlock = Exclude<StandardAgentMessage["content"], string>[number];

export function isStandardAgentMessage(
  message: AgentMessage | null | undefined,
): message is StandardAgentMessage {
  if (!message || typeof message !== "object") return false;
  const role = (message as { role?: unknown }).role;
  return role === "user" || role === "assistant" || role === "toolResult";
}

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

export function toolCalls(message: StandardAgentMessage) {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.filter((part) => part?.type === "toolCall");
}

/**
 * Replaces a message's content while preserving every other field.
 * SAFETY: the three standard roles share the `role`/`content`/`timestamp` shape;
 * widening the union to `{...msg, content}` keeps one of them and only swaps content.
 */
export function withContent(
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
 * Appends `suffix` to the trailing text block, adding one when the content has no text.
 * Returns a copy: blocks other than the edited one stay shared with `message`.
 */
export function withAppendedText(
  message: StandardAgentMessage,
  suffix: string,
): StandardAgentMessage {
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
export function withPrependedText(
  message: StandardAgentMessage,
  prefix: string,
): StandardAgentMessage {
  const content = message.content;
  if (typeof content === "string") {
    return withContent(message, `${prefix}\n\n---\n\n${content}`);
  }
  if (!Array.isArray(content)) return withContent(message, prefix);
  return withContent(message, [{ type: "text", text: `${prefix}\n\n---\n\n` }, ...content]);
}
