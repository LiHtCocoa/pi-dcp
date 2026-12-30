import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { compress } from "../src/compression.ts";
import * as configModule from "../src/config.ts";
import {
  DCP_INLINE_REFERENCE_PROMPT,
  DCP_SYSTEM_PROMPT,
  DEFAULT_PI_DCP_CONFIG,
  formatDcpSystemPrompt,
  loadPiDcpConfigWithWarnings,
  resolvePolicy,
  type LocatorMode,
  type PiDcpConfig,
} from "../src/config.ts";
import piDcpExtension from "../src/index.ts";
import { hasZeroInjectionLeak } from "../src/locators/types.ts";
import { stripDcpEchoFromString } from "../src/messages.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  type IncomingSessionSearchDetails,
} from "../src/protocol.ts";
import { enrichSessionSearchResult } from "../src/recall-enricher.ts";
import { DcpSession, IDLE_WATERMARK } from "../src/session.ts";
import { planContextProjection, projectContextMessages } from "./context.ts";
import { assistantMsg, msg, textOf, toolResultMsg, userMsg } from "./helpers.ts";

function makeLiveHarness(mode: LocatorMode, extra: Partial<PiDcpConfig> = {}) {
  const sm = SessionManager.inMemory();
  const config: PiDcpConfig = {
    ...DEFAULT_PI_DCP_CONFIG,
    ...extra,
    locator: {
      ...DEFAULT_PI_DCP_CONFIG.locator,
      ...(extra.locator ?? {}),
      mode,
    },
  };
  const pi = {
    appendEntry: (customType: string, data: unknown) => sm.appendCustomEntry(customType, data),
    getActiveTools: () => ["compress", "codemode"],
  } as unknown as ExtensionAPI;
  const session = new DcpSession(pi, config);
  const ctx = {
    cwd: os.tmpdir(),
    sessionManager: sm,
    model: { provider: "openai", id: "gpt-5" },
    hasUI: false,
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;

  const append = (m: AgentMessage) =>
    sm.appendMessage(m as Parameters<SessionManager["appendMessage"]>[0]);
  const appendCompressCall = (callId: string, preceding?: string) =>
    append(
      msg({
        role: "assistant",
        content: [
          ...(preceding !== undefined ? [{ type: "text" as const, text: preceding }] : []),
          { type: "toolCall", id: callId, name: "compress", arguments: {} },
        ],
      }),
    );
  const projectNow = () => {
    const input = sm.buildSessionContext().messages;
    return session.context(ctx, input)?.messages ?? input;
  };
  const blockCount = () =>
    sm.getBranch().filter((e) => e.type === "custom" && e.customType === "pi-dcp:block").length;

  return { sm, session, ctx, config, append, appendCompressCall, projectNow, blockCount };
}

function captureExtensionRegistration(config: PiDcpConfig) {
  const listeners = new Map<
    string,
    Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>
  >();
  let registeredTool: ToolDefinition | undefined;
  const api = {
    registerCommand: () => {},
    registerTool: (def: ToolDefinition) => {
      registeredTool = def;
    },
    appendEntry: () => {},
    getActiveTools: () => ["compress", "read"],
    on: (
      event: string,
      handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown,
    ) => {
      const list = listeners.get(event) ?? [];
      list.push(handler);
      listeners.set(event, list);
      return () => {};
    },
  } as unknown as ExtensionAPI;

  const spy = vi.spyOn(configModule, "loadPiDcpConfig").mockReturnValue(config);
  try {
    piDcpExtension(api);
  } finally {
    spy.mockRestore();
  }
  return { listeners, tool: registeredTool! };
}

describe("config: PI_CODING_AGENT_DIR and locator mode parsing", () => {
  it("resolves default global config from PI_CODING_AGENT_DIR when set", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-agent-dir-"));
    const prev = process.env.PI_CODING_AGENT_DIR;
    try {
      fs.writeFileSync(
        path.join(tmpDir, "pi-dcp.json"),
        JSON.stringify({
          locator: { mode: "line-prefix" },
          inlineReferences: { enabled: true, mode: "structured" },
        }),
      );
      process.env.PI_CODING_AGENT_DIR = tmpDir;
      const loaded = loadPiDcpConfigWithWarnings({ projectTrusted: false });
      expect(loaded.warnings).toEqual([]);
      expect(loaded.config.locator).toEqual({ mode: "line-prefix" });
      expect(loaded.config.inlineReferences.enabled).toBe(true);
      const policy = resolvePolicy(loaded.config, "openai/gpt-5", 200_000);
      expect(policy.locatorMode).toBe("line-prefix");
      expect(policy.inlineMode).toBe("structured");
      expect(policy.behavior.addressing.family).toBe("zero-injection");
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates locator.mode and defaults to line-prefix with a warning on invalid values", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-locator-cfg-"));
    try {
      const badFile = path.join(tmpDir, "bad.json");
      fs.writeFileSync(badFile, JSON.stringify({ locator: { mode: "unknown" } }));
      const bad = loadPiDcpConfigWithWarnings({ globalConfigPath: badFile, projectTrusted: false });
      expect(bad.config.locator.mode).toBe("line-prefix");
      expect(bad.warnings.some((w) => w.includes("locator.mode"))).toBe(true);

      const goodFile = path.join(tmpDir, "good.json");
      fs.writeFileSync(goodFile, JSON.stringify({ locator: { mode: "SEQ" } }));
      const good = loadPiDcpConfigWithWarnings({
        globalConfigPath: goodFile,
        projectTrusted: false,
      });
      expect(good.warnings).toEqual([]);
      expect(good.config.locator).toEqual({ mode: "seq" });
      expect(resolvePolicy(good.config).locatorMode).toBe("seq");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("seq mode backward compatibility", () => {
  it("defaults to line-prefix and keeps explicit seq prompts, tool schema, markers, and compression identical to v2.0", async () => {
    expect(DEFAULT_PI_DCP_CONFIG.locator).toEqual({ mode: "line-prefix" });
    expect(formatDcpSystemPrompt("seq", false)).toBe(DCP_SYSTEM_PROMPT);
    expect(DCP_SYSTEM_PROMPT).toContain('await tools.compress({ startId: "m3"');
    expect(DCP_SYSTEM_PROMPT).toContain('api("compress")` prints the schema.');
    expect(formatDcpSystemPrompt("seq", true)).toBe(
      `${DCP_SYSTEM_PROMPT}\n\n${DCP_INLINE_REFERENCE_PROMPT}`,
    );

    const { tool } = captureExtensionRegistration({
      ...DEFAULT_PI_DCP_CONFIG,
      locator: { mode: "seq" },
    });
    expect(tool.description).toContain("(mN)");
    expect(tool.promptSnippet).toContain("mN / bK");

    const h = makeLiveHarness("seq");
    h.append(userMsg("Inspect parser"));
    h.append(assistantMsg("Checked parser.ts"));
    h.appendCompressCall("c1");
    const projected = h.projectNow();
    expect(textOf(projected[0])).toBe("Inspect parser\n@m1@");
    expect(textOf(projected[1])).toBe("Checked parser.ts\n@m2@");

    const res = await compress(h.session, h.ctx, "c1", {
      startId: "m1",
      endId: "m2",
      title: "Parser check",
      summary: "Inspected parser.ts.",
    });
    expect(res.details.ok).toBe(true);
    expect(res.content[0].text).toContain("new block #b1");
  });
});

describe("line-prefix zero-injection locator mode", () => {
  it("injects ZERO markers anywhere (prompts, schema, projection, blocks, nudges, errors)", async () => {
    const cfg: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      locator: { mode: "line-prefix" },
      inlineReferences: { enabled: true, mode: "structured", allowSelf: false },
    };

    const offPrompt = formatDcpSystemPrompt("line-prefix", false);
    const structuredPrompt = formatDcpSystemPrompt("line-prefix", true, {
      inlineMode: "structured",
      allowSelf: false,
    });
    expect(hasZeroInjectionLeak(offPrompt)).toBe(false);
    expect(hasZeroInjectionLeak(structuredPrompt)).toBe(false);

    const { listeners, tool } = captureExtensionRegistration(cfg);
    expect(hasZeroInjectionLeak(tool.description)).toBe(false);
    expect(hasZeroInjectionLeak(tool.promptSnippet ?? "")).toBe(false);
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    expect(props.start).toBeDefined();
    expect(props.end).toBeDefined();
    expect(props.excerpts).toBeDefined();
    expect(props.startId).toBeUndefined();
    expect(props.endId).toBeUndefined();

    const sections: Record<string, string> = {};
    const onBeforeStart = listeners.get("before_agent_start")?.[0];
    await onBeforeStart?.({ systemPromptOptions: { sections } }, {} as ExtensionContext);
    expect(sections.dcp).toBe(structuredPrompt);

    expect(stripDcpEchoFromString("Keep @m1@ literal in zero-injection", "line-prefix")).toBe(
      "Keep @m1@ literal in zero-injection",
    );

    const h = makeLiveHarness("line-prefix", {
      inlineReferences: { enabled: true, mode: "structured", allowSelf: false },
    });
    h.append(userMsg("Investigate auth token timeout in staging"));
    h.append(assistantMsg("Traced timeout to Redis lock contention in auth.ts:42"));
    h.append(userMsg("Apply lock TTL fix and verify unit tests"));
    h.appendCompressCall("c1");
    const projected = h.projectNow();
    for (const m of projected) {
      expect(hasZeroInjectionLeak(textOf(m))).toBe(false);
    }

    const res = await compress(h.session, h.ctx, "c1", {
      start: "user: Investigate auth token timeout",
      end: "Traced timeout to Redis lock contention",
      title: "Auth timeout root cause",
      summary: "Confirmed Redis lock contention in auth.ts:42.",
      excerpts: [{ ref: "Traced timeout to Redis", lineContains: "auth.ts:42" }],
    });
    expect(res.details.ok).toBe(true);
    expect(hasZeroInjectionLeak(res.content[0].text)).toBe(false);

    const projectedAfter = h.projectNow();
    expect(textOf(projectedAfter[0])).toContain(
      "[DCP Block | depth:0 | priority:3 | covers 2 msgs | Auth timeout root cause]",
    );
    expect(textOf(projectedAfter[0])).toContain("auth.ts:42");
    for (const m of projectedAfter) {
      expect(textOf(m)).not.toMatch(/@m\d+@|@[a-z0-9]{4}@|#b\d+\b|\bm\d+\b|\bb\d+\b/i);
    }

    // Nudge snapshot stays marker-free and uses Visible Timeline once a safe post-fold reply exists
    h.append(toolResultMsg({ toolCallId: "c1", toolName: "compress", text: res.content[0].text }));
    h.append(
      msg({
        role: "assistant",
        content: [{ type: "text", text: "Continuing with lock TTL fix." }],
        stopReason: "stop",
        usage: { input: 100, output: 10, totalTokens: 110 },
      }),
    );
    h.append(userMsg("Please also verify Redis reconnect backoff"));
    const plan = planContextProjection(
      h.sm.buildSessionContext().messages,
      h.session.history(h.ctx),
      {
        ...DEFAULT_PI_DCP_CONFIG,
        locator: { mode: "line-prefix" },
        contextLimits: {
          ...DEFAULT_PI_DCP_CONFIG.contextLimits,
          minContextLimit: 10,
          maxContextLimit: 5000,
          minCompressibleTokens: 1,
        },
      },
      {
        contextUsage: { tokens: 1000, contextWindow: 5000, percent: 20 },
        modelKey: "openai/gpt-5",
        watermark: IDLE_WATERMARK,
        createdAt: 1000,
      },
    );
    expect(plan.pendingNudge?.text).toContain("--- Current Timeline ---");
    expect(hasZeroInjectionLeak(plan.pendingNudge?.text ?? "")).toBe(false);

    // Invalid endpoint error stays marker-free and lists Visible Timeline
    h.appendCompressCall("c2");
    h.projectNow();
    const bad = await compress(h.session, h.ctx, "c2", {
      start: "nonexistent anchor string",
      end: "Apply lock TTL fix",
      title: "Bad range",
      summary: "Should reject.",
    });
    expect(bad.details.ok).toBe(false);
    expect(bad.content[0].text).toContain("--- Visible Timeline ---");
    expect(hasZeroInjectionLeak(bad.content[0].text)).toBe(false);
  });

  it("supports passive pruning placeholders alongside structured excerpts and enforces ![[self]] gating", async () => {
    const h = makeLiveHarness("line-prefix", {
      inlineReferences: { enabled: true, mode: "structured", allowSelf: false },
      passivePruning: {
        ...DEFAULT_PI_DCP_CONFIG.passivePruning,
        enabled: true,
        deduplicateTools: true,
        protectedRecentTurns: 0,
      },
    });
    h.append(userMsg("Inspect service logs"));
    h.append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "app.log" } }],
      }),
    );
    h.append(toolResultMsg({ toolCallId: "t1", toolName: "read", text: "OLD_LOG_MARKER_999" }));
    h.append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "t2", name: "read", arguments: { path: "app.log" } }],
      }),
    );
    h.append(toolResultMsg({ toolCallId: "t2", toolName: "read", text: "FRESH_LOG_MARKER_777" }));
    h.appendCompressCall("c_prune");

    const projected = projectContextMessages(
      h.sm.buildSessionContext().messages,
      h.session.history(h.ctx),
      h.config,
    );
    expect(projected.some((m) => textOf(m).includes("[DCP deduped:"))).toBe(true);
    h.projectNow();

    // Rejects ![[self]] when inlineReferences.mode is structured (allowSelf=false)
    const selfRejected = await compress(h.session, h.ctx, "c_prune", {
      start: "Inspect service logs",
      end: "FRESH_LOG_MARKER_777",
      title: "Should reject self",
      summary: "Carry forward ![[self]]",
    });
    expect(selfRejected.details.ok).toBe(false);
    expect(selfRejected.content[0].text).toContain("![[self]]");

    // Accepts valid range with obligations verified against summary
    const ok = await compress(h.session, h.ctx, "c_prune", {
      start: "Inspect service logs",
      end: "FRESH_LOG_MARKER_777",
      title: "Log inspection",
      summary: "Latest log shows FRESH_LOG_MARKER_777.",
      obligations: { latestMarker: "FRESH_LOG_MARKER_777" },
    });
    expect(ok.details.ok).toBe(true);
    expect(h.blockCount()).toBe(1);
  });
});

describe("recall-enricher: locator-mode-aware formatting (seq, line-prefix)", () => {
  function makeRecallFixture(hugeLeaf = false) {
    const sm = SessionManager.inMemory();
    const leafBody = hugeLeaf
      ? `${"X".repeat(12_000)}\nError: TokenRefreshTimeout at auth.ts:88\n${"Y".repeat(12_000)}`
      : "Error: TokenRefreshTimeout at auth.ts:88";
    const e1 = sm.appendMessage(userMsg("Debug TokenRefreshTimeout") as never);
    const e2 = sm.appendMessage(
      toolResultMsg({ toolCallId: "tc1", toolName: "bash", text: leafBody }) as never,
    );
    const e3 = sm.appendMessage(userMsg("Active follow-up on TokenRefreshTimeout") as never);
    sm.appendCustomEntry(DCP_CUSTOM_TYPE, {
      version: DCP_SCHEMA_VERSION,
      blockId: "blk_leaf",
      title: "Auth refresh debugging",
      summary: "Found TokenRefreshTimeout in auth.ts:88",
      priority: 2,
      depth: 0,
      children: [
        { kind: "message", id: e1 },
        { kind: "message", id: e2 },
      ],
      coveredMessageCount: 2,
      estimatedSavedChars: 40,
      createdAt: 1000,
    });
    sm.appendCustomEntry(DCP_CUSTOM_TYPE, {
      version: DCP_SCHEMA_VERSION,
      blockId: "blk_top",
      title: "Auth milestone",
      summary: "Completed auth refresh fix",
      priority: 1,
      depth: 1,
      children: [{ kind: "block", id: "blk_leaf" }],
      coveredMessageCount: 2,
      estimatedSavedChars: 40,
      createdAt: 2000,
    });

    const details: IncomingSessionSearchDetails = {
      schema: "pi-session-search/v1",
      query: "TokenRefreshTimeout",
      isRegex: false,
      scope: "current_session",
      totalMatches: 3,
      hits: [
        {
          sessionId: sm.getSessionId(),
          entryId: e1,
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "user",
          timestamp: Date.parse("2026-12-01T14:20:00.000Z"),
          snippet: "Debug TokenRefreshTimeout",
          fullTextLength: 25,
        },
        {
          sessionId: sm.getSessionId(),
          entryId: e2,
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "toolResult",
          toolName: "bash",
          timestamp: Date.parse("2026-12-01T14:20:05.000Z"),
          snippet: "Error: TokenRefreshTimeout at auth.ts:88",
          fullTextLength: leafBody.length,
        },
        {
          sessionId: sm.getSessionId(),
          entryId: e3,
          isCurrentSession: true,
          branchStatus: "active_branch",
          role: "user",
          timestamp: Date.parse("2026-12-01T14:25:00.000Z"),
          snippet: "Active follow-up on TokenRefreshTimeout",
          fullTextLength: 39,
        },
      ],
    };
    return { sm, details, e1, e2, e3 };
  }

  it("formats active hits, folded recall, and overflow cleanly for seq and line-prefix", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-recall-modes-"));
    try {
      const recallCfg = DEFAULT_PI_DCP_CONFIG.recall;
      const inlineFixture = makeRecallFixture(false);
      const inlineSession = new DcpSession({} as ExtensionAPI, DEFAULT_PI_DCP_CONFIG);
      const inlineCtx = { sessionManager: inlineFixture.sm } as unknown as ExtensionContext;
      const inlineState = inlineSession.history(inlineCtx);

      // 1. seq mode: preserves @m3@, #b1, #b2, m1, m2
      const seqOut = enrichSessionSearchResult(inlineFixture.details, inlineState, recallCfg, {
        tempDir,
        locatorMode: "seq",
      });
      expect(seqOut.enrichedText).toContain("[active uncompressed | @m3@ |");
      expect(seqOut.enrichedText).toContain("[folded recall | #b1 |");
      expect(seqOut.enrichedText).toContain("#b2 (top-level) -> #b1 (leaf)");
      expect(seqOut.enrichedText).toContain("=== Leaf Block #b1 (Auth refresh debugging)");
      expect(seqOut.enrichedText).toContain("[m1 | user |");

      // 2. line-prefix mode: ZERO injected markers or bare aliases
      const lpOut = enrichSessionSearchResult(inlineFixture.details, inlineState, recallCfg, {
        tempDir,
        locatorMode: "line-prefix",
      });
      expect(lpOut.enrichedText).toContain("[active uncompressed | user |");
      expect(lpOut.enrichedText).toContain('[folded recall | "Auth refresh debugging" |');
      expect(lpOut.enrichedText).toContain(
        '"Auth milestone" (top-level) -> "Auth refresh debugging" (leaf)',
      );
      expect(lpOut.enrichedText).toContain("=== Leaf Block (Auth refresh debugging)");
      expect(hasZeroInjectionLeak(lpOut.enrichedText)).toBe(false);

      // 3. Overflow spill-to-disk in line-prefix mode also stays marker-free
      const bigFixture = makeRecallFixture(true);
      const bigState = inlineSession.history({
        sessionManager: bigFixture.sm,
      } as unknown as ExtensionContext);
      const lpOverflow = enrichSessionSearchResult(bigFixture.details, bigState, recallCfg, {
        tempDir,
        locatorMode: "line-prefix",
      });
      expect(lpOverflow.overflowFiles).toHaveLength(1);
      expect(lpOverflow.enrichedText).toContain('[DCP Recall Overflow] "Auth refresh debugging"');
      expect(
        hasZeroInjectionLeak(lpOverflow.enrichedText.replaceAll(lpOverflow.overflowFiles[0], "")),
      ).toBe(false);
      const spillText = fs.readFileSync(lpOverflow.overflowFiles[0], "utf8");
      expect(hasZeroInjectionLeak(spillText)).toBe(false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("wires session.config.locator into the index.ts tool_result session_search hook", async () => {
    for (const mode of ["seq", "line-prefix"] as const) {
      const cfg: PiDcpConfig = {
        ...DEFAULT_PI_DCP_CONFIG,
        locator: { mode },
      };
      const { listeners } = captureExtensionRegistration(cfg);
      const onToolResult = listeners.get("tool_result")?.[0];
      expect(onToolResult).toBeDefined();

      const fixture = makeRecallFixture(false);
      const ctx = {
        cwd: os.tmpdir(),
        sessionManager: fixture.sm,
        hasUI: false,
      } as unknown as ExtensionContext;

      const res = (await onToolResult!(
        {
          toolName: "session_search",
          isError: false,
          details: fixture.details,
        },
        ctx,
      )) as { content: [{ type: "text"; text: string }] };

      const text = res.content[0].text;
      if (mode === "seq") {
        expect(text).toContain("@m3@");
        expect(text).toContain("#b1");
      } else {
        expect(text).toContain("[active uncompressed | user |");
        expect(hasZeroInjectionLeak(text)).toBe(false);
      }
    }
  });
});
