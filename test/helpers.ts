import type { AgentMessage } from "@earendil-works/pi-agent-core";

export interface TestBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

/**
 * Builds a fixture message carrying only the fields DCP reads.
 * SAFETY: host message types additionally require provider bookkeeping
 * (api/model/usage/stopReason for assistant, isError for toolResult), which is
 * irrelevant to context projection and pruning; fixtures stay minimal on purpose.
 */
export function msg<R extends "user" | "assistant" | "toolResult">(
  fields: Record<string, unknown> & { role: R },
): Extract<AgentMessage, { role: R }> {
  return { timestamp: 0, ...fields } as unknown as Extract<AgentMessage, { role: R }>;
}

export function userMsg(text: string, timestamp = 0) {
  return msg({ role: "user", content: [{ type: "text", text }], timestamp });
}

export function assistantMsg(text: string, timestamp = 0) {
  return msg({ role: "assistant", content: [{ type: "text", text }], timestamp });
}

export function toolResultMsg(options: {
  toolCallId: string;
  toolName: string;
  text: string;
  isError?: boolean;
  timestamp?: number;
}) {
  return msg({
    role: "toolResult",
    toolCallId: options.toolCallId,
    toolName: options.toolName,
    content: [{ type: "text", text: options.text }],
    isError: options.isError ?? false,
    timestamp: options.timestamp ?? 0,
  });
}

/** Flattens a projected message's content blocks into plain text. */
export function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .join("");
}

/** Returns a projected message's content blocks for structural assertions. */
export function blocksOf(message: unknown): TestBlock[] {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content as TestBlock[];
}
