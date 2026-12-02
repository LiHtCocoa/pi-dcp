import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * 1. Standalone compact marker line: `@m1@`, `@m1:3@`, or truncated `@m1` / `@m1:` / `@m1:2`.
 * Strictly line-bounded so inline markers, email addresses, and @mentions are never touched.
 * Line boundaries themselves are preserved so surrounding paragraphs are not concatenated.
 */
const DCP_COMPACT_MARKER_LINE = /^[^\S\n\r]*@m\d+(?::\d*)?@?[^\S\n\r]*$/gm;

/** 2. Complete `<dcp-system-reminder>...</dcp-system-reminder>` tag pairs. */
const DCP_REMINDER_PAIR = /<dcp-system-reminder(?:\s[^>]*)?>[\s\S]*?<\/dcp-system-reminder>/gi;

/** 3. Truncated reminder pair (missing final `>` on closing tag). */
const DCP_REMINDER_TRUNCATED = /<dcp-system-reminder(?:\s[^>]*)?>[\s\S]*?<\/dcp-system-reminder?/gi;

/** 4. Lone unpaired reminder opening or closing tag. */
const DCP_REMINDER_UNPAIRED = /<\/?dcp-system-reminder(?:\s[^>]*)?>/gi;

/** 5. Partial reminder tag at end of line/string (e.g. `<dcp-system-rem` or `</dcp-system`). */
const DCP_REMINDER_PARTIAL = /<\/?dcp-system-reminder(?:[^\S\n][^>\n]*)?$/gim;

/**
 * Strips echoed/hallucinated DCP runtime metadata (`@mN@` standalone marker lines
 * and `<dcp-system-reminder>` tags) from assistant text.
 *
 * Idempotent and conservative: inline `@mN@` mentions, email addresses, and
 * non-DCP content are preserved untouched.
 */
export function stripDcpEchoFromString(text: string): string {
  return text
    .replace(DCP_COMPACT_MARKER_LINE, "")
    .replace(DCP_REMINDER_PAIR, "")
    .replace(DCP_REMINDER_TRUNCATED, "")
    .replace(DCP_REMINDER_UNPAIRED, "")
    .replace(DCP_REMINDER_PARTIAL, "");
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

  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") {
    const cleaned = stripDcpEchoFromString(content);
    return cleaned === content ? message : ({ ...message, content: cleaned } as T);
  }

  if (!Array.isArray(content)) {
    return message;
  }

  let changed = false;
  const nextContent = content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const candidate = block as Record<string, unknown>;
    if (candidate.type !== "text" || typeof candidate.text !== "string") {
      return block;
    }
    const cleaned = stripDcpEchoFromString(candidate.text);
    if (cleaned !== candidate.text) {
      changed = true;
      return { ...candidate, text: cleaned };
    }
    return block;
  });

  if (!changed) return message;
  return { ...message, content: nextContent } as T;
}
