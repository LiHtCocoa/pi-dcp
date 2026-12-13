import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { MessageContentBlock } from "./messages.ts";

/**
 * Echo patterns, applied in exactly this order: removing a tag can join the text around it into a
 * match for a later, looser pattern, so these passes cannot be merged into one pass.
 */
const DCP_ECHO_PATTERNS = [
  // Standalone compact marker line: `@m1@`, `@m1:3@`, or truncated `@m1` / `@m1:` / `@m1:2`.
  // Strictly line-bounded so inline markers, email addresses, and @mentions are never touched.
  // Line boundaries themselves are preserved so surrounding paragraphs are not concatenated.
  /^[^\S\n\r]*@m\d+(?::\d*)?@?[^\S\n\r]*$/gm,
  // Complete `<dcp-system-reminder>...</dcp-system-reminder>` tag pair.
  /<dcp-system-reminder(?:\s[^>]*)?>[\s\S]*?<\/dcp-system-reminder>/gi,
  // Pair truncated by a streaming cutoff: the closing tag misses its final `>`.
  /<dcp-system-reminder(?:\s[^>]*)?>[\s\S]*?<\/dcp-system-reminder?/gi,
  // Lone unpaired reminder opening or closing tag.
  /<\/?dcp-system-reminder(?:\s[^>]*)?>/gi,
  // Partial reminder tag at end of line/string (e.g. `<dcp-system-rem` or `</dcp-system`).
  /<\/?dcp-system-reminder(?:[^\S\n][^>\n]*)?$/gim,
];

/**
 * Strips echoed/hallucinated DCP runtime metadata (`@mN@` standalone marker lines
 * and `<dcp-system-reminder>` tags) from assistant text.
 *
 * Idempotent and conservative: inline `@mN@` mentions, email addresses, and
 * non-DCP content are preserved untouched.
 */
export function stripDcpEchoFromString(text: string): string {
  return DCP_ECHO_PATTERNS.reduce((current, pattern) => current.replace(pattern, ""), text);
}

/** Strips echo from one `text` block, returning the block itself when nothing changed. */
function stripTextBlockEcho(block: MessageContentBlock): MessageContentBlock {
  if (block?.type !== "text" || typeof block.text !== "string") return block;
  const cleaned = stripDcpEchoFromString(block.text);
  return cleaned === block.text ? block : { ...block, text: cleaned };
}

/**
 * Strips echoed DCP metadata from all `text` blocks of an `assistant` message.
 * Non-assistant messages (`user`, `toolResult`, etc.) and unchanged messages
 * are returned by original reference so callers can cheaply detect mutations.
 */
export function stripAssistantMessageEcho<T extends AgentMessage>(message: T): T {
  if (!message || typeof message !== "object" || message.role !== "assistant") {
    return message;
  }

  const content: string | MessageContentBlock[] = message.content;
  if (typeof content === "string") {
    const cleaned = stripDcpEchoFromString(content);
    return cleaned === content ? message : ({ ...message, content: cleaned } as T);
  }
  if (!Array.isArray(content)) return message;

  const nextContent = content.map(stripTextBlockEcho);
  if (nextContent.every((block, index) => block === content[index])) return message;
  return { ...message, content: nextContent } as T;
}
