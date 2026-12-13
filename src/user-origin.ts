import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DCP_USER_ORIGIN_CUSTOM_TYPE, type DcpUserOriginRecord } from "./protocol.ts";

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/** Pi can emit input, message_end and branch persistence at different times.
 * Never infer an extension origin from the branch text alone. */
export function trackUserOrigins(
  pi: ExtensionAPI,
  enabled: (ctx: ExtensionContext) => boolean,
  invalidate: () => void,
) {
  let inputs: string[] = [];
  const pending: { timestamp: number; text: string }[] = [];
  function clear() {
    inputs = [];
    pending.length = 0;
  }

  pi.on("input", ({ source, text }, ctx) => {
    if (!enabled(ctx)) return;
    if (source === "extension") {
      inputs.push(text);
      if (inputs.length > 64) inputs.shift();
    } else {
      // Another hook may have consumed an identical extension input. Prefer human/RPC.
      inputs = inputs.filter((input) => input !== text);
    }
  });

  function observe(message: { content: unknown; timestamp: number }) {
    if (!inputs.length) return;
    const text = userText(message.content);
    const index = inputs.indexOf(text);
    if (index < 0) return;
    inputs.splice(index, 1);
    pending.push({ timestamp: message.timestamp, text });
    if (pending.length > 64) pending.shift();
  }

  function flush(ctx: ExtensionContext) {
    if (!enabled(ctx)) return clear();
    if (!pending.length || typeof pi.appendEntry !== "function") return;
    const branch = ctx.sessionManager.getBranch();
    const marked = new Set<string>();
    for (const entry of branch) {
      if (entry.type !== "custom" || entry.customType !== DCP_USER_ORIGIN_CUSTOM_TYPE) continue;
      const data = entry.data as Partial<DcpUserOriginRecord> | undefined;
      if (typeof data?.entryId === "string") marked.add(data.entryId);
    }

    // Newest first on both sides; reserve each match exactly once, even on append failure.
    const users = branch
      .slice()
      .reverse()
      .filter((entry) => entry.type === "message");
    for (let i = pending.length - 1; i >= 0; i--) {
      const { timestamp, text } = pending[i];
      const match = users.find(
        ({ id, message }) =>
          !marked.has(id) &&
          message.role === "user" &&
          message.timestamp === timestamp &&
          userText(message.content) === text,
      );
      if (!match) continue;
      pending.splice(i, 1);
      marked.add(match.id);
      const record: DcpUserOriginRecord = { version: 1, entryId: match.id, origin: "extension" };
      try {
        pi.appendEntry(DCP_USER_ORIGIN_CUSTOM_TYPE, record);
      } catch {
        // Treat an unmarked message as human input.
        continue;
      }
      invalidate();
    }
  }
  pi.on("turn_start", (_, ctx) => flush(ctx));
  pi.on("agent_end", (_, ctx) => flush(ctx));
  return { clear, flush, observe };
}
