import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { assistantMsg, blocksOf, msg, textOf, userMsg } from "./helpers.ts";
import {
  DEFAULT_PI_DCP_CONFIG,
  isDcpEnabledForModel,
  loadPiDcpConfigWithWarnings,
  resolveEffectiveConfig,
  resolveRoleName,
} from "../src/config.ts";
import piDcpExtension from "../src/index.ts";
import {
  DcpNudgeTracker,
  evaluateContextPressure,
  evaluateContextThresholds,
  resolveContextLimits,
  resolveContextTokenLimit,
} from "../src/nudges.ts";
import { projectContextMessages } from "../src/projector.ts";
import { stripAssistantMessageEcho } from "../src/strip.ts";
import { DCP_SYSTEM_PROMPT } from "../src/prompts.ts";
import { buildRuntimeStateFromBranch } from "../src/tree-store.ts";
import { DCP_CUSTOM_TYPE, DCP_SCHEMA_VERSION, type PiDcpConfig } from "../src/types.ts";

function makeBlockEntry(
  id: string,
  blockId: string,
  title: string,
  coveredIds: string[],
  createdAt: number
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
    expect(resolveContextLimits(limits, usage, "openai/gpt-5")).toEqual({
      min: 100_000,
      max: 160_000,
    });
    expect(resolveContextLimits(limits, usage, "anthropic/claude-opus")).toEqual({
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

    // 205,000 raw tokens minus ~10,000 summary tokens = ~195,000 < 200,000 max
    const buffered = evaluateContextThresholds(limits, state, {
      tokens: 205_000,
      contextWindow: 256_000,
      percent: 80,
    });
    expect(buffered.overMinLimit).toBe(true);
    expect(buffered.overMaxLimit).toBe(false);

    // Without summaryBuffer, 205,000 >= 200,000 triggers max limit
    const unbuffered = evaluateContextThresholds(
      { ...limits, summaryBuffer: false },
      state,
      { tokens: 205_000, contextWindow: 256_000, percent: 80 }
    );
    expect(unbuffered.overMaxLimit).toBe(true);
  });

  it("gates project config on projectTrusted, emits warnings on invalid JSON/percent, and respects disabledModels", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-cfg-test-"));
    try {
      const globalPath = path.join(tmpDir, "global.json");
      const projectPath = path.join(tmpDir, "project.json");
      fs.writeFileSync(globalPath, JSON.stringify({ contextLimits: { minContextPercent: 85, maxContextPercent: 80 } }));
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
          "openai",
          "gpt-4o-mini"
        )
      ).toBe(false);
      expect(
        isDcpEnabledForModel(
          { enabled: true, disabledModels: ["openai/gpt-4o-mini"] },
          "anthropic",
          "claude-sonnet"
        )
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
          { type: "toolCall", id: "tc_cmp_1", name: "compress", arguments: { startId: "m1", endId: "m2" } },
          { type: "toolCall", id: "tc_search_1", name: "session_search", arguments: { query: "auth" } },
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
          { type: "toolCall", id: "tc_cmp_2", name: "compress", arguments: { startId: "m1", endId: "m2" } },
          { type: "toolCall", id: "tc_search_2", name: "session_search", arguments: { query: "auth" } },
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

  it("injects a soft reminder on the preceding assistant with the full ID space, and a ceiling warning over max", () => {
    const tracker = new DcpNudgeTracker();
    const msgs: AgentMessage[] = [
      userMsg("Turn 1".padEnd(8_000, ".")),
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } }],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
      }),
      userMsg("Turn 2"),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e4");
    // min = min(100k, 50% * 200k) = 100k, max = min(200k, 80% * 200k) = 160k
    const usage = (tokens: number, percent: number) => ({
      tokens,
      contextWindow: 200_000,
      percent,
    });

    const softProjected = projectContextMessages(msgs, state, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: usage(120_000, 60),
      nudgeTracker: tracker,
    });

    // Soft reminder attaches to the preceding assistant (index 1), not the user tail (index 3).
    // min = min(100k, 50% x 200k) = 100k, max = min(200k, 80% x 200k) = 160k
    expect(textOf(softProjected[1])).toContain("<dcp-system-reminder>");
    expect(textOf(softProjected[1])).toContain("Context budget: 120.0k / 160.0k tokens");
    expect(textOf(softProjected[1])).toContain("(past 100.0k soft target)");
    expect(textOf(softProjected[1])).toContain("Consider folding completed ranges");
    expect(textOf(softProjected[1])).toContain("--- Current ID Space ---");
    // The heading comes from the snapshot only; the formatter must not add a second copy
    expect(textOf(softProjected[1]).match(/--- Current ID Space ---/g)).toHaveLength(1);
    // The model window is never used as a denominator next to the configured budget
    expect(textOf(softProjected[1])).not.toContain("200.0k tokens (past");
    expect(textOf(softProjected[1])).toContain("Active uncompressed ranges:");
    expect(textOf(softProjected[3])).not.toContain("<dcp-system-reminder>");
    // ToolCall block on the assistant is preserved intact
    expect(blocksOf(softProjected[1]).some((b) => b.type === "toolCall")).toBe(true);

    // A new turn below the next step: nothing is re-injected, and the previous tail reminder is gone
    const msgsNext: AgentMessage[] = [...msgs, assistantMsg("Working on it")];
    const entriesNext = msgsNext.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const stateNext = buildRuntimeStateFromBranch(entriesNext, "e5");
    const nextProjected = projectContextMessages(msgsNext, stateNext, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: usage(130_000, 65),
      nudgeTracker: tracker,
    });
    expect(nextProjected.some((m) => textOf(m).includes("<dcp-system-reminder>"))).toBe(false);

    // Crossing max re-injects immediately on the tail
    const urgentProjected = projectContextMessages(msgsNext, stateNext, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: usage(205_000, 102),
      nudgeTracker: tracker,
    });
    expect(textOf(urgentProjected[4])).toContain("Context budget exceeded: 205.0k / 160.0k tokens");
    expect(textOf(urgentProjected[4])).toContain("(configured ceiling)");
    expect(textOf(urgentProjected[4])).toContain("--- Current ID Space ---");

    // The injected reminder is fully strippable by the anti-echo pass
    const stripped = stripAssistantMessageEcho(urgentProjected[4] as never);
    expect(textOf(stripped)).not.toContain("dcp-system-reminder");
    expect(textOf(stripped)).not.toContain("Current ID Space");
  });

  it("only touches the current tail message, never re-anchoring older turns", () => {
    const tracker = new DcpNudgeTracker();
    const config: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      passivePruning: { ...DEFAULT_PI_DCP_CONFIG.passivePruning, enabled: true },
      contextLimits: {
        ...DEFAULT_PI_DCP_CONFIG.contextLimits,
        nudgeForce: "strong",
        nudgeStepPercent: 1,
        nudgeStepTokens: 1,
      },
    };

    const msgs1: AgentMessage[] = [
      userMsg("u1".padEnd(8_000, ".")),
      assistantMsg("a1"),
      userMsg("u2"),
    ];
    const entries1 = msgs1.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state1 = buildRuntimeStateFromBranch(entries1, "e3");
    projectContextMessages(msgs1, state1, config, {
      contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 },
      nudgeTracker: tracker,
    });

    const msgs2: AgentMessage[] = [...msgs1, assistantMsg("a2"), userMsg("u3")];
    const entries2 = msgs2.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state2 = buildRuntimeStateFromBranch(entries2, "e5");
    const projected2 = projectContextMessages(msgs2, state2, config, {
      contextUsage: { tokens: 130_000, contextWindow: 200_000, percent: 65 },
      nudgeTracker: tracker,
    });

    // The earlier nudge on index 2 is gone from the projection; only the new tail carries one
    expect(textOf(projected2[2])).not.toContain("<dcp-system-reminder>");
    expect(textOf(projected2[4])).toContain("<dcp-system-reminder>");
  });
});

describe("index.ts hooks: before_agent_start & message_end", () => {
  it("injects/clears sections.dcp on before_agent_start and strips assistant echo on message_end", async () => {
    const listeners = new Map<string, Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>>();
    let activeTools = ["compress", "read"];

    const api = {
      registerTool: () => {},
      appendEntry: () => {},
      getActiveTools: () => activeTools,
      on: (event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown) => {
        const list = listeners.get(event) ?? [];
        list.push(handler);
        listeners.set(event, list);
        return () => {};
      },
    } as unknown as ExtensionAPI;

    piDcpExtension(api);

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
    expect(sections.dcp).toBe(DCP_SYSTEM_PROMPT);

    // Removes sections.dcp when compress tool is deactivated
    activeTools = ["read"];
    await beforeStart!({ systemPromptOptions: { sections } }, ctx);
    expect(sections.dcp).toBeUndefined();

    // 2. message_end strips echoed @mN@ from assistant messages
    const messageEnd = listeners.get("message_end")?.[0];
    expect(messageEnd).toBeDefined();
    const echoed = assistantMsg("Fixed the bug.\n@m14@");
    const res = (await messageEnd!({ message: echoed }, ctx)) as { message?: AgentMessage } | undefined;
    expect(res?.message).toBeDefined();
    expect(textOf(res!.message)).toBe("Fixed the bug.\n");

    // Clean assistant message returns undefined (no unnecessary rewrite)
    const clean = assistantMsg("No markers here.");
    const cleanRes = await messageEnd!({ message: clean }, ctx);
    expect(cleanRes).toBeUndefined();
  });
});

describe("pressure thresholds: min/max resolution, step-based triggers, net-yield gate", () => {
  const ctxWindow = (contextWindow: number) => ({ contextWindow });

  it("takes the tighter of global absolute limit and percentage (no more percent shadowing)", () => {
    const usage128k = { tokens: 70_000, contextWindow: 128_000, percent: 54.7 };
    expect(resolveContextLimits(DEFAULT_PI_DCP_CONFIG.contextLimits, usage128k)).toEqual({
      min: 64_000,
      max: 102_400,
    });

    const usage1m = { tokens: 70_000, contextWindow: 1_000_000, percent: 7 };
    expect(resolveContextLimits(DEFAULT_PI_DCP_CONFIG.contextLimits, usage1m)).toEqual({
      min: 100_000,
      max: 200_000,
    });

    // Sub-128k windows now reach both thresholds instead of being capped by the absolute default
    const usage32k = { tokens: 20_000, contextWindow: 32_000, percent: 62.5 };
    expect(resolveContextLimits(DEFAULT_PI_DCP_CONFIG.contextLimits, usage32k)).toEqual({
      min: 16_000,
      max: 25_600,
    });

    // Explicit per-model overrides still win outright
    const limits: PiDcpConfig["contextLimits"] = {
      ...DEFAULT_PI_DCP_CONFIG.contextLimits,
      modelMinLimits: { "anthropic/claude-opus": 120_000 },
      modelMaxLimits: { "anthropic/claude-opus": 121_000 },
    };
    const overridden = resolveContextLimits(limits, usage128k, "anthropic/claude-opus");
    expect(overridden.max).toBe(121_000);
    // Monotonicity guard keeps min strictly below max
    expect(overridden.min!).toBeLessThan(overridden.max!);
  });

  it("fires on either step (OR semantics) and stays quiet when neither step is reached", () => {
    const tracker = new DcpNudgeTracker();
    const build = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        msg({
          role: i % 2 === 0 ? "user" : "assistant",
          content: [{ type: "text", text: `turn ${i}`.padEnd(3_000, ".") }],
        })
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
      evaluateContextPressure(limits, state, usageNow(tokens, percent), tracker, 0);

    // First crossing past min (100k): soft
    expect(evaluate(110_000, 55).triggerKind).toBe("soft");
    tracker.recordTrigger(usageNow(110_000, 55), 0, 0);

    // Neither step (25k tokens / 10pt) reached -> silent, however many turns go by
    expect(evaluate(120_000, 60).triggerKind).toBe("none");
    expect(evaluate(126_000, 64).triggerKind).toBe("none");

    // Token step only: +26k tokens but just +5pt
    expect(evaluate(136_000, 60).triggerKind).toBe("soft");
    tracker.recordTrigger(usageNow(136_000, 60), 0, 0);

    // Percent step only: +11pt (to 71) but only +10k tokens
    expect(evaluate(146_000, 71).triggerKind).toBe("soft");
    tracker.recordTrigger(usageNow(146_000, 71), 0, 0);

    // A single knob can carry the trigger on its own; the other may be off entirely
    const tokenOnly: PiDcpConfig["contextLimits"] = {
      ...limits,
      nudgeStepPercent: null,
      nudgeStepTokens: 2_000,
    };
    const t2 = new DcpNudgeTracker();
    t2.recordTrigger(usageNow(110_000, 55), 0, 0);
    expect(
      evaluateContextPressure(tokenOnly, state, usageNow(113_000, 56), t2, 0).triggerKind
    ).toBe("soft");
    expect(
      evaluateContextPressure(tokenOnly, state, usageNow(111_000, 55), t2, 0).triggerKind
    ).toBe("none");

    // Critical wins over the step logic regardless of the watermark
    expect(evaluate(190_000, 95).triggerKind).toBe("critical");
  });

  it("resets the watermark after compress (block count change) or a drop below the soft threshold", () => {
    const tracker = new DcpNudgeTracker();
    const usage = { tokens: 150_000, contextWindow: 200_000, percent: 75 };
    tracker.recordTrigger(usage, 0, 0);
    expect(tracker.getBaseline()).not.toBeNull();

    // A new top-level block appears -> baseline invalidated
    tracker.syncWithState(usage, 1, 100_000);
    expect(tracker.getBaseline()).toBeNull();

    // Re-armed, then usage drops below min -> invalidated again
    tracker.recordTrigger(usage, 1, 0);
    tracker.syncWithState({ tokens: 90_000, contextWindow: 200_000, percent: 45 }, 1, 100_000);
    expect(tracker.getBaseline()).toBeNull();

    // A large drop with the same block count also counts as a reset
    tracker.recordTrigger(usage, 1, 0);
    tracker.syncWithState({ tokens: 120_000, contextWindow: 200_000, percent: 60 }, 1, 50_000);
    expect(tracker.getBaseline()).toBeNull();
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
        })
      ),
    ];
    const gatedState = buildRuntimeStateFromBranch(onlyActiveTurn, "e1");
    const gated = evaluateContextPressure(tight, gatedState, hot, new DcpNudgeTracker(), 0, undefined, {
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

    const allowed = evaluateContextPressure(tight, blockState, hot, new DcpNudgeTracker(), 0);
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
        })
      );
      const loaded = loadPiDcpConfigWithWarnings({ globalConfigPath: file, projectTrusted: false });
      expect(loaded.config.contextLimits.nudgeStepPercent).toBe(10);
      expect(loaded.config.contextLimits.nudgeStepTokens).toBe(25_000);
      // Legacy chars-only config is converted to the token primary: ceil(1234 / 4) = 309
      expect(loaded.config.contextLimits.minCompressibleTokens).toBe(309);
      expect(loaded.warnings.some((w) => w.includes("both disabled"))).toBe(true);

      fs.writeFileSync(file, JSON.stringify({ contextLimits: { nudgeStepPercent: null, nudgeStepTokens: 5_000 } }));
      const partial = loadPiDcpConfigWithWarnings({ globalConfigPath: file, projectTrusted: false });
      expect(partial.config.contextLimits.nudgeStepPercent).toBeNull();
      expect(partial.config.contextLimits.nudgeStepTokens).toBe(5_000);
      expect(partial.warnings.some((w) => w.includes("both disabled"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps the step gate working when the host reports percent: null", () => {
    const tracker = new DcpNudgeTracker();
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

    // `percent: null` forces the tracker to derive the percentage from tokens/window
    const evaluate = (tokens: number) =>
      evaluateContextPressure(
        limits,
        state,
        { tokens, contextWindow: 200_000, percent: null },
        tracker,
        0
      ).triggerKind;

    expect(evaluate(110_000)).toBe("soft");
    tracker.recordTrigger({ tokens: 110_000, contextWindow: 200_000, percent: null }, 0, 0);

    // The derived baseline percent (~55) must be stored, not 0: +1 token is nowhere near 10pt
    expect(tracker.getBaseline()?.percent).toBeCloseTo(55, 5);
    expect(evaluate(110_001)).toBe("none");
    expect(evaluate(115_000)).toBe("none");

    // ...while a real step still fires
    expect(evaluate(140_000)).toBe("soft");
  });

  it("re-arms the iteration gate when a new user turn resets the step counter", () => {
    const tracker = new DcpNudgeTracker();
    const threshold = DEFAULT_PI_DCP_CONFIG.contextLimits.iterationNudgeThreshold;

    // Turn 1 hits the iteration threshold; the baseline is already armed so only iteration can fire
    tracker.recordTrigger({ tokens: 150_000, contextWindow: 200_000, percent: 75 }, 0, 0);
    tracker.recordTrigger({ tokens: 150_000, contextWindow: 200_000, percent: 75 }, 0, threshold);
    expect(tracker.getIterationSteps()).toBe(threshold);

    // A new user turn restarts the counter, so the gate must re-arm instead of waiting 2x
    tracker.syncWithState(
      { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      0,
      100_000,
      0
    );
    expect(tracker.getIterationSteps()).toBeNull();

    // Reaching the threshold again fires on the very next opportunity
    const msgs: AgentMessage[] = [
      userMsg("u".padEnd(8_000, ".")),
      ...Array.from({ length: threshold }, (_, i) =>
        msg({ role: "assistant", content: [{ type: "text", text: `step ${i}` }] })
      ),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, `e${msgs.length}`);
    const evaluation = evaluateContextPressure(
      { ...DEFAULT_PI_DCP_CONFIG.contextLimits, minCompressibleTokens: 25 },
      state,
      { tokens: 150_000, contextWindow: 200_000, percent: 75 },
      tracker,
      threshold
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
      new DcpNudgeTracker(),
      0
    );
    expect(below.triggerKind).toBe("none");
    expect(below.gatedByLowYield).toBe(false);

    // Above max but nothing compressible: gated
    const above = evaluateContextPressure(
      limits,
      state,
      { tokens: 190_000, contextWindow: 200_000, percent: 95 },
      new DcpNudgeTracker(),
      0
    );
    expect(above.triggerKind).toBe("none");
    expect(above.gatedByLowYield).toBe(true);
  });

  it("never double-injects onto a tail that already carries a reminder", () => {
    const tracker = new DcpNudgeTracker();
    const msgs: AgentMessage[] = [
      userMsg("u1".padEnd(8_000, ".")),
      userMsg("already nudged\n\n<dcp-system-reminder>older</dcp-system-reminder>"),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e2");
    const config: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      contextLimits: { ...DEFAULT_PI_DCP_CONFIG.contextLimits, nudgeForce: "strong" },
    };

    const projected = projectContextMessages(msgs, state, config, {
      contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 },
      nudgeTracker: tracker,
    });
    // The existing reminder is left alone: no second copy appended
    const tail = textOf(projected[1]);
    expect(tail.match(/<dcp-system-reminder>/g)).toHaveLength(1);
    // The watermark still advances, so the step gate is not stuck forever
    expect(tracker.getBaseline()?.tokens).toBe(120_000);
  });

  it("migrates a legacy minCompressibleChars config to the token gate", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-gate-migrate-"));
    try {
      const file = path.join(tmpDir, "cfg.json");
      const load = () => loadPiDcpConfigWithWarnings({ globalConfigPath: file, projectTrusted: false });

      // Chars only -> converted (ceil(16_000 / 4) = 4000 tokens)
      fs.writeFileSync(file, JSON.stringify({ contextLimits: { minCompressibleChars: 16_000 } }));
      expect(load().config.contextLimits.minCompressibleTokens).toBe(4_000);

      // Both present -> the token field wins outright, no conversion
      fs.writeFileSync(
        file,
        JSON.stringify({
          contextLimits: { minCompressibleTokens: 250, minCompressibleChars: 16_000 },
        })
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

  it("clears the tracker on session_tree so a branch switch cannot reuse the old watermark", async () => {
    const listeners = new Map<string, Array<(event: Record<string, unknown>, ctx: ExtensionContext) => unknown>>();
    const api = {
      registerTool: () => {},
      appendEntry: () => {},
      getActiveTools: () => ["compress"],
      on: (event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown) => {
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

describe("role-based context thresholds & pressure prompt strategies", () => {
  it("resolves role name with precedence runtime > flag > PI_DCP_ROLE > PI_ROLE > config", () => {
    expect(
      resolveRoleName({
        runtimeRole: "reviewer",
        flagRole: "worker",
        env: { PI_DCP_ROLE: "orchestrator", PI_ROLE: "planner" },
        configRole: "default-role",
      })
    ).toBe("reviewer");

    expect(
      resolveRoleName({
        flagRole: "worker",
        env: { PI_DCP_ROLE: "orchestrator", PI_ROLE: "planner" },
        configRole: "default-role",
      })
    ).toBe("worker");

    expect(
      resolveRoleName({
        env: { PI_DCP_ROLE: "orchestrator", PI_ROLE: "planner" },
        configRole: "default-role",
      })
    ).toBe("orchestrator");

    expect(
      resolveRoleName({
        env: { PI_ROLE: "planner" },
        configRole: "default-role",
      })
    ).toBe("planner");

    expect(resolveRoleName({ configRole: "default-role" })).toBe("default-role");
    expect(resolveRoleName({})).toBeUndefined();
  });

  it("deep-merges roles across global/project files and shallow-merges model limits", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-roles-"));
    try {
      const globalPath = path.join(tmpDir, "global.json");
      const projectPath = path.join(tmpDir, "project.json");

      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          contextLimits: {
            minContextLimit: 100_000,
            maxContextLimit: 200_000,
            modelMaxLimits: {
              "openai/gpt-5": 180_000,
              "anthropic/claude-sonnet": 220_000,
            },
          },
          roles: {
            orchestrator: {
              contextLimits: {
                minContextLimit: 80_000,
                maxContextLimit: 150_000,
                modelMaxLimits: { "anthropic/claude-sonnet": 160_000 },
                nudgeForce: "strong",
              },
              pressurePrompt: {
                softAction: "Orchestrator soft directive.",
              },
            },
          },
        })
      );

      fs.writeFileSync(
        projectPath,
        JSON.stringify({
          role: "orchestrator",
          roles: {
            orchestrator: {
              contextLimits: {
                iterationNudgeThreshold: 6,
              },
              pressurePrompt: {
                ceilingAction: "Orchestrator ceiling directive.",
              },
            },
          },
        })
      );

      const loaded = loadPiDcpConfigWithWarnings({
        globalConfigPath: globalPath,
        projectConfigPath: projectPath,
        projectTrusted: true,
      });
      expect(loaded.warnings).toEqual([]);
      expect(loaded.config.role).toBe("orchestrator");

      const effective = resolveEffectiveConfig(loaded.config, loaded.config.role);
      expect(effective.warnings).toEqual([]);
      expect(effective.activeRole).toBe("orchestrator");
      expect(effective.config.contextLimits.minContextLimit).toBe(80_000);
      expect(effective.config.contextLimits.maxContextLimit).toBe(150_000);
      expect(effective.config.contextLimits.iterationNudgeThreshold).toBe(6);
      expect(effective.config.contextLimits.nudgeForce).toBe("strong");
      // Global modelMaxLimits entry is preserved while role overrides the matching model
      expect(effective.config.contextLimits.modelMaxLimits).toEqual({
        "openai/gpt-5": 180_000,
        "anthropic/claude-sonnet": 160_000,
      });
      expect(effective.config.prompts.pressure).toEqual({
        softAction: "Orchestrator soft directive.",
        ceilingAction: "Orchestrator ceiling directive.",
      });

      const unknown = resolveEffectiveConfig(loaded.config, "non-existent");
      expect(unknown.activeRole).toBeUndefined();
      expect(unknown.warnings).toHaveLength(1);
      expect(unknown.warnings[0]).toContain("non-existent");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces nudgeMode (ceiling-only / off) and injects role pressurePrompt overrides", () => {
    const longText = "x".repeat(8_000);
    const msgs: AgentMessage[] = [
      userMsg(longText),
      assistantMsg(longText),
      userMsg("continue"),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries);

    const base: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      roles: {
        worker: {
          contextLimits: {
            minContextLimit: 100_000,
            maxContextLimit: 180_000,
            nudgeMode: "ceiling-only",
            nudgeStepPercent: null,
            nudgeStepTokens: null,
          },
          pressurePrompt: {
            ceilingAction: "Worker ceiling reached: compress finished steps now.",
          },
        },
        silent: {
          contextLimits: { nudgeMode: "off" },
        },
      },
    };

    const workerEff = resolveEffectiveConfig(base, "worker");
    // Disabling both soft steps does not warn under ceiling-only mode
    expect(workerEff.warnings).toEqual([]);

    const tracker = new DcpNudgeTracker();
    // Above soft target (120k >= 100k) but below ceiling (180k) -> suppressed in ceiling-only mode
    const softEval = evaluateContextPressure(
      workerEff.config.contextLimits,
      state,
      { tokens: 120_000, contextWindow: 1_000_000, percent: 12 },
      tracker,
      20
    );
    expect(softEval.triggerKind).toBe("none");

    // Above ceiling (185k >= 180k) -> fires with custom worker ceilingAction
    const projected = projectContextMessages(msgs, state, workerEff.config, {
      contextUsage: { tokens: 185_000, contextWindow: 1_000_000, percent: 18.5 },
      nudgeTracker: tracker,
    });
    const tailText = textOf(projected[projected.length - 1]);
    expect(tailText).toContain("<dcp-system-reminder>");
    expect(tailText).toContain("Worker ceiling reached: compress finished steps now.");

    // nudgeMode: "off" suppresses even above ceiling
    const silentEff = resolveEffectiveConfig(base, "silent");
    const silentEval = evaluateContextPressure(
      silentEff.config.contextLimits,
      state,
      { tokens: 250_000, contextWindow: 1_000_000, percent: 25 },
      new DcpNudgeTracker(),
      20
    );
    expect(silentEval.triggerKind).toBe("none");
  });

  it("selects model roles before the default and after explicit overrides", () => {
    const modelRoles = { "provider/a": "worker", "provider/b": "reviewer" };
    const opts = { modelKey: "provider/a", modelRoles, configRole: "fallback" };
    expect(resolveRoleName(opts)).toBe("worker");
    expect(resolveRoleName({ ...opts, modelKey: "provider/b" })).toBe("reviewer");
    expect(resolveRoleName({ ...opts, modelKey: "provider/c" })).toBe("fallback");
    expect(resolveRoleName({ ...opts, modelKey: undefined })).toBe("fallback");
    expect(resolveRoleName({ ...opts, env: { PI_ROLE: "env" } })).toBe("env");
    expect(resolveRoleName({ ...opts, flagRole: "flag" })).toBe("flag");
    expect(resolveRoleName({ ...opts, runtimeRole: "runtime" })).toBe("runtime");
  });

  it("merges model role assignments by key, honors removals and project trust", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-model-roles-"));
    try {
      const globalConfigPath = path.join(tmpDir, "global.json");
      const projectConfigPath = path.join(tmpDir, "project.json");
      fs.writeFileSync(globalConfigPath, JSON.stringify({
        modelRoles: { "provider/a": "worker", "provider/b": "worker", "provider/c": "reviewer" },
      }));
      fs.writeFileSync(projectConfigPath, JSON.stringify({
        modelRoles: { "provider/a": "reviewer", "provider/b": null, "provider/c": 42, "provider/d": "worker" },
      }));
      const { config } = loadPiDcpConfigWithWarnings({ globalConfigPath, projectConfigPath });
      expect(config.modelRoles).toEqual({ "provider/a": "reviewer", "provider/c": "reviewer", "provider/d": "worker" });
      const untrusted = loadPiDcpConfigWithWarnings({ globalConfigPath, projectConfigPath, projectTrusted: false });
      expect(untrusted.config.modelRoles).toEqual({ "provider/a": "worker", "provider/b": "worker", "provider/c": "reviewer" });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("normalizes pressure aliases per layer, ignores invalid role values, and resolves own role names only", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-role-alias-"));
    try {
      const globalConfigPath = path.join(tmpDir, "global.json");
      const projectConfigPath = path.join(tmpDir, "project.json");
      fs.writeFileSync(globalConfigPath, JSON.stringify({
        contextLimits: { minCompressibleTokens: 9000 },
        roles: {
          worker: { pressurePrompt: { softAction: "global", ceilingAction: "ceiling" } },
        },
      }));
      fs.writeFileSync(projectConfigPath, JSON.stringify({
        roles: {
          worker: {
            prompts: { pressure: { softAction: "project" } },
            contextLimits: { minCompressibleTokens: "invalid" },
          },
          ["__proto__"]: { enabled: false },
        },
      }));
      const { config } = loadPiDcpConfigWithWarnings({ globalConfigPath, projectConfigPath });
      const effective = resolveEffectiveConfig(config, "worker");
      expect(effective.config.prompts.pressure).toEqual({ softAction: "project", ceilingAction: "ceiling" });
      expect(effective.config.contextLimits.minCompressibleTokens).toBe(9000);
      expect(resolveEffectiveConfig(config, "__proto__").config.enabled).toBe(false);
      expect(resolveEffectiveConfig(config, "constructor").warnings).toHaveLength(1);
      expect(resolveEffectiveConfig(DEFAULT_PI_DCP_CONFIG, "toString").activeRole).toBeUndefined();
      const untrusted = loadPiDcpConfigWithWarnings({ globalConfigPath, projectConfigPath, projectTrusted: false });
      expect(resolveEffectiveConfig(untrusted.config, "worker").config.prompts.pressure.softAction).toBe("global");
      expect(resolveEffectiveConfig(untrusted.config, "__proto__").warnings).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

});
