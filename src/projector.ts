import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { BASE_PROTECTED_TOOLS } from "./config.ts";
import { applyAnchoredNudges, type DcpNudgeTracker } from "./nudges.ts";
import { stripAssistantMessageEcho } from "./strip.ts";
import {
  type DcpContextUsage,
  type DcpRuntimeState,
  type HydratedDcpBlock,
  type MessageContentBlock,
  type PiDcpConfig,
  type StandardAgentMessage,
  isStandardAgentMessage,
} from "./types.ts";

const STANDARD_ROLES = new Set(["user", "assistant", "toolResult"]);
const PURGE_ERROR_ARG_THRESHOLD = 500;

type TaggedMessage =
  | { kind: "synthetic_block"; alias: string; message: StandardAgentMessage }
  | {
      kind: "active_message";
      alias: string;
      entryId: string;
      msgIdx: number;
      message: StandardAgentMessage;
    }
  | { kind: "passthrough"; message: AgentMessage };

export interface ProjectContextOptions {
  contextUsage?: DcpContextUsage;
  modelKey?: string;
  nudgeTracker?: DcpNudgeTracker;
}

function deepCloneMessage<T>(message: T): T {
  return structuredClone(message);
}

/**
 * Replaces a message's content while preserving every other field.
 * SAFETY: the three standard roles share the `role`/`content`/`timestamp` shape;
 * widening the union to `{...msg, content}` keeps one of them and only swaps content.
 */
function withContent(
  message: StandardAgentMessage,
  content: string | MessageContentBlock[]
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

function buildBlockPlaceholderText(block: HydratedDcpBlock): string {
  return `[DCP Block #${block.alias} | depth:${block.depth} | priority:${block.priority} | covers ${block.coveredMessageCount} msgs | ${block.title}]\n${block.summary}`;
}

function appendTextToMessage(message: StandardAgentMessage, suffix: string): StandardAgentMessage {
  const cloned = deepCloneMessage(message);
  const content = cloned.content;

  if (typeof content === "string") {
    return withContent(cloned, `${content}${suffix}`);
  }
  if (Array.isArray(content)) {
    // Append to the last text block if present; otherwise push a new text block
    const blocks = [...(content as MessageContentBlock[])];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const blk = blocks[i];
      if (blk && blk.type === "text" && typeof (blk as { text?: unknown }).text === "string") {
        blocks[i] = {
          ...blk,
          text: `${(blk as { text: string }).text}${suffix}`,
        } as MessageContentBlock;
        return withContent(cloned, blocks);
      }
    }
    blocks.push({ type: "text", text: suffix.trimStart() });
    return withContent(cloned, blocks);
  }
  return withContent(cloned, [{ type: "text", text: suffix.trimStart() }]);
}

function prependTextToUserMessage(
  message: StandardAgentMessage,
  prefix: string
): StandardAgentMessage {
  const cloned = deepCloneMessage(message);
  const content = cloned.content;

  if (typeof content === "string") {
    return withContent(cloned, `${prefix}\n\n---\n\n${content}`);
  }
  if (Array.isArray(content)) {
    return withContent(cloned, [
      { type: "text", text: `${prefix}\n\n---\n\n` },
      ...(content as MessageContentBlock[]),
    ]);
  }
  return withContent(cloned, `${prefix}`);
}

function extractWritePath(args: Record<string, unknown> | undefined): string | null {
  if (!args || typeof args !== "object") return null;
  const candidate = args.path ?? args.file_path ?? args.filePath;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim().replace(/^@/, "")
    : null;
}

/**
 * Stage 2: Optional stateless passive pruning on active uncompressed messages only.
 * Never mutates inputs; protects the most recent `protectedRecentTurns` user turns
 * and any tool listed in `protectedTools` (always including `compress`).
 */
function applyPassivePruning(
  items: TaggedMessage[],
  config: PiDcpConfig["passivePruning"]
): TaggedMessage[] {
  if (!config.enabled) return items;

  const protectedToolSet = new Set<string>([
    ...BASE_PROTECTED_TOOLS,
    ...(config.protectedTools ?? []),
  ]);

  // Assign turn index to each item (incremented on each user message)
  const turnIndices: number[] = [];
  let currentTurn = 0;
  for (const item of items) {
    if (item.kind === "active_message" && item.message.role === "user") {
      currentTurn++;
    }
    turnIndices.push(currentTurn);
  }
  const latestTurn = currentTurn;
  const isProtected = (idx: number): boolean => {
    if (items[idx].kind !== "active_message") return true;
    if (config.protectedRecentTurns <= 0) return false;
    return latestTurn - turnIndices[idx] < config.protectedRecentTurns;
  };

  // Build map from toolCallId -> { assistantItemIdx, toolName, args }
  const callInfoById = new Map<
    string,
    { itemIdx: number; blockIdx: number; toolName: string; args: Record<string, unknown> }
  >();

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== "active_message" || item.message.role !== "assistant") continue;
    if (!Array.isArray(item.message.content)) continue;
    for (let b = 0; b < item.message.content.length; b++) {
      const blk = item.message.content[b];
      if (blk && blk.type === "toolCall" && typeof blk.id === "string") {
        callInfoById.set(blk.id, {
          itemIdx: i,
          blockIdx: b,
          toolName: typeof blk.name === "string" ? blk.name : "",
          args:
            blk.arguments && typeof blk.arguments === "object"
              ? (blk.arguments as Record<string, unknown>)
              : {},
        });
      }
    }
  }

  // Clone items so Stage 2 remains strictly pure
  const result: TaggedMessage[] = items.map((item): TaggedMessage => {
    if (item.kind === "passthrough") {
      return { kind: "passthrough", message: deepCloneMessage(item.message) };
    }
    if (item.kind === "synthetic_block") {
      return {
        kind: "synthetic_block",
        alias: item.alias,
        message: deepCloneMessage(item.message),
      };
    }
    return {
      kind: "active_message",
      alias: item.alias,
      entryId: item.entryId,
      msgIdx: item.msgIdx,
      message: deepCloneMessage(item.message),
    };
  });

  // Rule 1: Deduplication — identical (toolName + canonical args), keep only latest toolResult
  if (config.deduplicateTools) {
    const signatureToResultIndices = new Map<string, number[]>();
    for (let i = 0; i < result.length; i++) {
      const item = result[i];
      if (item.kind !== "active_message" || item.message.role !== "toolResult") continue;
      const callId = item.message.toolCallId;
      if (typeof callId !== "string") continue;
      const callInfo = callInfoById.get(callId);
      if (!callInfo) continue;
      if (protectedToolSet.has(callInfo.toolName)) continue;

      const sig = `${callInfo.toolName}::${canonicalJson(callInfo.args)}`;
      const list = signatureToResultIndices.get(sig) ?? [];
      list.push(i);
      signatureToResultIndices.set(sig, list);
    }

    for (const indices of signatureToResultIndices.values()) {
      if (indices.length <= 1) continue;
      // Keep the last occurrence; prune earlier ones that are outside protectedRecentTurns
      for (let k = 0; k < indices.length - 1; k++) {
        const idx = indices[k];
        if (isProtected(idx)) continue;
        const dedupTarget = result[idx];
        if (dedupTarget.kind !== "active_message") continue;
        dedupTarget.message = withContent(dedupTarget.message, [
          {
            type: "text",
            text: "[DCP deduped: identical call superseded by later output]",
          },
        ]);
      }
    }
  }

  // Rule 2: Supersede Writes — earlier `write` calls to the same file path have `content` replaced
  if (config.supersedeWrites && !protectedToolSet.has("write")) {
    const pathToWriteCalls = new Map<string, Array<{ itemIdx: number; blockIdx: number }>>();
    for (let i = 0; i < result.length; i++) {
      const item = result[i];
      if (item.kind !== "active_message" || item.message.role !== "assistant") continue;
      if (!Array.isArray(item.message.content)) continue;
      for (let b = 0; b < item.message.content.length; b++) {
        const blk = item.message.content[b];
        if (blk && blk.type === "toolCall" && blk.name === "write") {
          const filePath = extractWritePath(blk.arguments as Record<string, unknown> | undefined);
          if (!filePath) continue;
          const list = pathToWriteCalls.get(filePath) ?? [];
          list.push({ itemIdx: i, blockIdx: b });
          pathToWriteCalls.set(filePath, list);
        }
      }
    }

    for (const calls of pathToWriteCalls.values()) {
      if (calls.length <= 1) continue;
      for (let k = 0; k < calls.length - 1; k++) {
        const { itemIdx, blockIdx } = calls[k];
        if (isProtected(itemIdx)) continue;
        const writeTarget = result[itemIdx];
        if (writeTarget.kind !== "active_message") continue;
        if (!Array.isArray(writeTarget.message.content)) continue;
        const contentArr = writeTarget.message.content as MessageContentBlock[];
        const blk = contentArr[blockIdx];
        if (blk && blk.type === "toolCall" && blk.arguments && typeof blk.arguments === "object") {
          const args = blk.arguments as Record<string, unknown>;
          if ("content" in args) {
            args.content = "[DCP superseded: file later overwritten]";
          }
        }
      }
    }
  }

  // Rule 3: Purge Errors — for isError toolResults older than purgeErrorAfterTurns,
  // keep error result text itself, purge large (>500 chars) input args in corresponding toolCall
  if (config.purgeErrors) {
    const threshold = Math.max(1, config.purgeErrorAfterTurns);
    for (let i = 0; i < result.length; i++) {
      const item = result[i];
      if (item.kind !== "active_message" || item.message.role !== "toolResult") continue;
      if (item.message.isError !== true) continue;
      if (isProtected(i)) continue;

      const ageTurns = latestTurn - turnIndices[i];
      if (ageTurns < threshold) continue;

      const callId = item.message.toolCallId;
      if (typeof callId !== "string") continue;
      const callInfo = callInfoById.get(callId);
      if (!callInfo || isProtected(callInfo.itemIdx)) continue;
      if (protectedToolSet.has(callInfo.toolName)) continue;

      const callTarget = result[callInfo.itemIdx];
      if (callTarget.kind !== "active_message") continue;
      if (!Array.isArray(callTarget.message.content)) continue;
      const contentArr = callTarget.message.content as MessageContentBlock[];
      const blk = contentArr[callInfo.blockIdx];
      if (blk && blk.type === "toolCall" && blk.arguments && typeof blk.arguments === "object") {
        const args = blk.arguments as Record<string, unknown>;
        for (const [key, val] of Object.entries(args)) {
          if (typeof val === "string" && val.length > PURGE_ERROR_ARG_THRESHOLD) {
            args[key] = `[DCP purged: input of failed call older than ${threshold} turns]`;
          }
        }
      }
    }
  }

  return result;
}

/**
 * Pure-function projection pipeline executed in Pi's `context` hook:
 *   Stage 1: Active tree folding + assistant echo stripping + adjacent role normalization
 *   Stage 2: Optional stateless passive pruning (active messages only, honoring protectedTools)
 *   Stage 3: Short alias marker injection (\n@mN@) on active messages
 *   Stage 4: Optional anchored context-limit / turn / iteration nudges
 *
 * Never mutates `inputMessages` or writes to disk.
 */
export function projectContextMessages(
  inputMessages: AgentMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  options: ProjectContextOptions = {}
): AgentMessage[] {
  if (!Array.isArray(inputMessages) || inputMessages.length === 0) {
    return [];
  }

  // Align standard messages in inputMessages with state.orderedMessages
  const standardPositions: number[] = [];
  for (let i = 0; i < inputMessages.length; i++) {
    if (STANDARD_ROLES.has(inputMessages[i]?.role)) {
      standardPositions.push(i);
    }
  }

  // If built-in compaction trimmed earlier messages, align to the tail of state.orderedMessages
  const offset = Math.max(0, state.orderedMessages.length - standardPositions.length);
  const inputIdxToBranchNode = new Map<number, (typeof state.orderedMessages)[number]>();
  for (let k = 0; k < standardPositions.length; k++) {
    const branchIdx = offset + k;
    if (branchIdx < state.orderedMessages.length) {
      inputIdxToBranchNode.set(standardPositions[k], state.orderedMessages[branchIdx]);
    }
  }

  // Stage 1: Active tree folding + assistant echo stripping
  const stage1: TaggedMessage[] = [];
  const emittedTopBlocks = new Set<string>();

  for (let i = 0; i < inputMessages.length; i++) {
    const rawMsg = inputMessages[i];
    const node = inputIdxToBranchNode.get(i);
    if (!node) {
      // Non-standard message (e.g., compactionSummary, branchSummary, custom): pass through cloned
      stage1.push({
        kind: "passthrough",
        message: deepCloneMessage(rawMsg),
      });
      continue;
    }

    const chain = state.entryToBlockChain.get(node.entryId);
    if (chain && chain.length > 0) {
      const topBlock = chain[chain.length - 1];
      if (!emittedTopBlocks.has(topBlock.blockId)) {
        emittedTopBlocks.add(topBlock.blockId);
        stage1.push({
          kind: "synthetic_block",
          alias: topBlock.alias,
          message: {
            role: "user",
            content: buildBlockPlaceholderText(topBlock),
            timestamp: topBlock.createdAt,
          },
        });
      }
      // Original message covered by topBlock is folded out of the projected context
    } else if (isStandardAgentMessage(rawMsg)) {
      const cloned = deepCloneMessage(rawMsg);
      const cleaned =
        cloned.role === "assistant" ? stripAssistantMessageEcho(cloned) : cloned;
      stage1.push({
        kind: "active_message",
        alias: node.alias,
        entryId: node.entryId,
        msgIdx: node.index,
        message: cleaned,
      });
    } else {
      stage1.push({ kind: "passthrough", message: deepCloneMessage(rawMsg) });
    }
  }

  // Stage 1b: Adjacent role normalization for synthetic blocks
  // Prevents consecutive `user`-role messages when multiple top-level blocks are adjacent
  // or when a synthetic block immediately precedes an active `user` message.
  const normalized: TaggedMessage[] = [];
  for (const item of stage1) {
    const prev = normalized[normalized.length - 1];
    if (item.kind === "synthetic_block" && prev?.kind === "synthetic_block") {
      prev.message = withContent(
        prev.message,
        `${String(prev.message.content)}\n\n---\n\n${String(item.message.content)}`
      );
    } else if (
      item.kind === "active_message" &&
      item.message.role === "user" &&
      prev?.kind === "synthetic_block"
    ) {
      // Merge the synthetic block summary header above the active user message so role alternation stays valid
      // while preserving item.alias and item.entryId for Stage 3/4.
      normalized[normalized.length - 1] = {
        kind: "active_message",
        alias: item.alias,
        entryId: item.entryId,
        msgIdx: item.msgIdx,
        message: prependTextToUserMessage(item.message, String(prev.message.content)),
      };
    } else {
      normalized.push(item);
    }
  }

  // Stage 2: Optional stateless passive pruning (only on active uncompressed messages)
  const stage2 = applyPassivePruning(normalized, config.passivePruning);

  // Stage 3: Short alias marker injection (\n@mN@) on active messages only
  const stage3: TaggedMessage[] = stage2.map((item) => {
    if (item.kind === "active_message" && item.alias) {
      return {
        ...item,
        message: appendTextToMessage(item.message, `\n@${item.alias}@`),
      };
    }
    return item;
  });

  // Stage 4: Optional anchored nudges (when context usage and tracker are provided)
  const stage4 =
    options.nudgeTracker && options.contextUsage
      ? applyAnchoredNudges(
          stage3,
          state,
          config,
          options.nudgeTracker,
          options.contextUsage,
          options.modelKey
        )
      : stage3;

  return stage4.map((item) => item.message);
}
