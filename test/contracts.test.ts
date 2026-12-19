import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_PI_DCP_CONFIG,
  isDcpEnabledForModel,
  loadPiDcpConfigWithWarnings,
  resolvePolicy,
  type PiDcpConfig,
} from "../src/config.ts";
import { compress } from "../src/compression.ts";
import { DcpSession, planContextProjection } from "../src/session.ts";
import { buildRuntimeStateFromBranch, messagesOf } from "../src/history.ts";
import { project, prune, type ActiveMessage } from "../src/projection.ts";
import { cleanupExpiredRecallFiles, enrichSessionSearchResult } from "../src/recall-enricher.ts";
import { buildBrowserSnapshot, DcpBrowser } from "../src/browser.ts";
import { stripAssistantMessageEcho, stripDcpEchoFromString } from "../src/messages.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  type DcpBlockRecord,
} from "../src/protocol.ts";
import { msg, textOf, toolResultMsg, userMsg } from "./helpers.ts";

const SEQ_CONFIG: PiDcpConfig = {
  ...DEFAULT_PI_DCP_CONFIG,
  locator: { mode: "seq" },
};

function makeHarness(config: PiDcpConfig = SEQ_CONFIG) {
  const sm = SessionManager.inMemory();
  let failNextAppend = false;
  const pi = {
    appendEntry: (k: string, data: unknown) => {
      if (failNextAppend) {
        failNextAppend = false;
        throw new Error("disk full");
      }
      return sm.appendCustomEntry(k, data);
    },
    getActiveTools: () => ["compress", "codemode"],
  } as unknown as ExtensionAPI;
  const session = new DcpSession(pi, config);
  let usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  let model: { provider: string; id: string; compat?: Record<string, unknown> } | undefined = {
    provider: "anthropic",
    id: "claude-sonnet-4",
  };
  const ctx = {
    sessionManager: sm,
    hasUI: false,
    get model() {
      return model;
    },
    getContextUsage: () => usage,
  } as unknown as ExtensionContext;
  return {
    sm,
    pi,
    session,
    ctx,
    setUsage: (u: typeof usage) => {
      usage = u;
    },
    setModel: (m: typeof model) => {
      model = m;
    },
    failNextAppend: () => {
      failNextAppend = true;
    },
  };
}

describe("compression, reload, boundaries, and projection", () => {
  it("folds a range durably, reloads cleanly, and hides folded content from projection", async () => {
    const { sm, pi, session, ctx } = makeHarness();
    sm.appendMessage(userMsg("alpha secret", 1));
    sm.appendMessage(
      msg({ role: "assistant", content: [{ type: "text", text: "beta answer" }], timestamp: 2 }),
    );
    sm.appendMessage(userMsg("gamma follow-up", 3));
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 4,
        content: [{ type: "toolCall", id: "c1", name: "compress", arguments: {} }],
      }),
    );

    const res = await compress(session, ctx, "c1", {
      startId: "m1",
      endId: "m2",
      title: "Initial exchange",
      summary: "Summarized alpha and beta cleanly.",
      priority: 2,
    });
    expect(res.details.ok).toBe(true);
    if (!("alias" in res.details)) throw new Error("expected success details");
    expect(res.details.alias).toBe("b1");

    const reloaded = new DcpSession(pi, SEQ_CONFIG);
    const state = reloaded.history(ctx);
    expect(state.timelineSlots.map((s) => s.alias)).toEqual(["b1", "m3", "m4"]);

    const projected = project(sm.buildSessionContext().messages, state, resolvePolicy(SEQ_CONFIG));
    const joined = projected.messages.map(textOf).join("\n");
    expect(joined).toContain("[DCP Block #b1");
    expect(joined).toContain("Summarized alpha and beta cleanly.");
    expect(joined).toContain("gamma follow-up");
    expect(joined).not.toContain("alpha secret");
    expect(joined).not.toContain("beta answer");
  });

  it("auto-expands end boundary over trailing toolResults and rejects invalid/aborted calls without mutation", async () => {
    const { sm, session, ctx } = makeHarness();
    sm.appendMessage(userMsg("start", 1));
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 2,
        content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }],
      }),
    );
    sm.appendMessage(
      toolResultMsg({ toolCallId: "t1", toolName: "read", text: "file body", timestamp: 3 }),
    );
    sm.appendMessage(userMsg("next", 4));
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 5,
        content: [{ type: "toolCall", id: "live", name: "compress", arguments: {} }],
      }),
    );

    const beforeAbort = sm.getLeafId();
    const ac = new AbortController();
    ac.abort();
    const aborted = await compress(
      session,
      ctx,
      "live",
      { startId: "m1", endId: "m2", title: "Aborted", summary: "Should not write" },
      ac.signal,
    );
    expect(aborted.details.ok).toBe(false);
    expect(sm.getLeafId()).toBe(beforeAbort);

    // Invalid reversed range
    const reversed = await compress(session, ctx, "live", {
      startId: "m4",
      endId: "m1",
      title: "Bad",
      summary: "Reversed",
    });
    expect(reversed.details.ok).toBe(false);
    expect(sm.getLeafId()).toBe(beforeAbort);

    // Valid auto-expand: m1..m2 expands to m3 because m2 calls t1 whose result is m3
    const ok = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Read a.ts",
      summary: "Loaded a.ts successfully.",
    });
    expect(ok.details.ok).toBe(true);
    if (!("autoExpandedEnd" in ok.details)) throw new Error("expected success details");
    expect(ok.details.autoExpandedEnd).toEqual({
      requestedEndAlias: "m2",
      actualEndAlias: "m3",
      includedAliases: ["m3"],
    });
    expect(session.history(ctx).timelineSlots.map((s) => s.alias)).toEqual(["b1", "m4", "m5"]);

    // Single-block re-compression must fail
    const leafAfterFold = sm.getLeafId();
    const singleBlock = await compress(session, ctx, "live", {
      startId: "b1",
      endId: "b1",
      title: "Again",
      summary: "Cannot re-fold single block",
    });
    expect(singleBlock.details.ok).toBe(false);
    expect(sm.getLeafId()).toBe(leafAfterFold);
  });

  it("degrades safely on sparse or cyclic persisted block records without crashing", () => {
    const sm = SessionManager.inMemory();
    const id1 = sm.appendMessage(userMsg("first", 1));
    const id2 = sm.appendMessage(userMsg("second", 2));
    const id3 = sm.appendMessage(userMsg("third", 3));
    // Sparse block covering id1 and id3 (skipping id2)
    const sparse: DcpBlockRecord = {
      version: DCP_SCHEMA_VERSION,
      blockId: "blk_sparse",
      title: "Sparse",
      summary: "Sparse summary",
      priority: 3,
      depth: 0,
      children: [
        { kind: "message", id: id1 },
        { kind: "message", id: id3 },
      ],
      coveredMessageCount: 2,
      estimatedSavedChars: 10,
      createdAt: 10,
    };
    sm.appendCustomEntry(DCP_CUSTOM_TYPE, sparse);
    // Cyclic block referencing itself
    const cyclic: DcpBlockRecord = {
      version: DCP_SCHEMA_VERSION,
      blockId: "blk_cycle",
      title: "Cycle",
      summary: "Cycle summary",
      priority: 3,
      depth: 1,
      children: [{ kind: "block", id: "blk_cycle" }],
      coveredMessageCount: 1,
      estimatedSavedChars: 0,
      createdAt: 11,
    };
    sm.appendCustomEntry(DCP_CUSTOM_TYPE, cyclic);

    const state = buildRuntimeStateFromBranch(sm.getBranch());
    // Sparse block breaks contiguity -> kernel is undefined, project fails closed safely,
    // and recall never reveals the intervening message (id2).
    expect(state.contiguous).toBe(false);
    const sparseBlock = state.blocksById.get("blk_sparse")!;
    expect(messagesOf(state, sparseBlock).map((m) => m.entryId)).toEqual([id1, id3]);
    const projected = project(
      sm.buildSessionContext().messages,
      state,
      resolvePolicy(DEFAULT_PI_DCP_CONFIG),
    );
    const text = projected.messages.map(textOf).join("\n");
    expect(text).toContain("first");
    expect(text).toContain("second");
    expect(text).toContain("third");
  });
});

describe("inline references", () => {
  it("expands ![[mN]], ![[mN.text]], ![[match(...)]], ![[self]] and keeps fenced code literal", async () => {
    const cfg: PiDcpConfig = {
      ...SEQ_CONFIG,
      inlineReferences: { enabled: true },
    };
    const { sm, session, ctx } = makeHarness(cfg);
    sm.appendMessage(userMsg("Error code: E_404_NOT_FOUND\nDetails here", 1));
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 2,
        content: [
          { type: "text", text: "Plain assistant prose" },
          { type: "toolCall", id: "r1", name: "read", arguments: { path: "foo.ts" } },
        ],
      }),
    );
    sm.appendMessage(
      toolResultMsg({ toolCallId: "r1", toolName: "read", text: "ok", timestamp: 3 }),
    );
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 4,
        content: [
          {
            type: "text",
            text: "Draft summary with ![[match(m1, /E_\\d+_\\w+/)]] and ![[m2.text]]\n```md\n![[m1]]\n```",
          },
          { type: "toolCall", id: "live", name: "compress", arguments: {} },
        ],
      }),
    );

    // Populate request-local visible blocks snapshot via context()
    session.context(ctx, sm.buildSessionContext().messages);

    const res = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m3",
      title: "Inline test",
      summary: "![[self]]",
    });
    expect(res.details.ok).toBe(true);
    if (!("blockId" in res.details)) throw new Error("expected success details");
    const block = session.history(ctx).blocksById.get(res.details.blockId);
    expect(block?.summary).toContain("E_404_NOT_FOUND");
    expect(block?.summary).toContain("Plain assistant prose");
    expect(block?.summary).not.toContain("[toolCall: read");
    expect(block?.summary).toContain("```md\n![[m1]]\n```");
  });

  it("rejects ![[self]] when inline references are disabled or when preceding prose is missing", async () => {
    const disabled = makeHarness({
      ...DEFAULT_PI_DCP_CONFIG,
      inlineReferences: { enabled: false },
    });
    disabled.sm.appendMessage(userMsg("hello", 1));
    disabled.sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 2,
        content: [
          { type: "text", text: "My summary" },
          { type: "toolCall", id: "live", name: "compress", arguments: {} },
        ],
      }),
    );
    const r1 = await compress(disabled.session, disabled.ctx, "live", {
      startId: "m1",
      endId: "m1",
      title: "Disabled self",
      summary: "![[self]]",
    });
    expect(r1.details.ok).toBe(false);

    const enabled = makeHarness({ ...SEQ_CONFIG, inlineReferences: { enabled: true } });
    enabled.sm.appendMessage(userMsg("hello", 1));
    enabled.sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 2,
        content: [{ type: "toolCall", id: "live", name: "compress", arguments: {} }],
      }),
    );
    enabled.session.context(enabled.ctx, enabled.sm.buildSessionContext().messages);
    const r2 = await compress(enabled.session, enabled.ctx, "live", {
      startId: "m1",
      endId: "m1",
      title: "No prose",
      summary: "![[self]]",
    });
    expect(r2.details.ok).toBe(false);
  });
});

describe("configuration loading and policy resolution", () => {
  it("merges global and project layers, respects projectTrusted, emits warnings, and resolves roles/thresholds", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-cfg-"));
    try {
      const globalPath = path.join(tmp, "global.json");
      const projectPath = path.join(tmp, "project.json");
      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          disabledModels: ["openai/gpt-mini"],
          modelRoles: {
            "anthropic/claude-sonnet-4": "coding",
            "regex:^google/gemini": "large",
            "regex:[invalid": "coding",
            "openai/o3": "missing-role",
          },
          roles: {
            coding: {
              contextLimits: {
                minContextLimit: "40%",
                maxContextLimit: "75%",
                iterationNudgeThreshold: 8,
              },
              prompts: { pressure: { softAction: "Role soft action" } },
            },
            large: { contextLimits: { minContextLimit: 180_000, maxContextLimit: 120_000 } },
          },
          contextLimits: { minCompressibleChars: 8000 },
        }),
      );
      fs.writeFileSync(
        projectPath,
        JSON.stringify({
          inlineReferences: { enabled: true },
          contextLimits: {
            minContextPercent: 85,
            maxContextPercent: 70,
            nudgeStepPercent: 0,
            nudgeStepTokens: null,
          },
        }),
      );

      // Untrusted project ignores projectPath
      const untrusted = loadPiDcpConfigWithWarnings({
        globalConfigPath: globalPath,
        projectConfigPath: projectPath,
        projectTrusted: false,
      });
      expect(untrusted.config.inlineReferences.enabled).toBe(false);
      expect(untrusted.config.contextLimits.minCompressibleTokens).toBe(2000);
      expect(untrusted.warnings.length).toBeGreaterThanOrEqual(2);

      // Trusted project merges and validates cross-field invariants
      const trusted = loadPiDcpConfigWithWarnings({
        globalConfigPath: globalPath,
        projectConfigPath: projectPath,
        projectTrusted: true,
      });
      expect(trusted.config.inlineReferences.enabled).toBe(true);
      expect(trusted.config.contextLimits.minContextPercent).toBe(50);
      expect(trusted.config.contextLimits.maxContextPercent).toBe(80);
      expect(trusted.config.contextLimits.nudgeStepPercent).toBe(10);
      expect(trusted.warnings.some((w) => w.includes("maxContextPercent"))).toBe(true);
      expect(trusted.warnings.some((w) => w.includes("both disabled"))).toBe(true);

      expect(isDcpEnabledForModel(trusted.config, "openai/gpt-mini")).toBe(false);
      expect(isDcpEnabledForModel(trusted.config, "anthropic/claude-sonnet-4")).toBe(true);

      const coding = resolvePolicy(trusted.config, "anthropic/claude-sonnet-4", 200_000);
      expect(coding.pressure.min).toBe(80_000);
      expect(coding.pressure.max).toBe(150_000);
      expect(coding.pressure.iterationNudgeThreshold).toBe(8);
      expect(coding.prompts.pressure.softAction).toBe("Role soft action");

      // min >= max scales min strictly below max
      const large = resolvePolicy(trusted.config, "google/gemini-2.5-pro", 200_000);
      expect(large.pressure.max).toBe(120_000);
      expect(large.pressure.min).toBeLessThan(120_000);
      expect(large.pressure.min).toBeGreaterThan(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("pressure nudges, watermarks, and delivery", () => {
  it("gates on yield, triggers soft/critical nudges, retries after append failure, and respects tail-append", () => {
    const cfg: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      contextLimits: {
        ...DEFAULT_PI_DCP_CONFIG.contextLimits,
        minContextLimit: 10_000,
        maxContextLimit: 20_000,
        minCompressibleTokens: 50,
        nudgeStepTokens: 5_000,
        nudgeStepPercent: null,
      },
    };
    const { sm, session, ctx, setUsage, setModel, failNextAppend } = makeHarness(cfg);
    sm.appendMessage(userMsg("x".repeat(400), 1));
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 2,
        content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
      }),
    );
    sm.appendMessage(
      toolResultMsg({ toolCallId: "t1", toolName: "read", text: "y".repeat(400), timestamp: 3 }),
    );

    // Append failure must not advance watermark or deliver reminder
    setUsage({ tokens: 12_000, contextWindow: 100_000, percent: 12 });
    failNextAppend();
    const failed = session.context(ctx, sm.buildSessionContext().messages)!;
    expect(failed.messages.map(textOf).join("\n")).not.toContain("<dcp-system-reminder>");

    // Next attempt succeeds and delivers via user-event (or tail-append when compat flag set)
    setModel({
      provider: "openai",
      id: "gpt-5",
      compat: { requiresAssistantAfterToolResult: true },
    });
    const delivered = session.context(ctx, sm.buildSessionContext().messages)!;
    expect(delivered.messages.at(-1)?.role).toBe("toolResult");
    expect(textOf(delivered.messages.at(-1))).toContain("<dcp-system-reminder>");

    // Same anchor must not append a duplicate nudge entry (replays persisted nudge once)
    const repeat = session.context(ctx, sm.buildSessionContext().messages)!;
    const nudgeEntries = sm
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === DCP_NUDGE_CUSTOM_TYPE);
    expect(nudgeEntries).toHaveLength(1);
    expect(textOf(repeat.messages.at(-1)).match(/<dcp-system-reminder>/g)).toHaveLength(1);

    // Low-yield gating on tiny history
    const tiny = SessionManager.inMemory();
    tiny.appendMessage(userMsg("hi", 1));
    const tinyState = buildRuntimeStateFromBranch(tiny.getBranch());
    const plan = planContextProjection(
      tiny.buildSessionContext().messages,
      tinyState,
      resolvePolicy(cfg, undefined, 100_000),
      {
        contextUsage: { tokens: 25_000, contextWindow: 100_000, percent: 25 },
        watermark: { baseline: null, lastIterationSteps: null },
        createdAt: 100,
      },
    );
    expect(plan.pendingNudge).toBeUndefined();
    expect(plan.pressure?.gatedByLowYield).toBe(true);
  });
});

describe("passive pruning", () => {
  it("applies dedup, supersedeWrites, and purgeErrors while respecting protectedRecentTurns and protectedTools", () => {
    const longArg = "a".repeat(600);
    const makeItem = (message: ReturnType<typeof msg>, laterTurns: number): ActiveMessage => ({
      node: { laterTurns } as ActiveMessage["node"],
      message,
    });

    const items: ActiveMessage[] = [
      makeItem(
        msg({
          role: "assistant",
          content: [
            { type: "toolCall", id: "r1", name: "read", arguments: { path: "f.ts" } },
            {
              type: "toolCall",
              id: "w1",
              name: "write",
              arguments: { path: "out.ts", content: "old body" },
            },
            { type: "toolCall", id: "e1", name: "bash", arguments: { command: longArg } },
            { type: "toolCall", id: "p1", name: "protected_tool", arguments: { k: 1 } },
          ],
        }),
        6,
      ),
      makeItem(toolResultMsg({ toolCallId: "r1", toolName: "read", text: "old read" }), 6),
      makeItem(
        toolResultMsg({ toolCallId: "e1", toolName: "bash", text: "boom", isError: true }),
        6,
      ),
      makeItem(toolResultMsg({ toolCallId: "p1", toolName: "protected_tool", text: "keep me" }), 6),
      makeItem(
        msg({
          role: "assistant",
          content: [
            { type: "toolCall", id: "r2", name: "read", arguments: { path: "f.ts" } },
            {
              type: "toolCall",
              id: "w2",
              name: "write",
              arguments: { path: "out.ts", content: "new body" },
            },
            { type: "toolCall", id: "p2", name: "protected_tool", arguments: { k: 1 } },
          ],
        }),
        1,
      ),
      makeItem(toolResultMsg({ toolCallId: "r2", toolName: "read", text: "new read" }), 1),
      makeItem(toolResultMsg({ toolCallId: "p2", toolName: "protected_tool", text: "latest" }), 1),
    ];

    prune(items, {
      enabled: true,
      deduplicateTools: true,
      supersedeWrites: true,
      purgeErrors: true,
      purgeErrorAfterTurns: 4,
      protectedRecentTurns: 2,
      protectedTools: ["compress", "protected_tool"],
    });

    // Rule 1: r1 deduped, r2 preserved, p1 protected
    expect(textOf(items[1].message)).toContain("DCP deduped");
    expect(textOf(items[5].message)).toBe("new read");
    expect(textOf(items[3].message)).toBe("keep me");

    // Rule 2: w1 superseded, w2 preserved
    const firstCalls = items[0].message.content as Array<{
      id: string;
      arguments: Record<string, unknown>;
    }>;
    expect(firstCalls[1].arguments.content).toContain("DCP superseded");
    const secondCalls = items[4].message.content as Array<{
      id: string;
      arguments: Record<string, unknown>;
    }>;
    expect(secondCalls[1].arguments.content).toBe("new body");

    // Rule 3: e1 large arg purged, error text kept
    expect(String(firstCalls[2].arguments.command)).toContain("DCP purged");
    expect(textOf(items[2].message)).toBe("boom");
  });
});

describe("recall enrichment and overflow cleanup", () => {
  it("annotates active hits, deduplicates folded leaf expansion, spills overflow, and cleans expired files", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-recall-"));
    try {
      const { sm, session, ctx } = makeHarness();
      const id1 = sm.appendMessage(userMsg("needle one " + "x".repeat(400), 1000));
      const id2 = sm.appendMessage(userMsg("needle two " + "y".repeat(400), 2000));
      const id3 = sm.appendMessage(userMsg("active needle three", 3000));
      sm.appendMessage(
        msg({
          role: "assistant",
          timestamp: 4000,
          content: [{ type: "toolCall", id: "live", name: "compress", arguments: {} }],
        }),
      );
      await compress(session, ctx, "live", {
        startId: "m1",
        endId: "m2",
        title: "Needles",
        summary: "Contains needle one and two.",
      });
      const state = session.history(ctx);

      // Inline hit + deduplicated leaf expansion (id1 & id2 are both in b1)
      const inline = enrichSessionSearchResult(
        {
          schema: "pi-session-search/v1",
          query: "needle",
          isRegex: false,
          scope: "current_session",
          totalMatches: 3,
          hits: [
            {
              entryId: id1,
              sessionId: "s1",
              role: "user",
              timestamp: 1000,
              snippet: "needle one",
              branchStatus: "active_branch",
              isCurrentSession: true,
              fullTextLength: 420,
            },
            {
              entryId: id2,
              sessionId: "s1",
              role: "user",
              timestamp: 2000,
              snippet: "needle two",
              branchStatus: "active_branch",
              isCurrentSession: true,
              fullTextLength: 420,
            },
            {
              entryId: id3,
              sessionId: "s1",
              role: "user",
              timestamp: 3000,
              snippet: "active needle three",
              branchStatus: "active_branch",
              isCurrentSession: true,
              fullTextLength: 420,
            },
          ],
        },
        state,
        { maxInlineChars: 20_000, overflowSnippetRadius: 100, tempFileRetentionDays: 7 },
        { tempDir: tmp },
      );
      expect(inline.expandedBlockIds).toHaveLength(1);
      expect(inline.overflowFiles).toHaveLength(0);
      expect(inline.enrichedText).toContain("@m3@");
      expect(inline.enrichedText).toContain("<<< HIT >>>");
      expect(inline.enrichedText).toContain("Contains needle one and two.");

      // Overflow spill when budget is tight
      const spilled = enrichSessionSearchResult(
        {
          schema: "pi-session-search/v1",
          query: "needle",
          isRegex: false,
          scope: "current_session",
          totalMatches: 1,
          hits: [
            {
              entryId: id1,
              sessionId: "s1",
              role: "user",
              timestamp: 1000,
              snippet: "needle one",
              branchStatus: "active_branch",
              isCurrentSession: true,
              fullTextLength: 420,
            },
          ],
        },
        state,
        { maxInlineChars: 50, overflowSnippetRadius: 40, tempFileRetentionDays: 7 },
        { tempDir: tmp },
      );
      expect(spilled.overflowFiles).toHaveLength(1);
      expect(fs.existsSync(spilled.overflowFiles[0])).toBe(true);
      expect(spilled.enrichedText).toContain("DCP Recall Overflow");

      // Cleanup deletes expired files and retains fresh ones
      const oldFile = path.join(tmp, "recall-old.md");
      fs.writeFileSync(oldFile, "old");
      const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      fs.utimesSync(oldFile, oldTime, oldTime);
      const deleted = await cleanupExpiredRecallFiles(7, tmp);
      expect(deleted).toBe(1);
      expect(fs.existsSync(oldFile)).toBe(false);
      expect(fs.existsSync(spilled.overflowFiles[0])).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("browser and echo stripping", () => {
  it("builds browser snapshot and handles navigation, detail view, sanitization, and close", async () => {
    const { sm, session, ctx } = makeHarness();
    sm.appendMessage(userMsg("one", 1));
    sm.appendMessage(userMsg("two", 2));
    sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 3,
        content: [{ type: "toolCall", id: "live", name: "compress", arguments: {} }],
      }),
    );
    await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m1",
      title: "Topic \x1b[31mRed\x1b[0m",
      summary: "Body **bold**",
    });

    const snap = buildBrowserSnapshot(session.history(ctx), true, {});
    expect(snap.topics).toHaveLength(1);
    expect(snap.topics[0].alias).toBe("b1");
    expect(snap.topics[0].status).toBe("active");

    let closed = false;
    let refreshes = 0;
    const browser = new DcpBrowser(snap, {
      rows: () => 24,
      refresh: () => refreshes++,
      close: () => {
        closed = true;
      },
      theme: { fg: (_c, t) => t, bold: (t) => t },
      markdown: (text) => text.split("\n"),
    });

    const indexLines = browser.render(80);
    expect(indexLines.join("\n")).toContain("b1");
    expect(indexLines.join("\n")).not.toContain("\x1b[31m");

    browser.handleInput("\r"); // Enter opens detail
    expect(browser.render(80).join("\n")).toContain("Body **bold**");
    browser.handleInput("\x1b"); // Esc returns to index
    expect(closed).toBe(false);
    browser.handleInput("\x1b"); // Esc closes
    expect(closed).toBe(true);
    expect(refreshes).toBeGreaterThan(0);
  });

  it("strips echoed markers and reminders while preserving inline mentions and object identity", () => {
    const clean = msg({
      role: "assistant",
      content: [{ type: "text", text: "Contact user@m1@example.com or refer to @m1@ inline." }],
    });
    expect(stripAssistantMessageEcho(clean)).toBe(clean);

    const dirty =
      "@m1@\nHello\n<dcp-system-reminder>nudge</dcp-system-reminder>\nWorld\n<dcp-system-reminder";
    const stripped = stripDcpEchoFromString(dirty);
    expect(stripped).toContain("Hello");
    expect(stripped).toContain("World");
    expect(stripped).not.toContain("@m1@");
    expect(stripped).not.toContain("dcp-system-reminder");
    expect(stripDcpEchoFromString(stripped)).toBe(stripped);
  });
});
