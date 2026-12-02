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
} from "../src/config.ts";
import piDcpExtension from "../src/index.ts";
import {
  DcpNudgeTracker,
  evaluateContextThresholds,
  resolveContextLimits,
  resolveContextTokenLimit,
} from "../src/nudges.ts";
import { projectContextMessages } from "../src/projector.ts";
import { DCP_SYSTEM_PROMPT } from "../src/prompts.ts";
import { buildRuntimeStateFromBranch } from "../src/tree-store.ts";
import { DCP_CUSTOM_TYPE, DCP_SCHEMA_VERSION, type PiDcpConfig } from "../src/types.ts";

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

  it("injects soft turn nudge on preceding assistant (cache-stable) and urgent context-limit nudge over max", () => {
    const tracker = new DcpNudgeTracker();
    const msgs: AgentMessage[] = [
      userMsg("Turn 1"),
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

    // Between min (100k) and max (200k) with nudgeForce: "soft"
    const softProjected = projectContextMessages(msgs, state, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: { tokens: 120_000, contextWindow: 200_000, percent: 60 },
      nudgeTracker: tracker,
    });

    // Soft nudge attaches to preceding assistant (index 1), not user (index 3), and keeps role alternation
    expect(textOf(softProjected[1])).toContain("<dcp-system-reminder>");
    expect(textOf(softProjected[1])).toContain("soft compression threshold");
    expect(textOf(softProjected[3])).not.toContain("<dcp-system-reminder>");
    // ToolCall block on assistant is preserved intact
    expect(blocksOf(softProjected[1]).some((b) => b.type === "toolCall")).toBe(true);

    // Adding a new turn keeps the earlier anchored prefix byte-identical (Prompt Cache safe)
    const msgsNext: AgentMessage[] = [...msgs, assistantMsg("Working on it")];
    const entriesNext = msgsNext.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const stateNext = buildRuntimeStateFromBranch(entriesNext, "e5");
    const nextProjected = projectContextMessages(msgsNext, stateNext, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: { tokens: 130_000, contextWindow: 200_000, percent: 65 },
      nudgeTracker: tracker,
    });
    expect(JSON.stringify(nextProjected.slice(0, 4))).toBe(JSON.stringify(softProjected));

    // Crossing max threshold injects urgent CONTEXT_LIMIT_NUDGE immediately
    const urgentProjected = projectContextMessages(msgsNext, stateNext, DEFAULT_PI_DCP_CONFIG, {
      contextUsage: { tokens: 205_000, contextWindow: 200_000, percent: 102 },
      nudgeTracker: tracker,
    });
    expect(textOf(urgentProjected[4])).toContain("MAX CONTEXT LIMIT REACHED");
  });

  it("in capacity-first mode (passivePruning enabled), renders only the latest active nudge", () => {
    const tracker = new DcpNudgeTracker();
    const config: PiDcpConfig = {
      ...DEFAULT_PI_DCP_CONFIG,
      passivePruning: {
        ...DEFAULT_PI_DCP_CONFIG.passivePruning,
        enabled: true,
      },
      contextLimits: {
        ...DEFAULT_PI_DCP_CONFIG.contextLimits,
        nudgeForce: "strong",
        nudgeFrequency: 1,
      },
    };

    const msgs1: AgentMessage[] = [userMsg("u1"), assistantMsg("a1"), userMsg("u2")];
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

    // Only the latest anchored user turn (index 4) carries the nudge; older one (index 2) is omitted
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
