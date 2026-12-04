import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildRuntimeStateFromBranch } from "../src/tree-store.ts";
import { DCP_CUSTOM_TYPE, DCP_SCHEMA_VERSION, type DcpBlockRecord } from "../src/types.ts";
import { normalizeAlias, validateCompressRange } from "../src/validator.ts";
import {
  computeIdSpaceMetrics,
  formatCompactTimeline,
  formatCompressErrorResponse,
  generateValidPresets,
  renderIdSpaceSnapshot,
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
    const state = buildRuntimeStateFromBranch([
      makeEntry("a", { role: "user", content: "history" }),
      makeEntry("b", { role: "assistant", content: [{ type: "toolCall", name: "codemode", id: "p" }] }),
      makeEntry("c", { role: "toolResult", toolName: "codemode", toolCallId: "p", content: [] }),
    ], "c");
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
        })
      );
    }
    entries.push(
      makeEntry("e11", {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_cur", name: "compress", arguments: {} }],
      })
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
      })
    );

    const state = buildRuntimeStateFromBranch(entries, "cb2");
    expect(formatCompactTimeline(state.timelineSlots)).toBe("[b1] -> [b2] -> [m5..m11]");

    const opts = { currentToolCallId: "tc_cur" };
    const presets = generateValidPresets(state, opts);
    expect(presets.length).toBeGreaterThanOrEqual(3);

    // Every single generated preset MUST pass validateCompressRange 100%
    for (const preset of presets) {
      const check = validateCompressRange(state, preset.startId, preset.endId, opts);
      expect(check.ok, `Preset ${preset.label} (${preset.startId}..${preset.endId}) should be valid`).toBe(
        true
      );
    }

    const ssot = renderIdSpaceSnapshot(state, opts);
    expect(ssot).toContain("Timeline: [b1] -> [b2] -> [m5..m11]");
    expect(ssot).toContain("- Latest user message: m9");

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
    expect(ssot).toContain("- Latest user message: m3");
    expect(ssot).toContain("- Compressible before latest user msg: m2");
  });
});
