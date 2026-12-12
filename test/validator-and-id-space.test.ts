import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildRuntimeStateFromBranch } from "../src/tree-store.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type DcpBlockRecord,
} from "../src/types.ts";
import { normalizeAlias, validateCompressRange } from "../src/validator.ts";
import {
  computeIdSpaceMetrics,
  formatCompactTimeline,
  formatCompressErrorResponse,
  formatCompressSuccessResponse,
  generateValidPresets,
  renderIdSpaceSnapshot,
  shouldRecommendBlockMerge,
} from "../src/id-space.ts";

function makeEntry(id: string, message: Record<string, unknown>): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:00:00.000Z",
    message: message as never,
  };
}

function makeBlock(id: string, record: DcpBlockRecord): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:05:00.000Z",
    customType: DCP_CUSTOM_TYPE,
    data: record,
  };
}

describe("validator & id-space", () => {
  it("fails closed for a missing or completed host ID, including retry presets", () => {
    const state = buildRuntimeStateFromBranch(
      [
        makeEntry("a", { role: "user", content: "history" }),
        makeEntry("b", {
          role: "assistant",
          content: [{ type: "toolCall", name: "codemode", id: "p" }],
        }),
        makeEntry("c", { role: "toolResult", toolName: "codemode", toolCallId: "p", content: [] }),
      ],
      "c",
    );
    for (const currentToolCallId of ["p/1", "p", "missing"]) {
      expect(validateCompressRange(state, "m1", "m1", { currentToolCallId }).ok).toBe(false);
      expect(generateValidPresets(state, { currentToolCallId })).toEqual([]);
    }
  });

  it("normalizes multi-format IDs (@m0012@, #b1, m12:3)", () => {
    expect(normalizeAlias("@m0012@")).toBe("m12");
    expect(normalizeAlias("#b1")).toBe("b1");
    expect(normalizeAlias("#B002")).toBe("b2");
    expect(normalizeAlias("m12:3")).toBe("m12");
    expect(normalizeAlias("  @M05@  ")).toBe("m5");
  });

  it("enforces all 6 validation rules including ToolCall/ToolResult atomic pairing and active-turn guard", () => {
    const entries: SessionEntry[] = [
      makeEntry("e1", { role: "user", content: [{ type: "text", text: "init" }] }),
      makeEntry("e2", { role: "assistant", content: [{ type: "text", text: "ok" }] }),
      makeEntry("e3", { role: "user", content: [{ type: "text", text: "run bash" }] }),
      // m4: assistant toolCall tc_bash
      makeEntry("e4", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_bash", name: "bash", arguments: { command: "ls" } }],
      }),
      // m5: toolResult for tc_bash
      makeEntry("e5", {
        role: "toolResult",
        toolCallId: "tc_bash",
        toolName: "bash",
        content: [{ type: "text", text: "index.ts" }],
      }),
      // m6: latest user message
      makeEntry("e6", { role: "user", content: [{ type: "text", text: "now compress" }] }),
      // m7: active executing compress turn
      makeEntry("e7", {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc_compress_now",
            name: "compress",
            arguments: { startId: "m1", endId: "m4", title: "t", summary: "s" },
          },
        ],
      }),
      // b1 covering e1..e2
      makeBlock("cb1", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_1",
        title: "Init",
        summary: "Initialized",
        priority: 3,
        depth: 0,
        children: [
          { kind: "message", id: "e1" },
          { kind: "message", id: "e2" },
        ],
        coveredMessageCount: 2,
        estimatedSavedChars: 20,
        createdAt: 1000,
      }),
    ];

    const state = buildRuntimeStateFromBranch(entries, "cb1");
    const opts = { currentToolCallId: "tc_compress_now" };

    // 1. Hallucinated ID (EC-03)
    const r1 = validateCompressRange(state, "m99", "m5", opts);
    expect(r1.ok).toBe(false);

    // 2. Already covered message (EC-04)
    const r2 = validateCompressRange(state, "m1", "m5", opts);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors[0]).toContain("#b1");

    // 3. Reversed range
    const r3 = validateCompressRange(state, "m5", "m3", opts);
    expect(r3.ok).toBe(false);

    // 4. Single-block degeneracy guard
    const r4 = validateCompressRange(state, "b1", "b1", opts);
    expect(r4.ok).toBe(false);

    // 5. Self-compression of active compress turn (EC-06)
    const r5 = validateCompressRange(state, "m3", "m7", opts);
    expect(r5.ok).toBe(false);

    // 6. Torn ToolCall/ToolResult boundary at end (EC-05): m3..m4 splits tc_bash (m4) from toolResult (m5)
    const r6 = validateCompressRange(state, "m3", "m4", opts);
    expect(r6.ok).toBe(false);
    if (!r6.ok) {
      expect(r6.alignedSuggestion).toEqual({
        startId: "m3",
        endId: "m5",
        reason: "Aligned range to keep toolCall/toolResult pairs intact",
      });
    }

    // 6b. Torn ToolCall/ToolResult boundary at start: m5..m6 splits toolResult (m5) from toolCall (m4)
    const r6b = validateCompressRange(state, "m5", "m6", opts);
    expect(r6b.ok).toBe(false);
    if (!r6b.ok) {
      expect(r6b.alignedSuggestion?.startId).toBe("m4");
      expect(r6b.alignedSuggestion?.endId).toBe("m6");
    }

    // Valid range passes
    const rOk = validateCompressRange(state, "@m003@", "m5", opts);
    expect(rOk.ok).toBe(true);
  });

  it("generates 100% pre-validated presets on error and renders compact SSOT timeline", () => {
    const entries: SessionEntry[] = [];
    for (let i = 1; i <= 10; i++) {
      entries.push(
        makeEntry(`e${i}`, {
          role: i % 2 === 1 ? "user" : "assistant",
          content: [{ type: "text", text: `turn ${i}` }],
        }),
      );
    }
    entries.push(
      makeEntry("e11", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      }),
    );
    entries.push(
      makeBlock("cb1", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_1",
        title: "Part 1",
        summary: "S1",
        priority: 3,
        depth: 0,
        children: [
          { kind: "message", id: "e1" },
          { kind: "message", id: "e2" },
        ],
        coveredMessageCount: 2,
        estimatedSavedChars: 30,
        createdAt: 1000,
      }),
      makeBlock("cb2", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_2",
        title: "Part 2",
        summary: "S2",
        priority: 2,
        depth: 0,
        children: [
          { kind: "message", id: "e3" },
          { kind: "message", id: "e4" },
        ],
        coveredMessageCount: 2,
        estimatedSavedChars: 30,
        createdAt: 2000,
      }),
    );

    const state = buildRuntimeStateFromBranch(entries, "cb2");
    expect(formatCompactTimeline(state.timelineSlots)).toBe("[b1] -> [b2] -> [m5..m11]");

    const opts = { currentToolCallId: "tc_cur" };
    const presets = generateValidPresets(state, opts);
    expect(presets.length).toBeGreaterThanOrEqual(3);

    // Every single generated preset MUST pass validateCompressRange 100%
    for (const preset of presets) {
      const check = validateCompressRange(state, preset.startId, preset.endId, opts);
      expect(
        check.ok,
        `Preset ${preset.label} (${preset.startId}..${preset.endId}) should be valid`,
      ).toBe(true);
    }

    const ssot = renderIdSpaceSnapshot(state, opts);
    expect(ssot).toContain("Timeline: [b1] -> [b2] -> [m5..m11]");
    expect(ssot).toContain("- User messages: m5, m7, m9 (latest: m9)");

    const errText = formatCompressErrorResponse(state, ['"m99" does not exist'], opts);
    expect(errText).toContain("--- Valid ID Space (SSOT) ---");
    expect(errText).toContain("--- Ready-to-Use Valid Presets (pick one to retry) ---");
  });
});

describe("id-space metrics & char sizing", () => {
  it("computes safe-prefix compressible chars from textLength without rescanning content", () => {
    const longText = "x".repeat(5_000);
    const entries: SessionEntry[] = [
      makeEntry("e1", { role: "user", content: [{ type: "text", text: longText }] }),
      makeEntry("e2", { role: "assistant", content: [{ type: "text", text: "short" }] }),
      makeEntry("e3", { role: "user", content: [{ type: "text", text: "tail" }] }),
      // active compress turn -> everything from here on is protected
      makeEntry("e4", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      }),
    ];
    const state = buildRuntimeStateFromBranch(entries, "e4");
    const metrics = computeIdSpaceMetrics(state, { currentToolCallId: "tc_cur" });

    expect(metrics.topBlockCount).toBe(0);
    expect(metrics.activeMessageCount).toBe(4);
    // m1 (5000) + m2 (5) + m3 (4) are all messages; m4 carries only a toolCall name/args
    expect(metrics.compressibleActiveChars).toBe(5_000 + 5 + 4);
    expect(metrics.compressibleActiveCount).toBe(3);
    expect(metrics.activeTotalChars).toBeGreaterThanOrEqual(metrics.compressibleActiveChars);
    // Tokens are derived from the character totals, never accumulated per message
    expect(metrics.activeEstimatedTokens).toBe(Math.ceil(metrics.activeTotalChars / 4));
    expect(metrics.compressibleActiveTokens).toBe(Math.ceil(metrics.compressibleActiveChars / 4));
  });

  it("counts top-level blocks and renders the active range volume in tokens", () => {
    const entries: SessionEntry[] = [
      makeEntry("e1", { role: "user", content: [{ type: "text", text: "a".repeat(4_000) }] }),
      makeEntry("e2", { role: "assistant", content: [{ type: "text", text: "b".repeat(2_000) }] }),
      makeEntry("e3", { role: "user", content: [{ type: "text", text: "c" }] }),
      makeEntry("e4", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      }),
      makeBlock("cb1", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_1",
        title: "Part 1",
        summary: "S1",
        priority: 3,
        depth: 0,
        children: [{ kind: "message", id: "e1" }],
        coveredMessageCount: 1,
        estimatedSavedChars: 30,
        createdAt: 1000,
      }),
    ];
    const state = buildRuntimeStateFromBranch(entries, "cb1");
    const metrics = computeIdSpaceMetrics(state, { currentToolCallId: "tc_cur" });
    expect(metrics.topBlockCount).toBe(1);

    const ssot = renderIdSpaceSnapshot(state, { currentToolCallId: "tc_cur" });
    // Compact timeline stays byte-identical in shape
    expect(ssot).toContain("Timeline: [b1] -> [m2..m4]");
    // Active line gains a character estimate
    expect(ssot).toMatch(/Active uncompressed ranges: m2\.\.m4 \(3 msgs, ~[0-9.]+k? tokens\)/);
    expect(ssot).toContain("- User messages: m3");
    expect(ssot).toContain("- Compressible before latest user (m3): m2 (~500 tokens)");
  });

  it("auto-closes forward toolCall/toolResult splits on endId when autoCloseToolPairs is enabled", () => {
    const entries: SessionEntry[] = [
      makeEntry("e1", { role: "user", content: [{ type: "text", text: "task" }] }),
      makeEntry("e2", {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_1", name: "read", arguments: { path: "a.ts" } },
          { type: "toolCall", id: "tc_2", name: "read", arguments: { path: "b.ts" } },
        ],
      }),
      makeEntry("e3", {
        role: "toolResult",
        toolCallId: "tc_1",
        toolName: "read",
        content: [{ type: "text", text: "file a" }],
      }),
      makeEntry("e4", {
        role: "toolResult",
        toolCallId: "tc_2",
        toolName: "read",
        content: [{ type: "text", text: "file b" }],
      }),
      makeEntry("e5", { role: "assistant", content: [{ type: "text", text: "done reading" }] }),
      makeEntry("e6", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      }),
    ];
    const state = buildRuntimeStateFromBranch(entries, "e6");
    const opts = { currentToolCallId: "tc_cur", autoCloseToolPairs: true };

    // Splitting at m2 (or m3) auto-expands forward to m4 to include both matching toolResults
    const expanded = validateCompressRange(state, "m1", "m2", opts);
    expect(expanded.ok).toBe(true);
    if (expanded.ok) {
      expect(expanded.startAlias).toBe("m1");
      expect(expanded.endAlias).toBe("m4");
      expect(expanded.coveredEntryIds).toEqual(["e1", "e2", "e3", "e4"]);
      expect(expanded.autoExpandedEnd).toEqual({
        requestedEndAlias: "m2",
        actualEndAlias: "m4",
        includedAliases: ["m3", "m4"],
      });

      const hydrated = {
        version: DCP_SCHEMA_VERSION,
        entryId: "cb_auto",
        blockId: "blk_auto",
        alias: "b1",
        title: "Read files",
        summary: "Read a.ts and b.ts",
        priority: 3,
        depth: 0,
        children: expanded.slots.map((s) =>
          s.kind === "message"
            ? { kind: "message" as const, id: s.entryId }
            : { kind: "block" as const, id: s.blockId },
        ),
        coveredMessageCount: 4,
        estimatedSavedChars: 100,
        createdAt: 1000,
        coveredEntryIds: expanded.coveredEntryIds,
        minMsgIndex: 0,
        maxMsgIndex: 3,
      };
      const successMsg = formatCompressSuccessResponse(
        state,
        hydrated,
        expanded.startAlias,
        expanded.endAlias,
        {
          currentToolCallId: "tc_cur",
          autoExpandedEnd: expanded.autoExpandedEnd,
        },
      );
      expect(successMsg).toContain(
        "Note: Auto-expanded endId m2 -> m4 to include matching toolResult(s) (m3, m4) and keep toolCall/toolResult pairs atomic.",
      );
    }

    expect(validateCompressRange(state, "m1", "m3", opts)).toMatchObject({
      ok: true,
      endAlias: "m4",
    });
    const interrupted = buildRuntimeStateFromBranch([
      ...entries.slice(0, 3),
      makeEntry("stop", { role: "user", content: "do not fold" }),
      ...entries.slice(3),
    ]);
    expect(validateCompressRange(interrupted, "m1", "m2", opts).ok).toBe(false);

    // Backward split on startId is NEVER auto-expanded
    const backward = validateCompressRange(state, "m3", "m5", opts);
    expect(backward.ok).toBe(false);
    if (!backward.ok) {
      expect(backward.alignedSuggestion?.startId).toBe("m2");
      expect(backward.alignedSuggestion?.endId).toBe("m5");
    }

    // Forward split whose toolResult lies inside the active turn is NEVER auto-expanded
    const activeTurnSplitEntries: SessionEntry[] = [
      makeEntry("a1", { role: "user", content: [{ type: "text", text: "go" }] }),
      makeEntry("a2", {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_open", name: "bash", arguments: {} },
          { type: "toolCall", id: "tc_cur2", name: "compress", arguments: {} },
        ],
      }),
      makeEntry("a3", {
        role: "toolResult",
        toolCallId: "tc_open",
        toolName: "bash",
        content: [{ type: "text", text: "out" }],
      }),
    ];
    const activeState = buildRuntimeStateFromBranch(activeTurnSplitEntries, "a3");
    const blocked = validateCompressRange(activeState, "m1", "m2", {
      currentToolCallId: "tc_cur2",
      autoCloseToolPairs: true,
    });
    expect(blocked.ok).toBe(false);
  });

  it("applies percentage-based b-block dominance and avoids dragging b1 into active tail suggestions", () => {
    const entries: SessionEntry[] = [
      makeEntry("e1", { role: "user", content: [{ type: "text", text: "u1" }] }),
      makeEntry("e2", { role: "assistant", content: [{ type: "text", text: "a1" }] }),
      makeEntry("e3", { role: "user", content: [{ type: "text", text: "u2" }] }),
      makeEntry("e4", { role: "assistant", content: [{ type: "text", text: "a2" }] }),
      // Large active tail (~4000 tokens across m5..m6)
      makeEntry("e5", { role: "user", content: [{ type: "text", text: "x".repeat(8_000) }] }),
      makeEntry("e6", { role: "assistant", content: [{ type: "text", text: "y".repeat(8_000) }] }),
      makeEntry("e7", { role: "user", content: [{ type: "text", text: "latest" }] }),
      makeEntry("e8", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      }),
      // Two small blocks (~1500 chars each -> ~750 tokens total vs ~4000 active tokens -> ~16% share)
      makeBlock("cb1", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_1",
        title: "Small 1",
        summary: "s".repeat(1_500),
        priority: 3,
        depth: 0,
        children: [
          { kind: "message", id: "e1" },
          { kind: "message", id: "e2" },
        ],
        coveredMessageCount: 2,
        estimatedSavedChars: 100,
        createdAt: 1000,
      }),
      makeBlock("cb2", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_2",
        title: "Small 2",
        summary: "s".repeat(1_500),
        priority: 3,
        depth: 0,
        children: [
          { kind: "message", id: "e3" },
          { kind: "message", id: "e4" },
        ],
        coveredMessageCount: 2,
        estimatedSavedChars: 100,
        createdAt: 2000,
      }),
    ];
    const state = buildRuntimeStateFromBranch(entries, "cb2");
    const metrics = computeIdSpaceMetrics(state, { currentToolCallId: "tc_cur" });
    expect(metrics.safeTopBlockCount).toBe(2);
    expect(metrics.blockSharePercent).toBeGreaterThan(10);
    expect(metrics.blockSharePercent).toBeLessThan(25);

    // At default 50%, blocks do NOT dominate
    expect(shouldRecommendBlockMerge(metrics, 50)).toBe(false);
    expect(shouldRecommendBlockMerge({ safeTopBlockCount: 2, blockSharePercent: 50 })).toBe(true);
    const highFloor = { currentToolCallId: "tc_cur", minCompressibleTokens: 99_000 };
    expect(renderIdSpaceSnapshot(state, highFloor)).not.toContain("Block merge candidate:");
    expect(generateValidPresets(state, highFloor).some((p) => p.startId === "b1")).toBe(false);
    const defaultSsot = renderIdSpaceSnapshot(state, {
      currentToolCallId: "tc_cur",
      blockMergeDominancePercent: 50,
      minCompressibleTokens: 1_000,
    });
    expect(defaultSsot).not.toContain("Block merge candidate:");
    expect(defaultSsot).toContain("- Compressible before latest user (m7): m5..m6");
    expect(defaultSsot).toContain("- Safe compressible tail: m5..m7");
    expect(defaultSsot).toContain("tok, p:3): Small 1");

    const defaultPresets = generateValidPresets(state, {
      currentToolCallId: "tc_cur",
      blockMergeDominancePercent: 50,
      minCompressibleTokens: 1_000,
    });
    expect(defaultPresets[0]?.startId).toBe("m5");
    expect(defaultPresets[0]?.endId).toBe("m6");

    // At a 10% custom threshold, blocks DO dominate and surface block merge first
    expect(shouldRecommendBlockMerge(metrics, 10)).toBe(true);
    const lowThresholdSsot = renderIdSpaceSnapshot(state, {
      currentToolCallId: "tc_cur",
      blockMergeDominancePercent: 10,
      minCompressibleTokens: 1_000,
    });
    expect(lowThresholdSsot).toContain("- Block merge candidate: b1..b2");
    const lowThresholdPresets = generateValidPresets(state, {
      currentToolCallId: "tc_cur",
      blockMergeDominancePercent: 10,
      minCompressibleTokens: 1_000,
    });
    expect(lowThresholdPresets[0]?.startId).toBe("b1");
    expect(lowThresholdPresets[0]?.endId).toBe("b2");

    // A single block NEVER triggers block merge even if its share is 99%
    expect(shouldRecommendBlockMerge({ safeTopBlockCount: 1, blockSharePercent: 99 })).toBe(false);
  });

  it("omits Top-level blocks when empty, annotates multi-run active volumes, and filters extension user messages", () => {
    const entries: SessionEntry[] = [
      makeEntry("e1", {
        role: "user",
        content: [{ type: "text", text: "human start " + "a".repeat(2_000) }],
      }),
      makeEntry("e2", { role: "assistant", content: [{ type: "text", text: "ok" }] }),
      // Extension-injected user message (should NOT appear as a human User message)
      makeEntry("e3", { role: "user", content: [{ type: "text", text: "[background job done]" }] }),
      {
        type: "custom",
        id: "uo1",
        parentId: "e3",
        timestamp: "2026-12-01T10:01:00.000Z",
        customType: DCP_USER_ORIGIN_CUSTOM_TYPE,
        data: { version: DCP_SCHEMA_VERSION, entryId: "e3", origin: "extension" },
      } as SessionEntry,
      makeEntry("e4", { role: "assistant", content: [{ type: "text", text: "b".repeat(4_000) }] }),
      makeEntry("e5", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      }),
    ];
    const state = buildRuntimeStateFromBranch(entries, "e5");
    expect(state.nonHumanUserEntryIds.has("e3")).toBe(true);

    const ssot = renderIdSpaceSnapshot(state, {
      currentToolCallId: "tc_cur",
      minCompressibleTokens: 1_000,
    });
    expect(ssot).not.toContain("Top-level blocks");
    // Only m1 is a real human user message (m3 is extension-injected)
    expect(ssot).toContain("- User messages: m1");
    expect(ssot).not.toContain("m3 (latest");
    expect(ssot).toContain("- Safe compressible tail: m1..m4");
    expect(ssot).toContain("closed at m4)");
  });
});

describe("range kernel: interleaved batches, safe tail and branch rebuilds", () => {
  const batch = (): SessionEntry[] => [
    makeEntry("e1", { role: "user", content: [{ type: "text", text: "go" }] }),
    makeEntry("e2", {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tcA", name: "read", arguments: {} },
        { type: "toolCall", id: "tcB", name: "read", arguments: {} },
        { type: "toolCall", id: "tcC", name: "read", arguments: {} },
      ],
    }),
    makeEntry("e3", {
      role: "toolResult",
      toolCallId: "tcB",
      toolName: "read",
      content: [{ type: "text", text: "b" }],
    }),
    makeEntry("e4", {
      role: "toolResult",
      toolCallId: "tcC",
      toolName: "read",
      content: [{ type: "text", text: "c" }],
    }),
    makeEntry("e5", {
      role: "toolResult",
      toolCallId: "tcA",
      toolName: "read",
      content: [{ type: "text", text: "a" }],
    }),
    makeEntry("e6", { role: "user", content: [{ type: "text", text: "next" }] }),
  ];
  const executing = () =>
    makeEntry("e7", {
      role: "assistant",
      content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
    });

  it("keeps a reversed result batch atomic and only absorbs matching results", () => {
    const state = buildRuntimeStateFromBranch([...batch(), executing()], "e7");
    const opts = { currentToolCallId: "tc_cur", autoCloseToolPairs: true };

    // m3 is a result of the m2 batch: absorption alone can never fix the start.
    const backward = validateCompressRange(state, "m3", "m4", opts);
    expect(backward.ok).toBe(false);
    if (!backward.ok) {
      expect(backward.alignedSuggestion).toMatchObject({ startId: "m2", endId: "m5" });
    }

    // m2..m5 is the only closed range, and every absorbed slot belongs to m2's batch.
    const forward = validateCompressRange(state, "m2", "m2", opts);
    expect(forward).toMatchObject({
      ok: true,
      startAlias: "m2",
      endAlias: "m5",
      autoExpandedEnd: {
        requestedEndAlias: "m2",
        actualEndAlias: "m5",
        includedAliases: ["m3", "m4", "m5"],
      },
    });
    expect(validateCompressRange(state, "m2", "m5", opts).ok).toBe(true);
  });

  it("ignores enclosing pairs when closing an inner batch", () => {
    const entries = batch();
    entries.unshift(
      makeEntry("outer", {
        role: "assistant",
        content: [{ type: "toolCall", id: "outer", name: "read", arguments: {} }],
      }),
    );
    entries.push(makeEntry("late", { role: "toolResult", toolCallId: "outer", content: [] }));
    const state = buildRuntimeStateFromBranch(entries, "late");
    expect(validateCompressRange(state, "m3", "m3", { autoCloseToolPairs: true })).toMatchObject({
      ok: true,
      startAlias: "m3",
      endAlias: "m6",
    });
  });

  it("stops the safe tail before a pair that crosses the executing turn", () => {
    const state = buildRuntimeStateFromBranch(
      [
        makeEntry("a1", { role: "user", content: [{ type: "text", text: "go" }] }),
        makeEntry("a2", {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc_open", name: "bash", arguments: {} }],
        }),
        makeEntry("a3", {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
        }),
        makeEntry("a4", {
          role: "toolResult",
          toolCallId: "tc_open",
          toolName: "bash",
          content: [{ type: "text", text: "late" }],
        }),
      ],
      "a4",
    );

    // m2's result arrives after the executing turn, so the tail closes at m1.
    const ssot = renderIdSpaceSnapshot(state, { currentToolCallId: "tc_cur" });
    expect(ssot).toContain("- Safe compressible tail: m1 (~");
    expect(ssot).toContain("closed at m1)");

    const crossing = validateCompressRange(state, "m1", "m2", {
      currentToolCallId: "tc_cur",
      autoCloseToolPairs: true,
    });
    expect(crossing.ok).toBe(false);
  });

  it("rebuilds pairing per branch snapshot after an undo", () => {
    const entries = [...batch(), executing()];
    const before = buildRuntimeStateFromBranch(entries, "e7");
    const opts = { currentToolCallId: "tc_cur", autoCloseToolPairs: true };
    expect(validateCompressRange(before, "m1", "m2", opts).ok).toBe(true);

    // Rewind past tcA’s result: only tcB and tcC are still on this branch.
    const rewound = buildRuntimeStateFromBranch(entries.slice(0, 4), "e4");
    const result = validateCompressRange(rewound, "m1", "m2", { autoCloseToolPairs: true });
    expect(result).toMatchObject({ ok: true, endAlias: "m4" });
    expect(result.ok && result.autoExpandedEnd?.includedAliases).toEqual(["m3", "m4"]);
  });
});
