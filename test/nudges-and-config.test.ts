import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { assistantMsg, msg, textOf, userMsg } from "./helpers.ts";
import * as configModule from "../src/config.ts";
import {
  DEFAULT_PI_DCP_CONFIG,
  isDcpEnabledForModel,
  loadPiDcpConfigWithWarnings,
  resolvePolicy,
  type PiDcpConfig,
  resolveContextTokenLimit,
} from "../src/config.ts";
import piDcpExtension from "../src/index.ts";
import { advanceWatermark, IDLE_WATERMARK, syncWatermark } from "../src/pressure.ts";
import {
  planContextProjection,
  projectContextMessages,
  evaluateContextPressure,
} from "./context.ts";
import {
  DCP_INLINE_REFERENCE_PROMPT,
  DCP_SYSTEM_PROMPT,
  DEFAULT_PRESSURE_PROMPTS,
  formatPressureNudge,
} from "../src/prompts.ts";
import { buildRuntimeStateFromBranch } from "../src/history.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
} from "../src/protocol.ts";

function makeBlockEntry(
  id: string,
  blockId: string,
  title: string,
  coveredIds: string[],
  createdAt: number,
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:05:00.000Z",
    customType: DCP_CUSTOM_TYPE,
    data: {
      version: DCP_SCHEMA_VERSION,
      blockId,
      title,
      summary: `${title} summary`,
      priority: 3,
      depth: 0,
      children: coveredIds.map((entryId) => ({ kind: "message", id: entryId })),
      coveredMessageCount: coveredIds.length,
      estimatedSavedChars: 10,
      createdAt,
    },
  };
}

function makeMsgEntry(id: string, message: AgentMessage): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:00:00.000Z",
    message,
  };
}

describe("contextLimits resolution & config trust/warnings", () => {
  it("resolves 3-tier context limits (per-model > global > percent fallback)", () => {
    expect(resolveContextTokenLimit(150_000, 200_000)).toBe(150_000);
    expect(resolveContextTokenLimit("75%", 200_000)).toBe(150_000);
    expect(resolveContextTokenLimit("0%", 200_000)).toBeUndefined();

    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      minContextLimit: 100_000,
      maxContextLimit: "80%",
      modelMaxLimits: { "anthropic/claude-opus": 120_000 },
    };

    const usage = { tokens: 110_000, contextWindow: 200_000, percent: 55 };
    expect(
      resolvePolicy(
        { ...DEFAULT_PI_DCP_CONFIG, contextLimits: limits },
        "openai/gpt-5",
        usage.contextWindow,
      ).pressure,
    ).toMatchObject({
      min: 100_000,
      max: 160_000,
    });
    expect(
      resolvePolicy(
        { ...DEFAULT_PI_DCP_CONFIG, contextLimits: limits },
        "anthropic/claude-opus",
        usage.contextWindow,
      ).pressure,
    ).toMatchObject({
      min: 100_000,
      max: 120_000,
    });
  });

  it("applies summaryBuffer so active summary tokens do not trigger cascading max nudges", () => {
    const msgs: AgentMessage[] = [userMsg("u1"), assistantMsg("a1"), userMsg("u2")];
    const entries: SessionEntry[] = [
      ...msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m)),
      {
        type: "custom",
        id: "cb1",
        parentId: null,
        timestamp: "2026-12-01T10:01:00.000Z",
        customType: DCP_CUSTOM_TYPE,
        data: {
          version: DCP_SCHEMA_VERSION,
          blockId: "blk_big",
          title: "Large summary",
          summary: "S".repeat(40_000), // ~10,000 estimated tokens
          priority: 2,
          depth: 0,
          children: [
            { kind: "message", id: "e1" },
            { kind: "message", id: "e2" },
          ],
          coveredMessageCount: 2,
          estimatedSavedChars: 5000,
          createdAt: 1000,
        },
      },
    ];
    const state = buildRuntimeStateFromBranch(entries, "cb1");
    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      minContextLimit: 100_000,
      maxContextLimit: 200_000,
      summaryBuffer: true,
    };

    const usage = { tokens: 205_000, contextWindow: 256_000, percent: 80 };

    // 205,000 raw tokens minus ~10,000 summary tokens = ~195,000 < 200,000 max
    const buffered = evaluateContextPressure(limits, state, usage, IDLE_WATERMARK, 0);
    expect(buffered.overMinLimit).toBe(true);
    expect(buffered.overMaxLimit).toBe(false);

    // Without summaryBuffer, 205,000 >= 200,000 triggers max limit
    const unbuffered = evaluateContextPressure(
      { ...limits, summaryBuffer: false },
      state,
      usage,
      IDLE_WATERMARK,
      0,
    );
    expect(unbuffered.overMaxLimit).toBe(true);
  });

  it("gates project config on projectTrusted, emits warnings on invalid JSON/percent, and respects disabledModels", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-cfg-test-"));
    try {
      const globalPath = path.join(tmpDir, "global.json");
      const projectPath = path.join(tmpDir, "project.json");
      fs.writeFileSync(
        globalPath,
        JSON.stringify({ contextLimits: { minContextPercent: 85, maxContextPercent: 80 } }),
      );
      fs.writeFileSync(projectPath, JSON.stringify({ enabled: false }));

      // Untrusted project ignores project.json and emits warning for invalid percent order
      const untrusted = loadPiDcpConfigWithWarnings({
        globalConfigPath: globalPath,
        projectConfigPath: projectPath,
        projectTrusted: false,
      });
      expect(untrusted.config.enabled).toBe(true);
      expect(untrusted.warnings.length).toBe(1);
      expect(untrusted.config.contextLimits.minContextPercent).toBe(50);
      expect(untrusted.config.contextLimits.maxContextPercent).toBe(80);

      // Trusted project applies project.json
      const trusted = loadPiDcpConfigWithWarnings({
        globalConfigPath: globalPath,
        projectConfigPath: projectPath,
        projectTrusted: true,
      });
      expect(trusted.config.enabled).toBe(false);

      // Invalid JSON emits warning without throwing
      const badJsonPath = path.join(tmpDir, "bad.json");
      fs.writeFileSync(badJsonPath, "{ not valid json");
      const broken = loadPiDcpConfigWithWarnings({ globalConfigPath: badJsonPath });
      expect(broken.warnings.length).toBe(1);

      expect(
        isDcpEnabledForModel(
          { enabled: true, disabledModels: ["openai/gpt-4o-mini"] },
          "openai/gpt-4o-mini",
        ),
      ).toBe(false);
      expect(
        isDcpEnabledForModel(
          { enabled: true, disabledModels: ["openai/gpt-4o-mini"] },
          "anthropic/claude-sonnet",
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("projector: echo stripping, protectedTools & anchored nudges", () => {
  it("strips echoed assistant markers before injecting the single authoritative @mN@", () => {
    const msgs: AgentMessage[] = [
      userMsg("Check auth"),
      assistantMsg("Looks good\n@m99@\n<dcp-system-reminder>stale</dcp-system-reminder>"),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e2");

    const projected = projectContextMessages(msgs, state, DEFAULT_PI_DCP_CONFIG);
    const assistantText = textOf(projected[1]);
    expect(assistantText).not.toContain("@m99@");
    expect(assistantText).not.toContain("stale");
    expect(assistantText).toContain("Looks good");
    expect(assistantText.endsWith("\n@m2@")).toBe(true);
  });

  it("protects compress and configured protectedTools during passive pruning", () => {
    const msgs: AgentMessage[] = [
      userMsg("Turn 1"),
      msg({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc_cmp_1",
            name: "compress",
            arguments: { startId: "m1", endId: "m2" },
          },
          {
            type: "toolCall",
            id: "tc_search_1",
            name: "session_search",
            arguments: { query: "auth" },
          },
        ],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_cmp_1",
        toolName: "compress",
        content: [{ type: "text", text: "compress result 1" }],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_search_1",
        toolName: "session_search",
        content: [{ type: "text", text: "search result 1" }],
      }),
      userMsg("Turn 2"),
      assistantMsg("ok"),
      userMsg("Turn 3"),
      msg({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc_cmp_2",
            name: "compress",
            arguments: { startId: "m1", endId: "m2" },
          },
          {
            type: "toolCall",
            id: "tc_search_2",
            name: "session_search",
            arguments: { query: "auth" },
          },
        ],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_cmp_2",
        toolName: "compress",
        content: [{ type: "text", text: "compress result 2" }],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_search_2",
        toolName: "session_search",
        content: [{ type: "text", text: "search result 2" }],
      }),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, `e${msgs.length}`);
    const config: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      passivePruning: {
        ...DEFAULT_PI_DCP_CONFIG.passivePruning,
        enabled: true,
        protectedRecentTurns: 1,
        protectedTools: ["compress", "session_search"],
      },
    };

    const projected = projectContextMessages(msgs, state, config);
    expect(textOf(projected[2])).toContain("compress result 1");
    expect(textOf(projected[3])).toContain("search result 1");
  });

  it("plans an independent soft or critical reminder with the full ID space without touching the watermark", () => {
    let watermark = IDLE_WATERMARK;
    const msgs = [userMsg("Turn 1".padEnd(8_000, ".")), assistantMsg("Done"), userMsg("Turn 2")];
    const state = buildRuntimeStateFromBranch(msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m)));
    const plan = (tokens: number) =>
      planContextProjection(msgs, state, DEFAULT_PI_DCP_CONFIG, {
        contextUsage: { tokens, contextWindow: 200_000, percent: tokens / 2_000 },
        watermark,
        createdAt: 100,
      });
    const soft = plan(120_000);
    expect(soft.pendingNudge).toMatchObject({
      afterEntryId: "e3",
      trigger: "soft",
      deliveryStrategy: "user-event",
    });
    expect(soft.pendingNudge?.text).toContain(
      "Context budget: 120.0k / 160.0k tokens (past 100.0k soft target)",
    );
    expect(soft.pendingNudge?.text.match(/--- Current ID Space ---/g)).toHaveLength(1);
    expect(soft.pendingNudge?.text).toContain("Active uncompressed ranges:");
    expect(soft.messages).toEqual(projectContextMessages(msgs, state, DEFAULT_PI_DCP_CONFIG));
    expect(watermark.baseline).toBeNull();
    expect(plan(205_000).pendingNudge?.text).toContain(
      "Context budget exceeded: 205.0k / 160.0k tokens (configured ceiling)",
    );
  });
});

describe("index.ts hooks: before_agent_start & message_end", () => {
  it.each([false, true])(
    "injects/clears sections.dcp (inlineReferences: %s) and strips assistant echo",
    async (enabled) => {
      const listeners = new Map<
        string,
        Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>
      >();
      let activeTools = ["compress", "read"];

      const api = {
        registerCommand: () => {},
        registerTool: () => {},
        appendEntry: () => {},
        getActiveTools: () => activeTools,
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

      const loadConfig = vi.spyOn(configModule, "loadPiDcpConfig").mockReturnValue({
        ...DEFAULT_PI_DCP_CONFIG,
        inlineReferences: { enabled },
      });
      try {
        piDcpExtension(api);
      } finally {
        loadConfig.mockRestore();
      }

      const ctx = {
        cwd: os.tmpdir(),
        hasUI: false,
        model: { provider: "anthropic", id: "claude-sonnet" },
      } as unknown as ExtensionContext;

      // 1. before_agent_start injects DCP_SYSTEM_PROMPT when compress is active
      const sections: Record<string, string> = {};
      const beforeStart = listeners.get("before_agent_start")?.[0];
      expect(beforeStart).toBeDefined();
      await beforeStart!({ systemPromptOptions: { sections } }, ctx);
      expect(sections.dcp).toBe(
        enabled ? `${DCP_SYSTEM_PROMPT}\n\n${DCP_INLINE_REFERENCE_PROMPT}` : DCP_SYSTEM_PROMPT,
      );

      // Removes sections.dcp when compress tool is deactivated
      activeTools = ["read"];
      await beforeStart!({ systemPromptOptions: { sections } }, ctx);
      expect(sections.dcp).toBeUndefined();

      // 2. message_end strips echoed @mN@ from assistant messages
      const messageEnd = listeners.get("message_end")?.[0];
      expect(messageEnd).toBeDefined();
      const echoed = assistantMsg("Fixed the bug.\n@m14@");
      const res = (await messageEnd!({ message: echoed }, ctx)) as
        | { message?: AgentMessage }
        | undefined;
      expect(res?.message).toBeDefined();
      expect(textOf(res!.message)).toBe("Fixed the bug.\n");

      // Clean assistant message returns undefined (no unnecessary rewrite)
      const clean = assistantMsg("No markers here.");
      const cleanRes = await messageEnd!({ message: clean }, ctx);
      expect(cleanRes).toBeUndefined();
    },
  );
});

describe("pressure thresholds: min/max resolution, step-based triggers, net-yield gate", () => {
  it("takes the tighter of global absolute limit and percentage (no more percent shadowing)", () => {
    const usage128k = { tokens: 70_000, contextWindow: 128_000, percent: 54.7 };
    expect(
      resolvePolicy(DEFAULT_PI_DCP_CONFIG, undefined, usage128k.contextWindow).pressure,
    ).toMatchObject({
      min: 64_000,
      max: 102_400,
    });

    const usage1m = { tokens: 70_000, contextWindow: 1_000_000, percent: 7 };
    expect(
      resolvePolicy(DEFAULT_PI_DCP_CONFIG, undefined, usage1m.contextWindow).pressure,
    ).toMatchObject({
      min: 100_000,
      max: 200_000,
    });

    // Sub-128k windows now reach both thresholds instead of being capped by the absolute default
    const usage32k = { tokens: 20_000, contextWindow: 32_000, percent: 62.5 };
    expect(
      resolvePolicy(DEFAULT_PI_DCP_CONFIG, undefined, usage32k.contextWindow).pressure,
    ).toMatchObject({
      min: 16_000,
      max: 25_600,
    });

    // Explicit per-model overrides still win outright
    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      modelMinLimits: { "anthropic/claude-opus": 120_000 },
      modelMaxLimits: { "anthropic/claude-opus": 121_000 },
    };
    const overridden = resolvePolicy(
      { ...DEFAULT_PI_DCP_CONFIG, contextLimits: limits },
      "anthropic/claude-opus",
      usage128k.contextWindow,
    ).pressure;
    expect(overridden.max).toBe(121_000);
    // Monotonicity guard keeps min strictly below max
    expect(overridden.min!).toBeLessThan(overridden.max!);
  });

  it("fires on either step (OR semantics) and stays quiet when neither step is reached", () => {
    let watermark = IDLE_WATERMARK;
    const build = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        msg({
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `turn ${i}`.padEnd(3_000, ".") }],
        }),
      );
    const entries = build(4).map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e4");
    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      minCompressibleTokens: 25,
    };
    const usageNow = (tokens: number, percent: number) => ({
      tokens,
      contextWindow: 200_000,
      percent,
    });
    const evaluate = (tokens: number, percent: number) =>
      evaluateContextPressure(limits, state, usageNow(tokens, percent), watermark, 0);

    // First crossing past min (100k): soft
    expect(evaluate(110_000, 55).triggerKind).toBe("soft");
    watermark = advanceWatermark(watermark, usageNow(110_000, 55), 0, 0);

    // Neither step (25k tokens / 10pt) reached -> silent, however many turns go by
    expect(evaluate(120_000, 60).triggerKind).toBe("none");
    expect(evaluate(126_000, 64).triggerKind).toBe("none");

    // Token step only: +26k tokens but just +5pt
    expect(evaluate(136_000, 60).triggerKind).toBe("soft");
    watermark = advanceWatermark(watermark, usageNow(136_000, 60), 0, 0);

    // Percent step only: +11pt (to 71) but only +10k tokens
    expect(evaluate(146_000, 71).triggerKind).toBe("soft");
    watermark = advanceWatermark(watermark, usageNow(146_000, 71), 0, 0);

    // A single knob can carry the trigger on its own; the other may be off entirely
    const tokenOnly: PiDcpConfig["contextLimits"] = {
      ...limits,
      nudgeStepPercent: null,
      nudgeStepTokens: 2_000,
    };
    let t2 = IDLE_WATERMARK;
    t2 = advanceWatermark(t2, usageNow(110_000, 55), 0, 0);
    expect(
      evaluateContextPressure(tokenOnly, state, usageNow(113_000, 56), t2, 0).triggerKind,
    ).toBe("soft");
    expect(
      evaluateContextPressure(tokenOnly, state, usageNow(111_000, 55), t2, 0).triggerKind,
    ).toBe("none");

    // Critical wins over the step logic regardless of the watermark
    expect(evaluate(190_000, 95).triggerKind).toBe("critical");
  });

  it("resets the watermark after compress (block count change) or a drop below the soft threshold", () => {
    let watermark = IDLE_WATERMARK;
    const usage = { tokens: 150_000, contextWindow: 200_000, percent: 75 };
    watermark = advanceWatermark(watermark, usage, 0, 0);
    expect(watermark.baseline).not.toBeNull();

    // A new top-level block appears -> baseline invalidated
    watermark = syncWatermark(watermark, usage, 1, 100_000);
    expect(watermark.baseline).toBeNull();

    // Re-armed, then usage drops below min -> invalidated again
    watermark = advanceWatermark(watermark, usage, 1, 0);
    watermark = syncWatermark(
      watermark,
      { tokens: 90_000, contextWindow: 200_000, percent: 45 },
      1,
      100_000,
    );
    expect(watermark.baseline).toBeNull();

    // A large drop with the same block count also counts as a reset
    watermark = advanceWatermark(watermark, usage, 1, 0);
    watermark = syncWatermark(
      watermark,
      { tokens: 120_000, contextWindow: 200_000, percent: 60 },
      1,
      50_000,
    );
    expect(watermark.baseline).toBeNull();
  });

  it("gates on net yield: nothing compressible and <2 blocks stays silent, 2+ blocks may fire", () => {
    const tight: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      minCompressibleTokens: 1_000,
    };
    const hot = { tokens: 190_000, contextWindow: 200_000, percent: 95 };

    // Only the active compress turn exists: nothing in the safe prefix, no blocks to merge
    const onlyActiveTurn: SessionEntry[] = [
      makeMsgEntry(
        "e1",
        msg({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc_live",
              name: "compress",
              arguments: { startId: "m1", endId: "m2" },
            },
          ],
        }),
      ),
    ];
    const gatedState = buildRuntimeStateFromBranch(onlyActiveTurn, "e1");
    const gated = evaluateContextPressure(tight, gatedState, hot, IDLE_WATERMARK, 0, undefined, {
      currentToolCallId: "tc_live",
    });
    expect(gated.metrics.compressibleActiveChars).toBe(0);
    expect(gated.metrics.compressibleActiveTokens).toBe(0);
    expect(gated.metrics.topBlockCount).toBe(0);
    expect(gated.gatedByLowYield).toBe(true);
    expect(gated.triggerKind).toBe("none");

    // Two top-level blocks and no loose messages: hierarchical merging is still a valid action
    const blockEntries: SessionEntry[] = [
      makeMsgEntry("e1", userMsg("a")),
      makeMsgEntry("e2", assistantMsg("b")),
      makeMsgEntry("e3", userMsg("c")),
      makeMsgEntry("e4", assistantMsg("d")),
      makeBlockEntry("cb1", "blk_1", "First", ["e1", "e2"], 1000),
      makeBlockEntry("cb2", "blk_2", "Second", ["e3", "e4"], 2000),
    ];
    const blockState = buildRuntimeStateFromBranch(blockEntries, "cb2");
    expect(blockState.timelineSlots.filter((s) => s.kind === "block")).toHaveLength(2);

    const allowed = evaluateContextPressure(tight, blockState, hot, IDLE_WATERMARK, 0);
    expect(allowed.gatedByLowYield).toBe(false);
    expect(allowed.triggerKind).toBe("critical");
  });

  it("validates the new step knobs and falls back when both are disabled", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-step-test-"));
    try {
      const file = path.join(tmpDir, "cfg.json");
      fs.writeFileSync(
        file,
        JSON.stringify({
          contextLimits: { nudgeStepPercent: null, nudgeStepTokens: 0, minCompressibleChars: 1234 },
        }),
      );
      const loaded = loadPiDcpConfigWithWarnings({ globalConfigPath: file, projectTrusted: false });
      expect(loaded.config.contextLimits.nudgeStepPercent).toBe(10);
      expect(loaded.config.contextLimits.nudgeStepTokens).toBe(25_000);
      // Legacy chars-only config is converted to the token primary: ceil(1234 / 4) = 309
      expect(loaded.config.contextLimits.minCompressibleTokens).toBe(309);
      expect(loaded.warnings.some((w) => w.includes("both disabled"))).toBe(true);

      fs.writeFileSync(
        file,
        JSON.stringify({ contextLimits: { nudgeStepPercent: null, nudgeStepTokens: 5_000 } }),
      );
      const partial = loadPiDcpConfigWithWarnings({
        globalConfigPath: file,
        projectTrusted: false,
      });
      expect(partial.config.contextLimits.nudgeStepPercent).toBeNull();
      expect(partial.config.contextLimits.nudgeStepTokens).toBe(5_000);
      expect(partial.warnings.some((w) => w.includes("both disabled"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps the step gate working when the host reports percent: null", () => {
    let watermark = IDLE_WATERMARK;
    const msgs: AgentMessage[] = [
      userMsg("u1".padEnd(8_000, ".")),
      msg({ role: "assistant", content: [{ type: "text", text: "a1" }] }),
      userMsg("u2"),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e3");
    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      minCompressibleTokens: 25,
    };

    // `percent: null` forces the watermark to derive the percentage from tokens/window
    const evaluate = (tokens: number) =>
      evaluateContextPressure(
        limits,
        state,
        { tokens, contextWindow: 200_000, percent: null },
        watermark,
        0,
      ).triggerKind;

    expect(evaluate(110_000)).toBe("soft");
    watermark = advanceWatermark(
      watermark,
      { tokens: 110_000, contextWindow: 200_000, percent: null },
      0,
      0,
    );

    // The derived baseline percent (~55) must be stored, not 0: +1 token is nowhere near 10pt
    expect(watermark.baseline?.percent).toBeCloseTo(55, 5);
    expect(evaluate(110_001)).toBe("none");
    expect(evaluate(115_000)).toBe("none");

    // ...while a real step still fires
    expect(evaluate(140_000)).toBe("soft");
  });

  it("re-arms the iteration gate when a new user turn resets the step counter", () => {
    let watermark = IDLE_WATERMARK;
    const threshold = DEFAULT_PI_DCP_CONFIG.contextLimits.iterationNudgeThreshold;

    // Turn 1 hits the iteration threshold; the baseline is already armed so only iteration can fire
    watermark = advanceWatermark(
      watermark,
      { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      0,
      0,
    );
    watermark = advanceWatermark(
      watermark,
      { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      0,
      threshold,
    );
    expect(watermark.lastIterationSteps).toBe(threshold);

    // A new user turn restarts the counter, so the gate must re-arm instead of waiting 2x
    watermark = syncWatermark(
      watermark,
      { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      0,
      100_000,
      0,
    );
    expect(watermark.lastIterationSteps).toBeNull();

    // Reaching the threshold again fires on the very next opportunity
    const msgs: AgentMessage[] = [
      userMsg("u".padEnd(8_000, ".")),
      ...Array.from({ length: threshold }, (_, i) =>
        msg({ role: "assistant", content: [{ type: "text", text: `step ${i}` }] }),
      ),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, `e${msgs.length}`);
    const evaluation = evaluateContextPressure(
      { ...DEFAULT_PI_DCP_CONFIG.contextLimits, minCompressibleTokens: 25 },
      state,
      { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      watermark,
      threshold,
    );
    expect(evaluation.triggerKind).toBe("iteration");
  });

  it("only reports gatedByLowYield when a threshold was actually crossed", () => {
    const msgs: AgentMessage[] = [userMsg("tiny")];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e1");
    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      minCompressibleTokens: 1_000,
    };

    // Below min: nothing to report, and definitely not "gated"
    const below = evaluateContextPressure(
      limits,
      state,
      { tokens: 5_000, contextWindow: 200_000, percent: 2.5 },
      IDLE_WATERMARK,
      0,
    );
    expect(below.triggerKind).toBe("none");
    expect(below.gatedByLowYield).toBe(false);

    // Above max but nothing compressible: gated
    const above = evaluateContextPressure(
      limits,
      state,
      { tokens: 190_000, contextWindow: 200_000, percent: 95 },
      IDLE_WATERMARK,
      0,
    );
    expect(above.triggerKind).toBe("none");
    expect(above.gatedByLowYield).toBe(true);
  });

  it("treats user reminder-shaped text as text, not as a persisted event", () => {
    const literal = "<dcp-system-reminder>user example</dcp-system-reminder>";
    const msgs = [userMsg("u1".padEnd(8_000, ".")), assistantMsg("Done"), userMsg(literal)];
    const state = buildRuntimeStateFromBranch(msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m)));
    const plan = planContextProjection(msgs, state, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 },
      watermark: IDLE_WATERMARK,
      createdAt: 100,
    });
    expect(textOf(plan.messages[2])).toContain(literal);
    expect(plan.pendingNudge?.afterEntryId).toBe("e3");
  });

  it("migrates a legacy minCompressibleChars config to the token gate", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-gate-migrate-"));
    try {
      const file = path.join(tmpDir, "cfg.json");
      const load = () =>
        loadPiDcpConfigWithWarnings({ globalConfigPath: file, projectTrusted: false });

      // Chars only -> converted (ceil(16_000 / 4) = 4000 tokens)
      fs.writeFileSync(file, JSON.stringify({ contextLimits: { minCompressibleChars: 16_000 } }));
      expect(load().config.contextLimits.minCompressibleTokens).toBe(4_000);

      // Both present -> the token field wins outright, no conversion
      fs.writeFileSync(
        file,
        JSON.stringify({
          contextLimits: { minCompressibleTokens: 250, minCompressibleChars: 16_000 },
        }),
      );
      expect(load().config.contextLimits.minCompressibleTokens).toBe(250);

      // Neither present -> default
      fs.writeFileSync(file, JSON.stringify({ contextLimits: {} }));
      expect(load().config.contextLimits.minCompressibleTokens).toBe(1_000);

      // Explicit 0 disables the gate through either spelling
      fs.writeFileSync(file, JSON.stringify({ contextLimits: { minCompressibleChars: 0 } }));
      expect(load().config.contextLimits.minCompressibleTokens).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("clears the watermark on session_tree so a branch switch cannot reuse the old watermark", async () => {
    const listeners = new Map<
      string,
      Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>
    >();
    const api = {
      registerCommand: () => {},
      registerTool: () => {},
      appendEntry: () => {},
      getActiveTools: () => ["compress"],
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
    piDcpExtension(api);
    expect(listeners.get("session_tree")?.length).toBe(1);
  });
});

describe("static model role policies", () => {
  it("prefers exact roles, then the first valid matching regex", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-regex-"));
    try {
      const globalConfigPath = path.join(dir, "global.json");
      const projectConfigPath = path.join(dir, "project.json");
      fs.writeFileSync(
        globalConfigPath,
        JSON.stringify({
          modelRoles: {
            "regex:[": "other",
            "regex:": "other",
            "regex:-astra$": "first",
            "regex:^a/": "other",
            "a/special-astra": "other",
          },
          roles: {
            first: { prompts: { pressure: { softAction: "first" } } },
            other: { prompts: { pressure: { softAction: "other" } } },
          },
        }),
      );
      const { config, warnings } = loadPiDcpConfigWithWarnings({
        globalConfigPath,
        projectConfigPath,
      });
      expect(warnings.filter((w) => w.includes("invalid or empty regex"))).toHaveLength(2);
      const action = (key: string) => resolvePolicy(config, key).prompts.pressure.softAction;
      expect(action("a/special-astra")).toBe("other");
      expect(action("a/new-astra")).toBe("first");
      expect(action("a/new")).toBe("other");
      // Unmapped models keep the global pressure texts.
      expect(action("b/new")).toBe(DEFAULT_PRESSURE_PROMPTS.softAction);
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({ modelRoles: { "regex:-astra$": null } }),
      );
      const project = loadPiDcpConfigWithWarnings({ globalConfigPath, projectConfigPath });
      expect(resolvePolicy(project.config, "a/new-astra").prompts.pressure.softAction).toBe(
        "other",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("scopes role policies to explicitly mapped provider/model keys", () => {
    const config: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      modelRoles: { "a/model": "worker", "b/model": "worker", "a/unknown": "missing" },
      roles: {
        worker: {
          contextLimits: { minContextLimit: 60_000, maxContextLimit: "70%" },
          prompts: { pressure: { softAction: "worker soft" } },
        },
      },
      contextLimits: {
        ...DEFAULT_PI_DCP_CONFIG.contextLimits,
        modelMinLimits: { "a/model": 90_000, "a/other": 80_000 },
      },
    };
    const usage = { tokens: 100_000, contextWindow: 200_000, percent: 50 };
    const window = usage.contextWindow;
    const worker = resolvePolicy(config, "a/model", window);
    expect(worker.pressure).toMatchObject({ min: 60_000, max: 140_000 });
    expect(worker.prompts.pressure).toEqual({
      ...DEFAULT_PRESSURE_PROMPTS,
      softAction: "worker soft",
    });
    expect(worker.enabled).toBe(config.enabled);
    expect(worker.inline).toBe(config.inlineReferences.enabled);
    expect(worker.pruning).toEqual(config.passivePruning);
    expect(worker.recall).toEqual(config.recall);
    expect(resolvePolicy(config, "b/model", window).prompts.pressure).toEqual(
      worker.prompts.pressure,
    );

    // Unmapped models, missing roles and prototype-looking keys keep the base policy.
    const base = resolvePolicy(config, undefined, window);
    expect(base.pressure).toMatchObject({ min: 100_000, max: 160_000 });
    expect(base.prompts.pressure).toEqual(DEFAULT_PRESSURE_PROMPTS);
    expect(resolvePolicy(config, "c/model", window)).toEqual(base);
    expect(resolvePolicy(config, "a/unknown", window)).toEqual(base);
    expect(resolvePolicy(config, "constructor", window)).toEqual(base);

    // Explicit per-model limits still apply when no role overrides them.
    expect(resolvePolicy(config, "a/other", window).pressure.min).toBe(80_000);
    expect(config.contextLimits.modelMinLimits["a/other"]).toBe(80_000);
    // Resolving a role must not mutate the shared per-model tables.
    expect(config.contextLimits.modelMinLimits["a/model"]).toBe(90_000);
  });

  it("merges global and trusted project policies without introducing a default role", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-model-policy-"));
    try {
      const globalConfigPath = path.join(dir, "global.json");
      const projectConfigPath = path.join(dir, "project.json");
      fs.writeFileSync(
        globalConfigPath,
        JSON.stringify({
          modelRoles: { "a/model": "worker", "b/model": "worker" },
          prompts: { pressure: { iterationAction: "global iteration" } },
          roles: {
            worker: {
              contextLimits: { minContextLimit: 60_000, maxContextLimit: 140_000 },
              prompts: { pressure: { softAction: "global role soft" } },
            },
          },
        }),
      );
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({
          role: "worker",
          modelRoles: { "b/model": null, "c/model": "missing" },
          roles: {
            worker: {
              contextLimits: { maxContextLimit: 150_000 },
              prompts: { pressure: { softAction: "project role soft" } },
            },
          },
        }),
      );
      const loaded = loadPiDcpConfigWithWarnings({ globalConfigPath, projectConfigPath });
      expect(loaded.warnings).toHaveLength(1);
      expect(loaded.warnings[0]).toContain("c/model");
      const window = 200_000;
      const policy = resolvePolicy(loaded.config, "a/model", window);
      expect(policy.pressure).toMatchObject({ min: 60_000, max: 150_000 });
      expect(policy.prompts.pressure).toEqual({
        ...DEFAULT_PRESSURE_PROMPTS,
        softAction: "project role soft",
        iterationAction: "global iteration",
      });
      const base = resolvePolicy(loaded.config, undefined, window);
      // The project's null mapping removes the global role for b/model.
      expect(resolvePolicy(loaded.config, "b/model", window)).toEqual(base);
      expect(resolvePolicy(loaded.config, "unmapped/model", window)).toEqual(base);
      const untrusted = loadPiDcpConfigWithWarnings({
        globalConfigPath,
        projectConfigPath,
        projectTrusted: false,
      });
      expect(resolvePolicy(untrusted.config, "b/model", window).prompts.pressure.softAction).toBe(
        "global role soft",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes through existing role nudge controls, preserving inherited values and global defaults", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-role-controls-"));
    try {
      const globalConfigPath = path.join(dir, "global.json");
      const projectConfigPath = path.join(dir, "project.json");
      fs.writeFileSync(
        globalConfigPath,
        JSON.stringify({
          modelRoles: { "a/model": "worker", "b/model": "quiet" },
          roles: {
            worker: {
              contextLimits: { enabled: true, nudgeForce: "strong", iterationNudgeThreshold: 5 },
            },
            quiet: { contextLimits: { enabled: false } },
          },
        }),
      );
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({
          roles: {
            worker: {
              contextLimits: {
                enabled: "invalid",
                nudgeForce: "invalid",
                iterationNudgeThreshold: 3.9,
              },
            },
            quiet: { contextLimits: { iterationNudgeThreshold: 0 } },
          },
        }),
      );
      const { config, warnings } = loadPiDcpConfigWithWarnings({
        globalConfigPath,
        projectConfigPath,
      });
      expect(warnings).toEqual([]);
      const worker = resolvePolicy(config, "a/model").pressure;
      expect(worker).toMatchObject({
        enabled: true,
        nudgeForce: "strong",
        iterationNudgeThreshold: 3,
      });
      const quiet = resolvePolicy(config, "b/model").pressure;
      expect(quiet).toMatchObject({
        enabled: false,
        nudgeForce: "soft",
        iterationNudgeThreshold: 12,
      });
      expect(resolvePolicy(config, "unmapped/model").pressure).toMatchObject({
        enabled: true,
        nudgeForce: "soft",
        iterationNudgeThreshold: 12,
      });
      const messages: AgentMessage[] = [
        userMsg("x".repeat(8000)),
        assistantMsg("y".repeat(8000)),
        userMsg("continue"),
      ];
      const state = buildRuntimeStateFromBranch(
        messages.map((m, j) => makeMsgEntry(`e${j + 1}`, m)),
      );
      const contextUsage = { tokens: 250_000, contextWindow: 1_000_000, percent: 25 };
      const plan = planContextProjection(messages, state, config, {
        contextUsage,
        modelKey: "b/model",
        watermark: IDLE_WATERMARK,
        createdAt: 100,
      });
      expect(plan.pendingNudge).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns for each explicitly invalid role threshold and keeps inherited values", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-role-threshold-warning-"));
    try {
      const globalConfigPath = path.join(dir, "global.json");
      const projectConfigPath = path.join(dir, "project.json");
      fs.writeFileSync(
        globalConfigPath,
        JSON.stringify({
          modelRoles: { "a/model": "worker", "b/model": "reviewer" },
          roles: {
            worker: { contextLimits: { minContextLimit: 60_000, maxContextLimit: "70%" } },
            reviewer: { contextLimits: { minContextLimit: -1 } },
          },
        }),
      );
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({
          roles: { worker: { contextLimits: { minContextLimit: null, maxContextLimit: "101%" } } },
        }),
      );
      const { config, warnings } = loadPiDcpConfigWithWarnings({
        globalConfigPath,
        projectConfigPath,
      });
      expect(warnings).toHaveLength(3);
      expect(warnings[0]).toContain('roles["reviewer"].contextLimits.minContextLimit');
      expect(warnings[1]).toContain('roles["worker"].contextLimits.minContextLimit');
      expect(warnings[2]).toContain('roles["worker"].contextLimits.maxContextLimit');
      const window = 1_000_000;
      const worker = resolvePolicy(config, "a/model", window).pressure;
      expect(worker.min).toBe(60_000);
      expect(worker.max).toBe(700_000);
      // The invalid reviewer min falls back to the global threshold, not a role override.
      const reviewer = resolvePolicy(config, "b/model", window).pressure;
      expect(reviewer.min).toBe(DEFAULT_PI_DCP_CONFIG.contextLimits.minContextLimit);
      expect(reviewer.min).toBe(100_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses role thresholds and all three action texts without changing trigger semantics", () => {
    const pressure = {
      softAction: "role soft",
      iterationAction: "role iteration",
      ceilingAction: "role ceiling",
    };
    for (const [triggerKind, action] of [
      ["soft", pressure.softAction],
      ["iteration", pressure.iterationAction],
      ["critical", pressure.ceilingAction],
    ] as const) {
      expect(
        formatPressureNudge({
          triggerKind,
          rawTokens: 120_000,
          softTarget: 60_000,
          ceiling: 100_000,
          idSpaceSnapshot: "snapshot",
          pressure,
        }),
      ).toContain(action);
    }
    const messages: AgentMessage[] = [
      userMsg("x".repeat(8000)),
      assistantMsg("y".repeat(8000)),
      userMsg("continue"),
    ];
    const state = buildRuntimeStateFromBranch(messages.map((m, j) => makeMsgEntry(`e${j + 1}`, m)));
    const config: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      modelRoles: { "a/model": "worker" },
      roles: {
        worker: {
          contextLimits: { minContextLimit: 60_000, maxContextLimit: 100_000 },
          prompts: { pressure },
        },
      },
    };
    const contextUsage = { tokens: 120_000, contextWindow: 1_000_000, percent: 12 };
    const plan = (modelKey: string) =>
      planContextProjection(messages, state, config, {
        contextUsage,
        modelKey,
        watermark: IDLE_WATERMARK,
        createdAt: 100,
      });
    expect(plan("a/model").pendingNudge?.text).toContain("role ceiling");
    expect(plan("unmapped/model").pendingNudge?.text).not.toContain("role ceiling");
    expect(plan("unmapped/model").pendingNudge?.text).toContain(
      DEFAULT_PRESSURE_PROMPTS.softAction,
    );
  });
});

describe("inlineReferences config", () => {
  it("defaults off and honors trusted project override", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-inline-config-"));
    try {
      const globalConfigPath = path.join(dir, "global.json");
      const projectConfigPath = path.join(dir, "project.json");
      const opts = { globalConfigPath, projectConfigPath };
      expect(DEFAULT_PI_DCP_CONFIG.inlineReferences.enabled).toBe(false);
      fs.writeFileSync(globalConfigPath, JSON.stringify({ inlineReferences: { enabled: true } }));
      fs.writeFileSync(projectConfigPath, JSON.stringify({ inlineReferences: { enabled: false } }));
      expect(loadPiDcpConfigWithWarnings(opts).config.inlineReferences.enabled).toBe(false);
      expect(
        loadPiDcpConfigWithWarnings({ ...opts, projectTrusted: false }).config.inlineReferences
          .enabled,
      ).toBe(true);
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({ inlineReferences: { enabled: "invalid" } }),
      );
      expect(loadPiDcpConfigWithWarnings(opts).config.inlineReferences.enabled).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes the just-in-time ![[self]] hint in pressure nudges only when inlineReferences.enabled and codemodeActive", () => {
    const base = {
      triggerKind: "soft" as const,
      rawTokens: 120_000,
      softTarget: 100_000,
      ceiling: 200_000,
      idSpaceSnapshot: "snapshot",
    };
    expect(formatPressureNudge(base)).not.toContain("![[self]]");
    expect(formatPressureNudge({ ...base, inlineReferencesEnabled: false })).not.toContain(
      "![[self]]",
    );
    expect(formatPressureNudge({ ...base, inlineReferencesEnabled: true })).toContain(
      'summary: "![[self]]"',
    );
    expect(
      formatPressureNudge({ ...base, inlineReferencesEnabled: true, codemodeActive: false }),
    ).not.toContain("![[self]]");
    expect(
      formatPressureNudge({ ...base, inlineReferencesEnabled: true, codemodeActive: true }),
    ).toContain('summary: "![[self]]"');

    const messages: AgentMessage[] = [
      userMsg("x".repeat(8000)),
      assistantMsg("y".repeat(8000)),
      userMsg("continue"),
    ];
    const state = buildRuntimeStateFromBranch(messages.map((m, j) => makeMsgEntry(`e${j + 1}`, m)));
    const contextUsage = { tokens: 120_000, contextWindow: 1_000_000, percent: 12 };
    const offPlan = planContextProjection(messages, state, DEFAULT_PI_DCP_CONFIG, {
      contextUsage,
      watermark: IDLE_WATERMARK,
      createdAt: 100,
    });
    expect(offPlan.pendingNudge?.text).not.toContain("![[self]]");

    const onConfig: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      inlineReferences: { enabled: true },
    };
    const onPlan = planContextProjection(messages, state, onConfig, {
      contextUsage,
      watermark: IDLE_WATERMARK,
      createdAt: 100,
      codemodeActive: true,
    });
    expect(onPlan.pendingNudge?.text).toContain('summary: "![[self]]"');

    const noCodemodePlan = planContextProjection(messages, state, onConfig, {
      contextUsage,
      watermark: IDLE_WATERMARK,
      createdAt: 100,
      codemodeActive: false,
    });
    expect(noCodemodePlan.pendingNudge?.text).not.toContain("![[self]]");
  });

  it("loads blockMergeDominancePercent config, validates bounds, and supports per-role overrides", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-dominance-config-"));
    try {
      const globalConfigPath = path.join(dir, "global.json");
      const projectConfigPath = path.join(dir, "project.json");
      const opts = { globalConfigPath, projectConfigPath };

      expect(DEFAULT_PI_DCP_CONFIG.contextLimits.blockMergeDominancePercent).toBe(50);

      fs.writeFileSync(
        globalConfigPath,
        JSON.stringify({
          contextLimits: { blockMergeDominancePercent: 65 },
          modelRoles: { "acme/heavy": "heavy" },
          roles: {
            heavy: {
              contextLimits: { blockMergeDominancePercent: 35 },
            },
          },
        }),
      );
      const loaded = loadPiDcpConfigWithWarnings(opts);
      expect(loaded.config.contextLimits.blockMergeDominancePercent).toBe(65);
      expect(resolvePolicy(loaded.config, "acme/heavy").pressure.blockMergeDominancePercent).toBe(
        35,
      );
      expect(resolvePolicy(loaded.config, "acme/other").pressure.blockMergeDominancePercent).toBe(
        65,
      );

      // Invalid out-of-range values fall back to global/default
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({ contextLimits: { blockMergeDominancePercent: 150 } }),
      );
      expect(
        loadPiDcpConfigWithWarnings(opts).config.contextLimits.blockMergeDominancePercent,
      ).toBe(65);
      fs.writeFileSync(
        projectConfigPath,
        JSON.stringify({ contextLimits: { blockMergeDominancePercent: 0 } }),
      );
      expect(
        loadPiDcpConfigWithWarnings(opts).config.contextLimits.blockMergeDominancePercent,
      ).toBe(65);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not reset assistantSteps on extension-injected user messages", () => {
    const entries: SessionEntry[] = [
      makeMsgEntry("e1", userMsg("human prompt")),
      makeMsgEntry("e2", assistantMsg("step 1")),
      makeMsgEntry("e3", assistantMsg("step 2")),
      // Extension-injected user message between assistant steps
      makeMsgEntry("e4", userMsg("[background task notification]")),
      {
        type: "custom",
        id: "uo1",
        parentId: "e4",
        timestamp: "2026-12-01T10:02:00.000Z",
        customType: DCP_USER_ORIGIN_CUSTOM_TYPE,
        data: { version: DCP_SCHEMA_VERSION, entryId: "e4", origin: "extension" },
      } as SessionEntry,
      makeMsgEntry("e5", assistantMsg("step 3")),
    ];
    const state = buildRuntimeStateFromBranch(entries, "e5");
    // All 3 assistant steps count since e1 (e4 is extension-injected, not human)
    expect(state.assistantSteps).toBe(3);

    // Without the extension marker, e4 resets assistantSteps to 1
    const plainState = buildRuntimeStateFromBranch(
      entries.filter((e) => e.id !== "uo1"),
      "e5",
    );
    expect(plainState.assistantSteps).toBe(1);
  });
});

describe("pressure watermark: immutable value, committed only after the append", () => {
  const usage = (tokens: number) => ({ tokens, contextWindow: 200_000, percent: tokens / 2_000 });

  it("never advances the session watermark from a plan alone", () => {
    const state = buildRuntimeStateFromBranch([
      makeMsgEntry("e1", userMsg("u".padEnd(8_000, "."))),
      makeMsgEntry("e2", assistantMsg("done")),
      makeMsgEntry("e3", userMsg("next")),
    ]);
    const limits = { ...DEFAULT_PI_DCP_CONFIG.contextLimits, minCompressibleTokens: 25 };
    let watermark = IDLE_WATERMARK;
    const idle = watermark;

    const planned = evaluateContextPressure(limits, state, usage(120_000), watermark, 0);
    expect(planned.triggerKind).toBe("soft");
    expect(watermark).toBe(idle);

    // A same-shape observation returns the same value, so unchanged turns stay byte-stable.
    expect(syncWatermark(idle, usage(120_000), 0, 100_000)).toBe(idle);

    // Committing is the only way forward, and it never rewrites the value it replaced.
    watermark = advanceWatermark(idle, usage(120_000), 0, 0);
    expect(watermark.baseline?.tokens).toBe(120_000);
    expect(idle.baseline).toBeNull();
    expect(evaluateContextPressure(limits, state, usage(120_000), watermark, 0).triggerKind).toBe(
      "none",
    );
  });

  it("loads its limits without mutating the shared defaults", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-cfg-immutable-"));
    try {
      const file = path.join(dir, "cfg.json");
      fs.writeFileSync(
        file,
        JSON.stringify({ contextLimits: { minContextPercent: 85, maxContextPercent: 80 } }),
      );

      const { config, warnings } = loadPiDcpConfigWithWarnings({
        globalConfigPath: file,
        projectTrusted: false,
      });
      expect(warnings).toHaveLength(1);
      expect(config.contextLimits).not.toBe(DEFAULT_PI_DCP_CONFIG.contextLimits);
      expect(DEFAULT_PI_DCP_CONFIG.contextLimits.minContextPercent).toBe(50);
      expect(DEFAULT_PI_DCP_CONFIG.contextLimits.maxContextPercent).toBe(80);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
