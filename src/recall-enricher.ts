import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ancestors,
  messagesOf,
  type BranchMessageNode,
  type DcpRuntimeState,
  type HydratedDcpBlock,
} from "./history.ts";
import type { StandardAgentMessage } from "./messages.ts";
import type { PiDcpConfig } from "./config.ts";
import {
  isSessionSearchDetails,
  type IncomingSearchHitMeta,
  type IncomingSessionSearchDetails,
} from "./protocol.ts";

export interface RecallEnrichOptions {
  /** Override temporary directory for unit tests (defaults to path.join(os.tmpdir(), "pi-dcp")) */
  tempDir?: string;
}

export interface RecallEnrichResult {
  enrichedText: string;
  expandedBlockIds: string[];
  overflowFiles: string[];
}

interface FoldedHitGroup {
  leafBlock: HydratedDcpBlock;
  hits: IncomingSearchHitMeta[];
}

/** Default spill directory; also the only place `cleanupExpiredRecallFiles` looks at. */
function defaultRecallDir(): string {
  return path.join(os.tmpdir(), "pi-dcp");
}

/** Raw text of a visible message; tool calls become inert text, media are skipped. */
function formatMessageRawText(message: StandardAgentMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "toolCall") {
      const name = typeof block.name === "string" ? block.name : "";
      let args = "{}";
      try {
        args = JSON.stringify(block.arguments ?? {});
      } catch {
        args = "[unserializable]";
      }
      parts.push(`[toolCall:${name}] ${args}`);
    }
  }
  return parts.join("\n");
}

/** Fixed-width local time; missing or non-finite timestamps keep rows aligned. */
function formatTime(timestamp: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "--:--:--";
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return [pad(date.getHours()), pad(date.getMinutes()), pad(date.getSeconds())].join(":");
}

/** Tool results keep their tool name so the model can tell log output from prose. */
function roleLabel(role: string, toolName?: string): string {
  return role === "toolResult" && typeof toolName === "string" ? `toolResult (${toolName})` : role;
}

/** Local window around the first query match, falling back to the head of the text. */
function extractLocalWindow(
  fullText: string,
  query: string,
  isRegex: boolean,
  radius: number,
): string {
  let index = -1;
  let length = 1;
  if (isRegex) {
    try {
      const match = new RegExp(query, "i").exec(fullText);
      if (match) {
        index = match.index;
        length = Math.max(match[0].length, 1);
      }
    } catch {
      // Invalid or unsupported pattern: treat it as a miss.
    }
  } else {
    index = fullText.toLowerCase().indexOf(query.toLowerCase());
    length = Math.max(query.length, 1);
  }

  if (index === -1) {
    const head = fullText.slice(0, radius * 2);
    return fullText.length > head.length ? `${head} ...` : head;
  }

  const start = Math.max(0, index - radius);
  const end = Math.min(fullText.length, index + length + radius);
  const slice = fullText.slice(start, end);
  return `${start > 0 ? "... " : ""}${slice}${end < fullText.length ? " ..." : ""}`;
}

/** Position label for one entry of the top-down ancestor path. */
function ancestorRoleTag(position: number, total: number, depth: number): string {
  if (total === 1) return "top-level/leaf";
  if (position === 0) return "top-level";
  return position === total - 1 ? "leaf" : `depth ${depth}`;
}

/** Render a path from the outermost block down to this hit's leaf. */
function renderAncestorPath(leaf: HydratedDcpBlock): string {
  const topDown = [...ancestors(leaf).reverse(), leaf];
  const pathHeader = topDown
    .map((blk, i) => `#${blk.alias} (${ancestorRoleTag(i, topDown.length, blk.depth)})`)
    .join(" -> ");

  const lines = [`  Ancestor Summary Path: ${pathHeader}`];
  for (const blk of topDown) {
    lines.push(
      `  - #${blk.alias} [depth:${blk.depth}, ${blk.coveredMessageCount} msgs] ${blk.title}`,
    );
    lines.push(`    Summary: ${blk.summary}`);
  }
  return lines.join("\n");
}

/** Sole access to a block's raw messages; the final range model uses messagesOf(history, block). */

function renderLeafBlockTranscript(
  leafBlock: HydratedDcpBlock,
  messages: readonly BranchMessageNode[],
  hitEntryIds: Set<string>,
): string {
  const lines = [
    `=== Leaf Block #${leafBlock.alias} (${leafBlock.title}) — ${messages.length} raw message(s) ===`,
  ];

  for (const node of messages) {
    const hitBadge = hitEntryIds.has(node.entryId) ? " <<< HIT >>>" : "";
    const role = node.message.role;
    const label = role === "toolResult" ? roleLabel(role, node.message.toolName) : role;
    lines.push(
      `\n[${node.alias} | ${label} | entry: ${node.entryId} | ${formatTime(node.timestamp)}]${hitBadge}`,
    );
    lines.push(formatMessageRawText(node.message));
  }

  return lines.join("\n");
}

/** Writes the full transcript to a unique `recall-*.md` file so `read` can page through it. */
function spillLeafBlockToDisk(
  leafBlock: HydratedDcpBlock,
  ancestorPathText: string,
  fullTranscript: string,
  tempDir: string,
): string {
  fs.mkdirSync(tempDir, { recursive: true });
  const shortId = crypto.randomBytes(2).toString("hex");
  const filePath = path.join(tempDir, `recall-${Math.floor(Date.now() / 1000)}-${shortId}.md`);

  const mdContent = [
    `# DCP Recall Overflow — Block #${leafBlock.alias}: ${leafBlock.title}`,
    "",
    ancestorPathText,
    "",
    "---",
    "",
    fullTranscript,
    "",
  ].join("\n");

  fs.writeFileSync(filePath, mdContent, "utf8");
  return filePath;
}

/** Keep first-hit order while collecting every badge for a folded leaf before rendering it. */
function groupHits(hits: IncomingSearchHitMeta[], state: DcpRuntimeState) {
  const items: ({ hit: IncomingSearchHitMeta } | FoldedHitGroup)[] = [];
  const groups = new Map<HydratedDcpBlock, FoldedHitGroup>();
  for (const hit of hits) {
    const leafBlock =
      hit.branchStatus === "active_branch" ? state.byEntryId.get(hit.entryId)?.parent : undefined;
    if (!leafBlock) {
      items.push({ hit });
      continue;
    }
    let group = groups.get(leafBlock);
    if (!group) {
      group = { leafBlock, hits: [] };
      groups.set(leafBlock, group);
      items.push(group);
    }
    group.hits.push(hit);
  }
  return items;
}

/** One numbered item: the annotation head plus body lines that are already formatted. */
function numberedItem(itemNumber: number, head: string, body: readonly string[]): string {
  return [`${itemNumber}. ${head}`, ...body].join("\n");
}

/** Snippet lines stay indented under their annotation line. */
function snippetBody(hit: IncomingSearchHitMeta): string[] {
  return hit.snippet.split("\n").map((line) => `   ${line}`);
}

/** Header of an item whose hit the model can still read verbatim. */
function hitHead(hit: IncomingSearchHitMeta, state: DcpRuntimeState): string {
  const fields = `${roleLabel(hit.role, hit.toolName || undefined)} | entry: ${hit.entryId} | ${formatTime(hit.timestamp)}]`;
  if (hit.branchStatus === "active_branch") {
    const alias = state.byEntryId.get(hit.entryId)?.alias;
    return `[active uncompressed${alias ? ` | @${alias}@` : ""} | ${fields}`;
  }
  if (hit.branchStatus === "other_branch") {
    return `[other branch | ${fields} (not on the active branch)`;
  }
  return `[cross-session | ${hit.sessionId} | ${fields}`;
}

function renderHeader(details: IncomingSessionSearchDetails): string {
  return `[session_search + DCP Recall] query=${JSON.stringify(details.query)} scope=${details.scope} (${details.hits.length}/${details.totalMatches} hits)`;
}

/** True when a scan stopped before covering every historical session. */
function isIncompleteScan(details: IncomingSessionSearchDetails): boolean {
  return Boolean(
    details.incomplete || details.truncatedByGuardrail || (details.unindexedFiles ?? 0) > 0,
  );
}

/** Nothing matched: cross-session scans distinguish "absent" from "not indexed yet". */
function renderNoHits(details: IncomingSessionSearchDetails): RecallEnrichResult {
  const header = renderHeader(details);
  if (details.scope === "current_session" || !isIncompleteScan(details)) {
    return {
      enrichedText: `${header}\nNo matching raw log entries found.`,
      expandedBlockIds: [],
      overflowFiles: [],
    };
  }

  const indexed = details.indexedFiles ?? 0;
  return {
    enrichedText: [
      header,
      `[Search incomplete] Indexed ${indexed}/${details.totalHistoricalFiles ?? indexed} historical session(s) (${details.unindexedFiles ?? 0} not yet indexed).`,
      "No matches found in the scanned subset — do not assume the item does not exist. Retry the same query to continue incremental indexing.",
    ].join("\n"),
    expandedBlockIds: [],
    overflowFiles: [],
  };
}

/** Inline windows kept for a spilled block: one per hit, so no hit stays invisible. */
function renderLocalWindows(
  group: FoldedHitGroup,
  state: DcpRuntimeState,
  details: IncomingSessionSearchDetails,
  radius: number,
): string[] {
  const windows: string[] = [];
  for (const hit of group.hits) {
    const node = state.byEntryId.get(hit.entryId);
    const rawText = node ? formatMessageRawText(node.message) : hit.snippet;
    const window = extractLocalWindow(rawText, details.query, details.isRegex, radius);
    windows.push(
      `  [Local Window | ${node?.alias ?? hit.entryId} | entry: ${hit.entryId} <<< HIT >>>]\n${window}`,
    );
  }
  return windows;
}

/**
 * Synchronously enriches a pi-session-search tool_result with:
 * - Active uncompressed marker annotation (@mN@)
 * - Ancestor summary chain + deduplicated leaf block raw expansion for folded hits
 * - Spill-to-disk overflow protection when total inline budget is exceeded
 * - Clean pass-through annotations for other_branch / other_session hits
 */
export function enrichSessionSearchResult(
  details: IncomingSessionSearchDetails,
  state: DcpRuntimeState,
  config: PiDcpConfig["recall"],
  options: RecallEnrichOptions = {},
): RecallEnrichResult {
  const tempDir = options.tempDir ?? defaultRecallDir();
  const { maxInlineChars, overflowSnippetRadius: overflowRadius } = config;
  if (details.hits.length === 0) return renderNoHits(details);

  const header = renderHeader(details);
  const isCrossSession = details.scope !== "current_session";
  const sections: string[] = [header, ""];
  const expandedBlockIds: string[] = [];
  const overflowFiles: string[] = [];
  let usedChars = header.length + 2;
  for (const [index, item] of groupHits(details.hits, state).entries()) {
    let text: string;
    if ("leafBlock" in item) {
      const { leafBlock } = item;
      expandedBlockIds.push(leafBlock.blockId);

      const hitEntryIds = new Set(item.hits.map((current) => current.entryId));
      const messages = messagesOf(state, leafBlock);
      const head = `[folded-block recall | leaf block #${leafBlock.alias} | hit entry: ${[...hitEntryIds].join(", ")}]`;
      const ancestorPath = renderAncestorPath(leafBlock);
      const transcript = renderLeafBlockTranscript(leafBlock, messages, hitEntryIds);

      const fullText = numberedItem(index + 1, head, [ancestorPath, "", transcript]);
      if (usedChars + fullText.length <= maxInlineChars) {
        text = fullText;
      } else {
        // Overflow: spill the full transcript and keep only local windows around each hit.
        const overflowPath = spillLeafBlockToDisk(leafBlock, ancestorPath, transcript, tempDir);
        overflowFiles.push(overflowPath);
        text = numberedItem(index + 1, head, [
          ancestorPath,
          "",
          ...renderLocalWindows(item, state, details, overflowRadius),
          "",
          `[DCP Recall Overflow] Full leaf block (#${leafBlock.alias}, ${messages.length} msgs, ${transcript.length.toLocaleString("en-US")} chars) exceeds inline budget (${maxInlineChars.toLocaleString("en-US")} chars).`,
          `Full raw transcript saved to: ${overflowPath}`,
          "Tip: Use the built-in `read` tool with offset/limit to inspect specific sections if needed.",
        ]);
      }
    } else {
      text = numberedItem(index + 1, hitHead(item.hit, state), snippetBody(item.hit));
    }
    sections.push(text);
    usedChars += text.length + 2;
  }

  if (isCrossSession && details.scannedFiles !== undefined) {
    const suffix = isIncompleteScan(details)
      ? ` (incomplete: ${details.unindexedFiles ?? 0} session(s) not yet indexed or stopped early by guardrail — retry to cover remaining history)`
      : "";
    sections.push(
      `[Cross-session scan] Scanned ${details.scannedFiles} historical session file(s)${suffix}.`,
    );
  }

  return {
    enrichedText: sections.join("\n\n"),
    expandedBlockIds,
    overflowFiles,
  };
}

/**
 * Asynchronously deletes recall-*.md files older than retentionDays in os.tmpdir()/pi-dcp.
 * A missing directory, a concurrent delete or a permission error all count as "nothing deleted".
 */
export async function cleanupExpiredRecallFiles(
  retentionDays: number = 7,
  tempDir: string = defaultRecallDir(),
): Promise<number> {
  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let deleted = 0;
  try {
    for (const file of await fs.promises.readdir(tempDir)) {
      if (!file.startsWith("recall-") || !file.endsWith(".md")) continue;
      const fullPath = path.join(tempDir, file);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.isFile() && stat.mtimeMs < cutoffMs) {
          await fs.promises.unlink(fullPath);
          deleted += 1;
        }
      } catch {
        // Ignore race conditions or permission errors for a single file.
      }
    }
  } catch {
    // Missing or unreadable spill directory: nothing to clean up.
  }
  return deleted;
}

export { isSessionSearchDetails };
