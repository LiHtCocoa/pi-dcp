import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  isSessionSearchDetails,
  type BranchMessageNode,
  type DcpRuntimeState,
  type HydratedDcpBlock,
  type IncomingSearchHitMeta,
  type IncomingSessionSearchDetails,
  type PiDcpConfig,
  isStandardAgentMessage,
} from "./types.ts";

export interface RecallEnrichOptions {
  /** Override temporary directory for unit tests (defaults to path.join(os.tmpdir(), "pi-dcp")) */
  tempDir?: string;
}

export interface RecallEnrichResult {
  enrichedText: string;
  expandedBlockIds: string[];
  overflowFiles: string[];
}

function formatMessageRawText(message: AgentMessage): string {
  if (!isStandardAgentMessage(message)) return "";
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

function formatTime(timestamp: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return "--:--:--";
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function extractLocalWindow(
  fullText: string,
  query: string,
  isRegex: boolean,
  radius: number
): string {
  let matchIdx = -1;
  let matchLen = 1;
  try {
    if (isRegex) {
      const m = new RegExp(query, "i").exec(fullText);
      if (m && m.index !== undefined) {
        matchIdx = m.index;
        matchLen = Math.max(m[0].length, 1);
      }
    } else {
      matchIdx = fullText.toLowerCase().indexOf(query.toLowerCase());
      matchLen = Math.max(query.length, 1);
    }
  } catch {
    matchIdx = -1;
  }

  if (matchIdx === -1) {
    const slice = fullText.slice(0, radius * 2);
    return fullText.length > slice.length ? `${slice} ...` : slice;
  }

  const start = Math.max(0, matchIdx - radius);
  const end = Math.min(fullText.length, matchIdx + matchLen + radius);
  let slice = fullText.slice(start, end);
  if (start > 0) slice = `... ${slice}`;
  if (end < fullText.length) slice = `${slice} ...`;
  return slice;
}

/**
 * Renders ancestor summary path from top-level block down to innermost leaf block.
 * Input `chain` is [leafBlock, ..., topBlock]; we reverse for top-down drilldown display.
 */
function renderAncestorPath(chain: HydratedDcpBlock[]): string {
  const topDown = [...chain].reverse();
  const pathHeader = topDown
    .map((blk, i) => {
      const roleTag =
        topDown.length === 1
          ? "top-level/leaf"
          : i === 0
            ? "top-level"
            : i === topDown.length - 1
              ? "leaf"
              : `depth ${blk.depth}`;
      return `#${blk.alias} (${roleTag})`;
    })
    .join(" -> ");

  const lines = [`  Ancestor Summary Path: ${pathHeader}`];
  for (const blk of topDown) {
    lines.push(`  - #${blk.alias} [depth:${blk.depth}, ${blk.coveredMessageCount} msgs] ${blk.title}`);
    lines.push(`    Summary: ${blk.summary}`);
  }
  return lines.join("\n");
}

function renderLeafBlockTranscript(
  leafBlock: HydratedDcpBlock,
  nodes: BranchMessageNode[],
  hitEntryIds: Set<string>
): string {
  const lines: string[] = [
    `=== Leaf Block #${leafBlock.alias} (${leafBlock.title}) — ${nodes.length} raw message(s) ===`,
  ];

  for (const node of nodes) {
    const isHit = hitEntryIds.has(node.entryId);
    const hitBadge = isHit ? " <<< HIT >>>" : "";
    const roleLabel =
      node.message.role === "toolResult" && typeof node.message.toolName === "string"
        ? `toolResult (${node.message.toolName})`
        : node.role;
    lines.push(
      `\n[${node.alias} | ${roleLabel} | entry: ${node.entryId} | ${formatTime(node.timestamp)}]${hitBadge}`
    );
    lines.push(formatMessageRawText(node.message));
  }

  return lines.join("\n");
}

function spillLeafBlockToDisk(
  leafBlock: HydratedDcpBlock,
  ancestorPathText: string,
  fullTranscript: string,
  tempDir: string
): string {
  fs.mkdirSync(tempDir, { recursive: true });
  const shortId = crypto.randomBytes(2).toString("hex");
  const ts = Math.floor(Date.now() / 1000);
  const fileName = `recall-${ts}-${shortId}.md`;
  const filePath = path.join(tempDir, fileName);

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
  options: RecallEnrichOptions = {}
): RecallEnrichResult {
  const tempDir = options.tempDir ?? path.join(os.tmpdir(), "pi-dcp");
  const maxInlineChars = config.maxInlineChars;
  const overflowRadius = config.overflowSnippetRadius;

  const header = `[session_search + DCP Recall] query=${JSON.stringify(details.query)} scope=${details.scope} (${details.hits.length}/${details.totalMatches} hits)`;
  const isCrossSession = details.scope !== "current_session";
  const isIncomplete = Boolean(
    details.incomplete || details.truncatedByGuardrail || (details.unindexedFiles ?? 0) > 0
  );
  if (details.hits.length === 0) {
    if (isCrossSession && isIncomplete) {
      const indexed = details.indexedFiles ?? 0;
      const total = details.totalHistoricalFiles ?? indexed;
      const unindexed = details.unindexedFiles ?? 0;
      return {
        enrichedText: [
          header,
          `[Search incomplete] Indexed ${indexed}/${total} historical session(s) (${unindexed} not yet indexed).`,
          "No matches found in the scanned subset — do not assume the item does not exist. Retry the same query to continue incremental indexing.",
        ].join("\n"),
        expandedBlockIds: [],
        overflowFiles: [],
      };
    }
    return {
      enrichedText: `${header}\nNo matching raw log entries found.`,
      expandedBlockIds: [],
      overflowFiles: [],
    };
  }

  // Group folded active_branch hits by leafBlock.blockId for EC-07 deduplication
  const leafBlockHitsMap = new Map<
    string,
    { leafBlock: HydratedDcpBlock; chain: HydratedDcpBlock[]; hits: IncomingSearchHitMeta[] }
  >();
  const processedLeafBlocks = new Set<string>();

  for (const hit of details.hits) {
    if (hit.branchStatus !== "active_branch") continue;
    const chain = state.entryToBlockChain.get(hit.entryId);
    if (chain && chain.length > 0) {
      const leafBlock = chain[0];
      const group = leafBlockHitsMap.get(leafBlock.blockId);
      if (group) {
        group.hits.push(hit);
      } else {
        leafBlockHitsMap.set(leafBlock.blockId, {
          leafBlock,
          chain,
          hits: [hit],
        });
      }
    }
  }

  const sections: string[] = [header, ""];
  let usedChars = header.length + 2;
  const expandedBlockIds: string[] = [];
  const overflowFiles: string[] = [];
  let itemNumber = 0;

  for (const hit of details.hits) {
    if (hit.branchStatus === "active_branch") {
      const chain = state.entryToBlockChain.get(hit.entryId);

      if (!chain || chain.length === 0) {
        // Active uncompressed message (EC-10)
        itemNumber++;
        const alias = state.msgIdToAlias.get(hit.entryId);
        const aliasTag = alias ? ` | @${alias}@` : "";
        const roleLabel =
          hit.role === "toolResult" && hit.toolName
            ? `toolResult (${hit.toolName})`
            : hit.role;
        const blockText = [
          `${itemNumber}. [active uncompressed${aliasTag} | ${roleLabel} | entry: ${hit.entryId} | ${formatTime(hit.timestamp)}]`,
          ...hit.snippet.split("\n").map((l) => `   ${l}`),
        ].join("\n");
        sections.push(blockText);
        usedChars += blockText.length + 2;
        continue;
      }

      // Folded hit inside a compression block — deduplicate by leafBlock.blockId
      const leafBlock = chain[0];
      if (processedLeafBlocks.has(leafBlock.blockId)) {
        continue;
      }
      processedLeafBlocks.add(leafBlock.blockId);
      expandedBlockIds.push(leafBlock.blockId);

      const group = leafBlockHitsMap.get(leafBlock.blockId)!;
      const hitEntryIds = new Set<string>(group.hits.map((h) => h.entryId));
      const leafEntryIds = state.blockToLeafEntryIds.get(leafBlock.blockId) ?? [];
      const leafNodes: BranchMessageNode[] = [];
      for (const id of leafEntryIds) {
        const idx = state.msgIdToIndex.get(id);
        if (idx !== undefined) {
          leafNodes.push(state.orderedMessages[idx]);
        }
      }

      itemNumber++;
      const hitEntriesLabel = Array.from(hitEntryIds).join(", ");
      const ancestorPathText = renderAncestorPath(group.chain);
      const fullTranscript = renderLeafBlockTranscript(leafBlock, leafNodes, hitEntryIds);

      const candidateInline = [
        `${itemNumber}. [folded-block recall | leaf block #${leafBlock.alias} | hit entry: ${hitEntriesLabel}]`,
        ancestorPathText,
        "",
        fullTranscript,
      ].join("\n");

      if (usedChars + candidateInline.length <= maxInlineChars) {
        sections.push(candidateInline);
        usedChars += candidateInline.length + 2;
      } else {
        // Overflow: spill full leaf block transcript to disk and return local window + read guidance
        const overflowPath = spillLeafBlockToDisk(
          leafBlock,
          ancestorPathText,
          fullTranscript,
          tempDir
        );
        overflowFiles.push(overflowPath);

        const localWindows: string[] = [];
        for (const h of group.hits) {
          const idx = state.msgIdToIndex.get(h.entryId);
          const node = idx !== undefined ? state.orderedMessages[idx] : undefined;
          const rawText = node ? formatMessageRawText(node.message) : h.snippet;
          const win = extractLocalWindow(rawText, details.query, details.isRegex, overflowRadius);
          localWindows.push(
            `  [Local Window | ${node?.alias ?? h.entryId} | entry: ${h.entryId} <<< HIT >>>]\n${win}`
          );
        }

        const overflowNotice = [
          `${itemNumber}. [folded-block recall | leaf block #${leafBlock.alias} | hit entry: ${hitEntriesLabel}]`,
          ancestorPathText,
          "",
          ...localWindows,
          "",
          `[DCP Recall Overflow] Full leaf block (#${leafBlock.alias}, ${leafNodes.length} msgs, ${fullTranscript.length.toLocaleString("en-US")} chars) exceeds inline budget (${maxInlineChars.toLocaleString("en-US")} chars).`,
          `Full raw transcript saved to: ${overflowPath}`,
          "Tip: Use the built-in `read` tool with offset/limit to inspect specific sections if needed.",
        ].join("\n");

        sections.push(overflowNotice);
        usedChars += overflowNotice.length + 2;
      }
    } else if (hit.branchStatus === "other_branch") {
      itemNumber++;
      const roleLabel =
        hit.role === "toolResult" && hit.toolName
          ? `toolResult (${hit.toolName})`
          : hit.role;
      const blockText = [
        `${itemNumber}. [other branch | ${roleLabel} | entry: ${hit.entryId} | ${formatTime(hit.timestamp)}] (not on the active branch)`,
        ...hit.snippet.split("\n").map((l) => `   ${l}`),
      ].join("\n");
      sections.push(blockText);
      usedChars += blockText.length + 2;
    } else {
      itemNumber++;
      const roleLabel =
        hit.role === "toolResult" && hit.toolName
          ? `toolResult (${hit.toolName})`
          : hit.role;
      const blockText = [
        `${itemNumber}. [cross-session | ${hit.sessionId} | ${roleLabel} | entry: ${hit.entryId} | ${formatTime(hit.timestamp)}]`,
        ...hit.snippet.split("\n").map((l) => `   ${l}`),
      ].join("\n");
      sections.push(blockText);
      usedChars += blockText.length + 2;
    }
  }

  if (isCrossSession && details.scannedFiles !== undefined) {
    const suffix = isIncomplete
      ? ` (incomplete: ${details.unindexedFiles ?? 0} session(s) not yet indexed or stopped early by guardrail — retry to cover remaining history)`
      : "";
    sections.push(
      `[Cross-session scan] Scanned ${details.scannedFiles} historical session file(s)${suffix}.`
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
 */
export async function cleanupExpiredRecallFiles(
  retentionDays: number = 7,
  tempDir: string = path.join(os.tmpdir(), "pi-dcp")
): Promise<number> {
  try {
    if (!fs.existsSync(tempDir)) return 0;
    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const files = await fs.promises.readdir(tempDir);
    let deleted = 0;

    for (const file of files) {
      if (!file.startsWith("recall-") || !file.endsWith(".md")) continue;
      const fullPath = path.join(tempDir, file);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.isFile() && stat.mtimeMs < cutoffMs) {
          await fs.promises.unlink(fullPath);
          deleted++;
        }
      } catch {
        // Ignore race conditions or permission errors
      }
    }
    return deleted;
  } catch {
    return 0;
  }
}

export { isSessionSearchDetails };
