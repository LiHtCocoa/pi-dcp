import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { toolResultMsg, userMsg } from "./helpers.ts";
import { buildRuntimeStateFromBranch } from "../src/tree-store.ts";
import { cleanupExpiredRecallFiles, enrichSessionSearchResult } from "../src/recall-enricher.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  type IncomingSessionSearchDetails,
} from "../src/types.ts";

const createdTempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-test-"));
  createdTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("recall-enricher: ancestor chain, deduplication, spill-to-disk & cleanup", () => {
  it("injects ancestor summary path, expands leaf block once for multiple hits (EC-07), and annotates active/other branches", () => {
    const entries: SessionEntry[] = [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-01T14:20:00.000Z",
        message: userMsg("Debug TokenRefreshTimeout"),
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: "2026-12-01T14:20:05.000Z",
        message: toolResultMsg({
          toolCallId: "tc1",
          toolName: "bash",
          text: "Error: TokenRefreshTimeout at src/auth/refresh.ts:88",
        }),
      },
      {
        type: "message",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-12-01T14:25:00.000Z",
        message: userMsg("Active follow-up on TokenRefreshTimeout"),
      },
      {
        type: "custom",
        id: "cb1",
        parentId: "e2",
        timestamp: "2026-12-01T14:21:00.000Z",
        customType: DCP_CUSTOM_TYPE,
        data: {
          version: DCP_SCHEMA_VERSION,
          blockId: "blk_leaf",
          title: "Auth refresh debugging",
          summary: "Found TokenRefreshTimeout in refresh.ts:88",
          priority: 2,
          depth: 0,
          children: [
            { kind: "message", id: "e1" },
            { kind: "message", id: "e2" },
          ],
          coveredMessageCount: 2,
          estimatedSavedChars: 40,
          createdAt: 1000,
        },
      },
      {
        type: "custom",
        id: "cb2",
        parentId: "cb1",
        timestamp: "2026-12-01T14:22:00.000Z",
        customType: DCP_CUSTOM_TYPE,
        data: {
          version: DCP_SCHEMA_VERSION,
          blockId: "blk_top",
          title: "Auth module milestone",
          summary: "Completed auth refresh fix",
          priority: 1,
          depth: 1,
          children: [{ kind: "block", id: "blk_leaf" }],
          coveredMessageCount: 2,
          estimatedSavedChars: 40,
          createdAt: 2000,
        },
      },
    ];

    const state = buildRuntimeStateFromBranch(entries, "cb2");

    const details: IncomingSessionSearchDetails = {
      schema: "pi-session-search/v1",
      query: "TokenRefreshTimeout",
      isRegex: false,
      scope: "current_session",
      totalMatches: 4,
      hits: [
        // Two hits inside the SAME leaf block blk_leaf -> must be deduplicated!
        {
          sessionId: "sess-1",
          entryId: "e1",
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "user",
          timestamp: Date.parse("2026-12-01T14:20:00.000Z"),
          snippet: "Debug TokenRefreshTimeout",
          fullTextLength: 25,
        },
        {
          sessionId: "sess-1",
          entryId: "e2",
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "toolResult",
          toolName: "bash",
          timestamp: Date.parse("2026-12-01T14:20:05.000Z"),
          snippet: "Error: TokenRefreshTimeout at src/auth/refresh.ts:88",
          fullTextLength: 52,
        },
        // Active uncompressed hit
        {
          sessionId: "sess-1",
          entryId: "e3",
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "user",
          timestamp: Date.parse("2026-12-01T14:25:00.000Z"),
          snippet: "Active follow-up on TokenRefreshTimeout",
          fullTextLength: 39,
        },
        // Historical branch hit
        {
          sessionId: "sess-1",
          entryId: "e_other",
          isCurrentSession: true,
          branchStatus: "other_branch",
          role: "assistant",
          timestamp: Date.parse("2026-12-01T13:45:12.000Z"),
          snippet: "Abandoned branch mention of TokenRefreshTimeout",
          fullTextLength: 47,
        },
      ],
    };

    const res = enrichSessionSearchResult(
      details,
      state,
      { maxInlineChars: 20_000, overflowSnippetRadius: 1_500, tempFileRetentionDays: 7 },
      { tempDir: makeTempDir() },
    );

    // Leaf block expanded strictly ONCE
    expect(res.expandedBlockIds).toEqual(["blk_leaf"]);
    expect(res.overflowFiles).toEqual([]);
    expect(res.enrichedText.match(/=== Leaf Block #b1/g)?.length).toBe(1);

    // Ancestor chain shows top-down #b2 -> #b1
    expect(res.enrichedText).toContain("#b2 (top-level) -> #b1 (leaf)");
    expect(res.enrichedText).toContain("Completed auth refresh fix");
    expect(res.enrichedText).toContain("Found TokenRefreshTimeout in refresh.ts:88");

    // Both hits highlighted inside leaf transcript
    expect(res.enrichedText).toContain("entry: e1");
    expect(res.enrichedText).toContain("entry: e2");
    expect(res.enrichedText.match(/<<< HIT >>>/g)?.length).toBe(2);

    // Active uncompressed hit annotated with @m3@
    expect(res.enrichedText).toContain("[active uncompressed | @m3@");

    // Historical branch preserved cleanly
    expect(res.enrichedText).toContain("[other branch | assistant | entry: e_other");
  });

  it("spills oversized leaf block to disk when exceeding maxInlineChars and cleans up expired files", async () => {
    const tempDir = makeTempDir();
    const hugeLog = `${"A".repeat(12_000)}\nError: TokenRefreshTimeout at line 88\n${"B".repeat(12_000)}`;

    const entries: SessionEntry[] = [
      {
        type: "message",
        id: "e1",
        parentId: null,
        timestamp: "2026-12-01T14:20:00.000Z",
        message: toolResultMsg({ toolCallId: "tc1", toolName: "bash", text: hugeLog }),
      },
      {
        type: "custom",
        id: "cb1",
        parentId: "e1",
        timestamp: "2026-12-01T14:21:00.000Z",
        customType: DCP_CUSTOM_TYPE,
        data: {
          version: DCP_SCHEMA_VERSION,
          blockId: "blk_big",
          title: "Huge build log",
          summary: "Contains TokenRefreshTimeout",
          priority: 3,
          depth: 0,
          children: [{ kind: "message", id: "e1" }],
          coveredMessageCount: 1,
          estimatedSavedChars: 24_000,
          createdAt: 1000,
        },
      },
    ];

    const state = buildRuntimeStateFromBranch(entries, "cb1");
    const details: IncomingSessionSearchDetails = {
      schema: "pi-session-search/v1",
      query: "TokenRefreshTimeout",
      isRegex: false,
      scope: "current_session",
      totalMatches: 1,
      hits: [
        {
          sessionId: "sess-1",
          entryId: "e1",
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "toolResult",
          toolName: "bash",
          timestamp: Date.parse("2026-12-01T14:20:00.000Z"),
          snippet: "... Error: TokenRefreshTimeout at line 88 ...",
          fullTextLength: hugeLog.length,
        },
      ],
    };

    const res = enrichSessionSearchResult(
      details,
      state,
      { maxInlineChars: 20_000, overflowSnippetRadius: 1_500, tempFileRetentionDays: 7 },
      { tempDir },
    );

    expect(res.overflowFiles.length).toBe(1);
    const spillFile = res.overflowFiles[0];
    expect(fs.existsSync(spillFile)).toBe(true);
    expect(res.enrichedText).toContain("[DCP Recall Overflow]");
    expect(res.enrichedText).toContain(spillFile);
    expect(res.enrichedText).toContain("built-in `read` tool");

    const diskContent = fs.readFileSync(spillFile, "utf8");
    expect(diskContent).toContain("Error: TokenRefreshTimeout at line 88");
    expect(diskContent).toContain("<<< HIT >>>");

    // Verify cleanup removes files older than 7 days while keeping fresh ones
    const oldFile = path.join(tempDir, "recall-1000000-abcd.md");
    fs.writeFileSync(oldFile, "expired", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, tenDaysAgo, tenDaysAgo);

    const deleted = await cleanupExpiredRecallFiles(7, tempDir);
    expect(deleted).toBe(1);
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(spillFile)).toBe(true);
  });
  it("preserves [Search incomplete] warning for other_sessions when indexing hits guardrail", () => {
    const state = buildRuntimeStateFromBranch([], null);
    const details: IncomingSessionSearchDetails = {
      schema: "pi-session-search/v1",
      query: "MissingBecauseCold",
      isRegex: false,
      scope: "other_sessions",
      totalMatches: 0,
      hits: [],
      scannedFiles: 0,
      indexedFiles: 2,
      totalHistoricalFiles: 10,
      unindexedFiles: 8,
      truncatedByGuardrail: true,
      incomplete: true,
    };

    const res = enrichSessionSearchResult(
      details,
      state,
      { maxInlineChars: 20_000, overflowSnippetRadius: 1_500, tempFileRetentionDays: 7 },
      { tempDir: makeTempDir() },
    );

    expect(res.enrichedText).toContain("[Search incomplete]");
    expect(res.enrichedText).toContain("8 not yet indexed");
    expect(res.enrichedText).not.toContain("No matching raw log entries found.");
  });
});
