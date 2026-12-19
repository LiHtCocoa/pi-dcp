import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LocatorMode, PiDcpConfig } from "./config.ts";
import { ancestors, messagesOf, type DcpRuntimeState } from "./history.ts";
import { getStrategy } from "./locators/registry.ts";
import { messageText } from "./messages.ts";
import type { IncomingSessionSearchDetails } from "./protocol.ts";

export interface RecallEnrichResult {
  enrichedText: string;
  expandedBlockIds: string[];
  overflowFiles: string[];
}

export interface RecallEnrichOptions {
  tempDir?: string;
  locatorMode?: LocatorMode;
}

const defaultDir = () => path.join(os.tmpdir(), "pi-dcp");
const roleTag = (role: string, tool?: string) =>
  role === "toolResult" && tool ? `toolResult (${tool})` : role;
const fmtTime = (ts: number) =>
  ts && Number.isFinite(ts) ? new Date(ts).toTimeString().slice(0, 8) : "--:--:--";

function localWindow(text: string, query: string, isRegex: boolean, radius: number): string {
  let [idx, len] = [-1, Math.max(query.length, 1)];
  if (isRegex) {
    try {
      const m = new RegExp(query, "i").exec(text);
      if (m) [idx, len] = [m.index, Math.max(m[0].length, 1)];
    } catch {}
  } else idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return text.length > radius * 2 ? `${text.slice(0, radius * 2)} ...` : text;
  const [s, e] = [Math.max(0, idx - radius), Math.min(text.length, idx + len + radius)];
  return `${s > 0 ? "... " : ""}${text.slice(s, e)}${e < text.length ? " ..." : ""}`;
}

export function enrichSessionSearchResult(
  details: IncomingSessionSearchDetails,
  state: DcpRuntimeState,
  config: PiDcpConfig["recall"],
  options: RecallEnrichOptions = {},
): RecallEnrichResult {
  const tempDir = options.tempDir ?? defaultDir();
  const mode: LocatorMode = options.locatorMode ?? "seq";
  const strategy = getStrategy(mode);
  const fmt = strategy.formatRecall();
  const blockLabel = (b: { alias: string; title: string }) => fmt.blockLabel(b);
  const blockHeading = (b: { alias: string; title: string }) => fmt.blockHeading(b);
  const blockBulletPrefix = (b: { alias: string; title: string }) => fmt.blockBulletPrefix(b);
  const msgPrefix = (alias: string) => fmt.msgPrefix(alias);
  const { maxInlineChars, overflowSnippetRadius } = config;
  const hdr = `[session_search + DCP Recall] query=${JSON.stringify(details.query)} scope=${details.scope} (${details.hits.length}/${details.totalMatches} hits)`;
  const incomplete = Boolean(
    details.incomplete || details.truncatedByGuardrail || (details.unindexedFiles ?? 0) > 0,
  );
  if (!details.hits.length) {
    const idx = details.indexedFiles ?? 0;
    const msg =
      details.scope !== "current_session" && incomplete
        ? `[Search incomplete] Indexed ${idx}/${details.totalHistoricalFiles ?? idx} sessions (${details.unindexedFiles ?? 0} not yet indexed). Retry to continue.`
        : "No matching raw log entries found.";
    return { enrichedText: `${hdr}\n${msg}`, expandedBlockIds: [], overflowFiles: [] };
  }

  const groups = Map.groupBy(details.hits, (h, i) =>
    h.branchStatus === "active_branch" ? (state.byEntryId.get(h.entryId)?.parent ?? i) : i,
  );
  const sections = [hdr, ""];
  const expandedBlockIds: string[] = [];
  const overflowFiles: string[] = [];
  let [used, num] = [hdr.length + 2, 0];

  for (const [item, hits] of groups) {
    num++;
    let text: string;
    if (typeof item === "number") {
      const h = hits[0];
      const meta = `${roleTag(h.role, h.toolName)} | entry: ${h.entryId} | ${fmtTime(h.timestamp)}]`;
      const alias =
        h.branchStatus === "active_branch" ? state.byEntryId.get(h.entryId)?.alias : undefined;
      const activeMarker = alias ? fmt.activeMarker(alias) : "";
      const prefix =
        h.branchStatus === "active_branch"
          ? `[active uncompressed${activeMarker} | `
          : h.branchStatus === "other_branch"
            ? "[other branch | "
            : `[cross-session | ${h.sessionId} | `;
      text = [`${num}. ${prefix}${meta}`, ...h.snippet.split("\n").map((l) => `   ${l}`)].join(
        "\n",
      );
    } else {
      expandedBlockIds.push(item.blockId);
      const hitIds = new Set(hits.map((h) => h.entryId));
      const msgs = messagesOf(state, item);
      const head = `${num}. [folded recall | ${blockLabel(item)} | hits: ${[...hitIds].join(", ")}]`;
      const pathNodes = [...ancestors(item).reverse(), item];
      const chain = [
        `  Ancestor Summary Path: ${pathNodes.map((b, i) => `${blockLabel(b)}${pathNodes.length === 1 ? "" : i === 0 ? " (top-level)" : i === pathNodes.length - 1 ? " (leaf)" : ""}`).join(" -> ")}`,
        ...pathNodes.flatMap((b) => [
          `  - ${blockBulletPrefix(b)}[d:${b.depth}, ${b.coveredMessageCount} msgs] ${b.title}`,
          `    Summary: ${b.summary}`,
        ]),
      ].join("\n");
      const transcript = [
        `=== Leaf Block ${blockHeading(item)} — ${msgs.length} raw message(s) ===`,
        ...msgs.map((n) => {
          const tool = n.message.role === "toolResult" ? n.message.toolName : undefined;
          const badge = hitIds.has(n.entryId) ? " <<< HIT >>>" : "";
          return `\n[${msgPrefix(n.alias)}${roleTag(n.message.role, tool)} | entry: ${n.entryId} | ${fmtTime(n.timestamp)}]${badge}\n${messageText(n.message)?.text ?? ""}`;
        }),
      ].join("\n");
      const full = `${head}\n${chain}\n\n${transcript}`;
      if (used + full.length <= maxInlineChars) {
        text = full;
      } else {
        fs.mkdirSync(tempDir, { recursive: true });
        const file = path.join(tempDir, `recall-${crypto.randomUUID()}.md`);
        const overflowTitle = fmt.overflowTitle(item);
        fs.writeFileSync(
          file,
          `# DCP Recall Overflow — ${overflowTitle}\n\n${chain}\n\n---\n\n${transcript}\n`,
          { flag: "wx", mode: 0o600 },
        );
        overflowFiles.push(file);
        const wins = hits.map(({ entryId }) => {
          const n = state.byEntryId.get(entryId)!;
          const w = localWindow(
            messageText(n.message)?.text ?? "",
            details.query,
            details.isRegex,
            overflowSnippetRadius,
          );
          const winTag = fmt.windowTag({
            alias: n.alias,
            message: {
              role: n.message.role,
              ...(n.message.role === "toolResult" ? { toolName: n.message.toolName } : {}),
            },
          });
          return `  [Local Window | ${winTag} | ${entryId} <<< HIT >>>]\n${w}`;
        });
        text = `${head}\n${chain}\n\n${wins.join("\n")}\n\n[DCP Recall Overflow] ${blockLabel(item)} (${msgs.length} msgs, ${transcript.length} chars) exceeds ${maxInlineChars} chars.\nFull raw transcript saved to: ${file}\nUse the built-in \`read\` tool to inspect specific lines.`;
      }
    }
    sections.push(text);
    used += text.length + 2;
  }

  if (details.scope !== "current_session" && details.scannedFiles !== undefined) {
    const suffix = incomplete
      ? ` (incomplete: ${details.unindexedFiles ?? 0} unindexed — retry)`
      : "";
    sections.push(`[Cross-session scan] Scanned ${details.scannedFiles} file(s)${suffix}.`);
  }
  return { enrichedText: sections.join("\n\n"), expandedBlockIds, overflowFiles };
}

export async function cleanupExpiredRecallFiles(
  retentionDays = 7,
  tempDir = defaultDir(),
): Promise<number> {
  const cutoff = Date.now() - retentionDays * 86_400_000;
  let deleted = 0;
  try {
    for (const file of await fs.promises.readdir(tempDir)) {
      if (!file.startsWith("recall-") || !file.endsWith(".md")) continue;
      const p = path.join(tempDir, file);
      try {
        const stat = await fs.promises.stat(p);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          await fs.promises.unlink(p);
          deleted++;
        }
      } catch {}
    }
  } catch {}
  return deleted;
}
