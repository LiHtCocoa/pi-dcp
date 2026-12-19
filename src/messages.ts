import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { LocatorMode } from "./config.ts";

export type StandardAgentMessage = Extract<
  AgentMessage,
  { role: "user" | "assistant" | "toolResult" }
>;
export type MessageContentBlock = Exclude<StandardAgentMessage["content"], string>[number];

export const CHARS_PER_TOKEN_ESTIMATE = 4;
export const estimateTokensFromChars = (chars: number): number =>
  Number.isFinite(chars) && chars > 0 ? Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE) : 0;

export const formatTokenCount = (tokens: number): string => {
  const n = Math.max(0, Math.round(tokens));
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
};

export function isStandardAgentMessage(
  message: AgentMessage | null | undefined,
): message is StandardAgentMessage {
  const r = (message as { role?: unknown } | null | undefined)?.role;
  return r === "user" || r === "assistant" || r === "toolResult";
}

export function computeMessageTextLength(message: AgentMessage): number {
  if (!isStandardAgentMessage(message)) return 0;
  if (typeof message.content === "string") return message.content.length;
  if (!Array.isArray(message.content)) return 0;
  let total = 0;
  for (const b of message.content) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") total += b.text.length;
    else if (b.type === "thinking" && typeof b.thinking === "string") total += b.thinking.length;
    else if (b.type === "toolCall") {
      total += typeof b.name === "string" ? b.name.length : 0;
      try {
        total += JSON.stringify(b.arguments ?? {}).length;
      } catch {}
    }
  }
  return total;
}

export const toolCalls = (m: StandardAgentMessage) =>
  m.role === "assistant" && Array.isArray(m.content)
    ? m.content.filter((b) => b?.type === "toolCall")
    : [];

export function messageText({ content }: StandardAgentMessage) {
  if (typeof content === "string") return { text: content, proseText: content };
  const [parts, prose]: [string[], string[]] = [[], []];
  for (const b of content) {
    if (b.type === "text") {
      parts.push(b.text);
      prose.push(b.text);
    } else if (b.type === "toolCall") {
      try {
        parts.push(`[toolCall:${b.name}] ${JSON.stringify(b.arguments ?? {})}`);
      } catch {}
    }
  }
  if (parts.length) {
    return { text: parts.join("\n"), proseText: prose.length ? prose.join("\n") : undefined };
  }
}

export const withContent = (
  message: StandardAgentMessage,
  content: string | MessageContentBlock[],
): StandardAgentMessage => ({ ...message, content }) as StandardAgentMessage;

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}

export function withAppendedText(m: StandardAgentMessage, suffix: string): StandardAgentMessage {
  if (typeof m.content === "string") return withContent(m, m.content + suffix);
  const blocks = [...m.content];
  const i = blocks.findLastIndex((b) => b.type === "text");
  const last = blocks[i];
  if (last?.type === "text") blocks[i] = { ...last, text: last.text + suffix };
  else blocks.push({ type: "text", text: suffix.trimStart() });
  return withContent(m, blocks);
}

export const withPrependedText = (m: StandardAgentMessage, prefix: string): StandardAgentMessage =>
  typeof m.content === "string"
    ? withContent(m, `${prefix}\n\n---\n\n${m.content}`)
    : Array.isArray(m.content)
      ? withContent(m, [{ type: "text", text: `${prefix}\n\n---\n\n` }, ...m.content])
      : withContent(m, prefix);

// Ordered passes: removing a tag can expose a later looser match.
const REMINDER_ECHO_PATTERNS = [
  /<dcp-system-reminder(?:\s[^>]*)?>[\s\S]*?<\/dcp-system-reminder>/gi,
  /<dcp-system-reminder(?:\s[^>]*)?>[\s\S]*?<\/dcp-system-reminder?/gi,
  /<\/?dcp-system-reminder(?:\s[^>]*)?>/gi,
  /<\/?dcp-system-reminder(?:[^\S\n][^>\n]*)?$/gim,
];
const ECHO_PATTERNS = [/^[^\S\n\r]*@m\d+(?::\d*)?@?[^\S\n\r]*$/gm, ...REMINDER_ECHO_PATTERNS];
const ZERO_INJECTION_ECHO_PATTERNS = [
  /^[^\S\n\r]*\[DCP Block(?:\s+#[^\s|\]]+)?\s*\|[^\n\r]*\][^\S\n\r]*$/gm,
  ...REMINDER_ECHO_PATTERNS,
];

export const stripDcpEchoFromString = (text: string, locatorMode: LocatorMode = "seq"): string => {
  const patterns = locatorMode === "seq" ? ECHO_PATTERNS : ZERO_INJECTION_ECHO_PATTERNS;
  return patterns.reduce((s, re) => s.replace(re, ""), text);
};

export function stripAssistantMessageEcho<T extends AgentMessage>(
  m: T,
  locatorMode: LocatorMode = "seq",
): T {
  if (!m || typeof m !== "object" || m.role !== "assistant") return m;
  if (typeof m.content === "string") {
    const cleaned = stripDcpEchoFromString(m.content, locatorMode);
    return cleaned === m.content ? m : ({ ...m, content: cleaned } as T);
  }
  if (!Array.isArray(m.content)) return m;
  const next = m.content.map((b) => {
    if (b?.type !== "text" || typeof b.text !== "string") return b;
    const cleaned = stripDcpEchoFromString(b.text, locatorMode);
    return cleaned === b.text ? b : { ...b, text: cleaned };
  });
  return next.every((b, i) => b === m.content[i]) ? m : ({ ...m, content: next } as T);
}
