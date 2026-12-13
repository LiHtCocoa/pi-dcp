import type { Policy } from "./config.ts";
import { BASE_PROTECTED_TOOLS } from "./config.ts";
import type { BranchMessageNode } from "./history.ts";
import { canonicalJson, toolCalls, withContent, type StandardAgentMessage } from "./messages.ts";

export interface ActiveMessage {
  node: BranchMessageNode;
  message: StandardAgentMessage;
}
const PURGE_ERROR_ARG_THRESHOLD = 500;

/** Pruning placeholders: the only text a superseded slot is ever replaced with. */
const DEDUPED_RESULT_TEXT = "[DCP deduped: identical call superseded by later output]";
const SUPERSEDED_WRITE_TEXT = "[DCP superseded: file later overwritten]";

function extractWritePath(args: Record<string, unknown> | undefined): string | null {
  if (!args || typeof args !== "object") return null;
  const candidate = args.path ?? args.file_path ?? args.filePath;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim().replace(/^@/, "")
    : null;
}

// Read arguments from the projected copy, never the persisted exchange: an upstream
// extension may have edited the content without changing the aligned call IDs.
function indexVisibleCalls(items: ActiveMessage[], protectedTools: Set<string>) {
  const sites = new Map<
    string,
    { item: ActiveMessage; name: string; args: Record<string, unknown> }
  >();
  for (const item of items) {
    for (const call of toolCalls(item.message)) {
      if (typeof call.id !== "string") continue;
      const name = typeof call.name === "string" ? call.name : "";
      if (protectedTools.has(name)) {
        sites.delete(call.id);
        continue;
      }
      const args = call.arguments && typeof call.arguments === "object" ? call.arguments : {};
      sites.set(call.id, { item, name, args });
    }
  }
  return sites;
}

/**
 * Stage 2: optional stateless passive pruning on active uncompressed messages only.
 * `items` is the private working copy, so every rule overwrites it in place and the request
 * messages are never touched. Protects the most recent `protectedRecentTurns` human turns and
 * any tool listed in `protectedTools` (always including `compress`).
 */
export function prune(items: ActiveMessage[], config: Policy["pruning"]): void {
  if (!config.enabled) return;

  const protectedTools = new Set<string>([
    ...BASE_PROTECTED_TOOLS,
    ...(config.protectedTools ?? []),
  ]);
  // Only visible durable messages carry a turn distance; injected items never qualify.
  const prunable = (item: ActiveMessage) => item.node.laterTurns >= config.protectedRecentTurns;
  const calls = indexVisibleCalls(items, protectedTools);

  // Rules 1 and 2 share one reverse traversal: when the newest occurrence of an operation is
  // seen first, every earlier occurrence of it is the stale one and gets overwritten in place.
  const seenSignatures = new Set<string>();
  const seenWritePaths = new Set<string>();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];

    if (item.message.role === "toolResult") {
      // Rule 1: identical (toolName + canonical args) results keep only the latest text.
      if (!config.deduplicateTools) continue;
      const call = calls.get(item.message.toolCallId);
      if (!call) continue;
      const signature = `${call.name}::${canonicalJson(call.args)}`;
      if (seenSignatures.has(signature) && prunable(item)) {
        item.message = withContent(item.message, [{ type: "text", text: DEDUPED_RESULT_TEXT }]);
      }
      seenSignatures.add(signature);
      continue;
    }

    // Rule 2: an earlier `write` to a file written again later loses its `content` argument.
    if (!config.supersedeWrites || protectedTools.has("write")) continue;
    // Writes in one batch also supersede earlier writes in the same batch.
    for (const call of toolCalls(item.message).reverse()) {
      if (call.name !== "write") continue;
      const args = call.arguments;
      const filePath = extractWritePath(args);
      if (!args || !filePath) continue;
      if (seenWritePaths.has(filePath) && prunable(item) && "content" in args) {
        args.content = SUPERSEDED_WRITE_TEXT;
      }
      seenWritePaths.add(filePath);
    }
  }

  // Rule 3: failed calls older than `purgeErrorAfterTurns` keep their error text but lose
  // input arguments above the size threshold, in both the call and its own turn.
  if (!config.purgeErrors) return;
  const threshold = Math.max(1, config.purgeErrorAfterTurns);
  for (const item of items) {
    if (item.message.role !== "toolResult") continue;
    if (item.message.isError !== true || !prunable(item)) continue;
    if (item.node.laterTurns < threshold) continue;
    const call = calls.get(item.message.toolCallId);
    if (!call || !prunable(call.item)) continue;
    for (const [key, value] of Object.entries(call.args)) {
      if (typeof value === "string" && value.length > PURGE_ERROR_ARG_THRESHOLD) {
        call.args[key] = `[DCP purged: input of failed call older than ${threshold} turns]`;
      }
    }
  }
}
