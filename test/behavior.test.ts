import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { assistantMsg, msg, textOf, toolResultMsg, userMsg } from "./helpers.ts";
import { DEFAULT_PI_DCP_CONFIG } from "../src/config.ts";
import {
  computeIdSpaceMetrics,
  formatCompactTimeline,
  formatCompressErrorResponse,
  generateValidPresets,
  renderIdSpaceSnapshot,
} from "../src/id-space.ts";
import {
  advanceWatermark,
  evaluateContextPressure,
  IDLE_WATERMARK,
  resolveContextLimits,
} from "../src/nudges.ts";
import { projectContextMessages } from "../src/projector.ts";
import { enrichSessionSearchResult } from "../src/recall-enricher.ts";
import { buildRuntimeStateFromBranch } from "../src/tree-store.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type DcpChildRef,
  type DcpRuntimeState,
  type IncomingSessionSearchDetails,
  type PiDcpConfig,
} from "../src/types.ts";
import { normalizeAlias, validateCompressRange } from "../src/validator.ts";

/**
 * Frozen external behavior for the dedup/refactor pass.
 *
 * Every fixture is rebuilt through the real branch loader (`buildRuntimeStateFromBranch`),
 * so these tests stay independent of internal state shape and only observe what the
 * extension exposes: verdicts, rendered ID space, projected messages, pressure and recall.
 */

const ENTRY_TIMESTAMP = "2026-12-01T10:00:00.000Z";

function messageEntry(
  id: string,
  message: AgentMessage,
  parentId: string | null = null,
): SessionEntry {
  return { type: "message", id, parentId, timestamp: ENTRY_TIMESTAMP, message };
}

function userEntry(id: string, text: string, parentId: string | null = null): SessionEntry {
  return messageEntry(id, userMsg(text), parentId);
}

function assistantEntry(id: string, text: string, parentId: string | null = null): SessionEntry {
  return messageEntry(id, assistantMsg(text), parentId);
}

function toolCallEntry(
  id: string,
  calls: Array<{ id: string; name?: string }>,
  parentId: string | null = null,
): SessionEntry {
  const message = msg({
    role: "assistant",
    content: calls.map((call) => ({
      type: "toolCall",
      id: call.id,
      name: call.name ?? "bash",
      arguments: { command: call.id },
    })),
  });
  return messageEntry(id, message, parentId);
}

function toolResultEntry(
  id: string,
  toolCallId: string,
  text: string,
  parentId: string | null = null,
): SessionEntry {
  return messageEntry(id, toolResultMsg({ toolCallId, toolName: "bash", text }), parentId);
}

interface BlockFixture {
  blockId: string;
  title: string;
  summary: string;
  children: DcpChildRef[];
  priority?: number;
  depth?: number;
  coveredMessageCount?: number;
}

function messageRefs(...ids: string[]): DcpChildRef[] {
  return ids.map((id) => ({ kind: "message", id }));
}

function blockEntry(id: string, block: BlockFixture, parentId: string | null = null): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: ENTRY_TIMESTAMP,
    customType: DCP_CUSTOM_TYPE,
    data: {
      version: 1,
      blockId: block.blockId,
      title: block.title,
      summary: block.summary,
      priority: block.priority ?? 3,
      depth: block.depth ?? 0,
      children: block.children,
      coveredMessageCount: block.coveredMessageCount ?? block.children.length,
      estimatedSavedChars: 100,
      createdAt: 1000,
    },
  };
}

function stateOf(entries: SessionEntry[]): DcpRuntimeState {
  return buildRuntimeStateFromBranch(entries, entries.at(-1)?.id ?? null);
}

/** Collapses one validation result into a stable, comparable code. */
function verdictOf(result: ReturnType<typeof validateCompressRange>): string {
  if (result.ok) return "ok";
  const [first = ""] = result.errors;
  if (first.startsWith("Reversed range")) return "reversed";
  if (first.startsWith("Degenerate range")) return "degenerate";
  if (first.includes("already covered")) return "covered";
  if (first.includes("has already been subsumed")) return "subsumed";
  if (first.includes("unknown/hallucinated")) return "unknown";
  if (first.includes("matching toolResult")) return "open-call";
  if (first.includes("initiating assistant toolCall")) return "orphan-result";
  return `unclassified: ${first}`;
}

/** Every (start, end) pair of a short history, one row per start alias. */
function verdictGrid(state: DcpRuntimeState): string[] {
  const aliases = state.orderedMessages.map((node) => node.alias);
  return aliases.map((startAlias) =>
    aliases
      .map((endAlias) => verdictOf(validateCompressRange(state, startAlias, endAlias)))
      .join(" "),
  );
}

function outcome(state: DcpRuntimeState, startId: string, endId: string) {
  const result = validateCompressRange(state, startId, endId);
  return result.ok ? { ok: true } : { ok: false, errors: result.errors };
}

describe("behavior: short-history range enumeration", () => {
  it("accepts exactly the ranges that keep a complete toolCall/toolResult pair whole", () => {
    const state = stateOf([
      userEntry("e1", "u1"),
      toolCallEntry("e2", [{ id: "tc1" }]),
      toolResultEntry("e3", "tc1", "ok"),
      userEntry("e4", "u2"),
    ]);

    // timeline: [m1] [m2 call tc1] [m3 result tc1] [m4]
    expect(verdictGrid(state)).toEqual([
      "ok open-call ok ok",
      "reversed open-call ok ok",
      "reversed reversed orphan-result orphan-result",
      "reversed reversed reversed ok",
    ]);
  });

  it("treats interleaved results (same assistant batch, reversed order) the same way", () => {
    const state = stateOf([
      userEntry("e1", "u1"),
      toolCallEntry("e2", [{ id: "tcA" }, { id: "tcB" }]),
      toolResultEntry("e3", "tcB", "B done"),
      toolResultEntry("e4", "tcA", "A done"),
      userEntry("e5", "u2"),
    ]);

    // Closing the batch needs m2..m4; m2..m3 still tears call A off its result.
    expect(verdictGrid(state)).toEqual([
      "ok open-call open-call ok ok",
      "reversed open-call open-call ok ok",
      "reversed reversed orphan-result orphan-result orphan-result",
      "reversed reversed reversed orphan-result orphan-result",
      "reversed reversed reversed reversed ok",
    ]);
  });

  it("never blocks on missing pairs: a call without result and a result without call both pass", () => {
    const state = stateOf([
      userEntry("e1", "u1"),
      toolCallEntry("e2", [{ id: "tcNeverResolved" }]),
      toolResultEntry("e3", "tcOrphan", "no initiator on this branch"),
      userEntry("e4", "u2"),
    ]);

    expect(verdictGrid(state)).toEqual([
      "ok ok ok ok",
      "reversed ok ok ok",
      "reversed reversed ok ok",
      "reversed reversed reversed ok",
    ]);
  });
});

describe("behavior: range validation rules", () => {
  it("normalizes the tolerated alias spellings to one canonical id", () => {
    expect(["@m0012@", "#b01", "m12:3", " M5 ", "#B7"].map(normalizeAlias)).toEqual([
      "m12",
      "b1",
      "m12",
      "m5",
      "b7",
    ]);
  });

  it("reports unknown, covered, subsumed and reversed ranges with stable messages", () => {
    const covered = stateOf([
      userEntry("e1", "u1"),
      assistantEntry("e2", "a1"),
      userEntry("e3", "u2"),
      blockEntry("cb1", {
        blockId: "blk_1",
        title: "Task 1",
        summary: "S1",
        children: messageRefs("e1", "e2"),
        priority: 2,
      }),
    ]);
    // timeline: [b1] [m3]
    expect(outcome(covered, "m9", "m3")).toEqual({
      ok: false,
      errors: ['"m9" (normalized: "m9") is an unknown/hallucinated ID in current branch'],
    });
    expect(outcome(covered, "m1", "m3")).toEqual({
      ok: false,
      errors: ['"m1" is already covered by top-level block #b1'],
    });
    expect(outcome(covered, "#b9", "m3")).toEqual({
      ok: false,
      errors: ['"#b9" (normalized: "b9") is an unknown/hallucinated block ID in current branch'],
    });

    const nested = stateOf([
      userEntry("e1", "u1"),
      assistantEntry("e2", "a1"),
      userEntry("e3", "u2"),
      blockEntry("cb1", {
        blockId: "blk_1",
        title: "Task 1",
        summary: "S1",
        children: messageRefs("e1", "e2"),
      }),
      blockEntry("cb2", {
        blockId: "blk_2",
        title: "Milestone",
        summary: "S2",
        children: [{ kind: "block", id: "blk_1" }],
        depth: 1,
        coveredMessageCount: 2,
      }),
    ]);
    expect(outcome(nested, "b1", "m3")).toEqual({
      ok: false,
      errors: ['"b1" has already been subsumed by top-level ancestor block #b2'],
    });

    const plain = stateOf([
      userEntry("e1", "u1"),
      assistantEntry("e2", "a1"),
      userEntry("e3", "u2"),
    ]);
    expect(outcome(plain, "m3", "m1")).toEqual({
      ok: false,
      errors: ['Reversed range: startId "m3" appears after endId "m1" in timeline order'],
    });
  });

  it("rejects re-wrapping a single top-level block and anything touching the executing compress turn", () => {
    const withBlock = stateOf([
      userEntry("e1", "u1"),
      assistantEntry("e2", "a1"),
      userEntry("e3", "u2"),
      blockEntry("cb1", {
        blockId: "blk_1",
        title: "Task 1",
        summary: "S1",
        children: messageRefs("e1", "e2"),
      }),
    ]);
    expect(outcome(withBlock, "b1", "b1")).toEqual({
      ok: false,
      errors: [
        'Degenerate range: "b1" is already a single top-level block; include at least one additional block or active message to merge',
      ],
    });

    const executing = stateOf([
      userEntry("e1", "u1"),
      assistantEntry("e2", "a1"),
      userEntry("e3", "u2"),
      toolCallEntry("e4", [{ id: "tcCompress", name: "compress" }]),
    ]);
    expect(outcome(executing, "m3", "m4")).toEqual({
      ok: false,
      errors: [
        'Cannot compress the currently executing compress turn (range "m3..m4" overlaps active turn starting at slot m4)',
      ],
    });
  });

  it("auto-closes a torn end past matching results and reports what it absorbed", () => {
    const state = stateOf([
      userEntry("e1", "u1"),
      toolCallEntry("e2", [{ id: "tc1" }, { id: "tc2" }]),
      toolResultEntry("e3", "tc1", "first"),
      toolResultEntry("e4", "tc2", "second"),
      userEntry("e5", "u2"),
    ]);

    expect(outcome(state, "m1", "m2").ok).toBe(false);

    const closed = validateCompressRange(state, "m1", "m2", { autoCloseToolPairs: true });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.endAlias).toBe("m4");
    expect(closed.autoExpandedEnd).toEqual({
      requestedEndAlias: "m2",
      actualEndAlias: "m4",
      includedAliases: ["m3", "m4"],
    });
    expect(closed.coveredEntryIds).toEqual(["e1", "e2", "e3", "e4"]);
  });
});

describe("behavior: id space", () => {
  /** b1 (m1..m2), b2 (m3..m4), then m5 and m6 still active. */
  function idSpaceState(): DcpRuntimeState {
    return stateOf([
      userEntry("e1", "Investigate login hang"),
      assistantEntry("e2", "Root cause found"),
      userEntry("e3", "Write the regression test"),
      assistantEntry("e4", "Test written and green"),
      blockEntry("cb1", {
        blockId: "blk_1",
        title: "Login hang root cause",
        summary: "Lock ordering bug in auth/session.ts",
        children: messageRefs("e1", "e2"),
        priority: 2,
      }),
      blockEntry("cb2", {
        blockId: "blk_2",
        title: "Regression test",
        summary: "Covers the lock order; passes",
        children: messageRefs("e3", "e4"),
      }),
      userEntry("e5", "Now polish the changelog"),
      assistantEntry("e6", "Updating CHANGELOG.md"),
    ]);
  }

  it("measures only the safe prefix and counts block summaries at 4 chars per token", () => {
    const state = idSpaceState();
    const { blockSharePercent, ...counts } = computeIdSpaceMetrics(state);

    // b1 = 21 + 36 + 64 chars, b2 = 15 + 29 + 64 chars -> 229 chars -> 58 tokens.
    // Active m5 (24 chars) + m6 (21 chars) = 45 chars -> 12 tokens.
    expect(counts).toEqual({
      topBlockCount: 2,
      safeTopBlockCount: 2,
      safeTopBlockChars: 229,
      safeTopBlockTokens: 58,
      activeMessageCount: 2,
      activeTotalChars: 45,
      activeEstimatedTokens: 12,
      compressibleActiveCount: 2,
      compressibleActiveChars: 45,
      compressibleActiveTokens: 12,
    });
    expect(Math.round(blockSharePercent)).toBe(83);
    expect(formatCompactTimeline(state.timelineSlots)).toBe("[b1] -> [b2] -> [m5..m6]");
  });

  it("renders one deterministic snapshot with the merge candidate and the safe tail", () => {
    expect(renderIdSpaceSnapshot(idSpaceState())).toBe(
      [
        "--- Valid ID Space (SSOT) ---",
        "Timeline: [b1] -> [b2] -> [m5..m6]",
        "Top-level blocks (2, ~58 tokens, 83% of compressible):",
        "- b1 (depth:0, 2 msgs, ~31 tok, p:2): Login hang root cause",
        "- b2 (depth:0, 2 msgs, ~27 tok, p:3): Regression test",
        "- Block merge candidate: b1..b2 (83% of compressible context)",
        "Active uncompressed ranges: m5..m6 (2 msgs, ~12 tokens)",
        "- User messages: m5",
        "- Compressible before latest user (m5): b1..b2 (~58 tokens)",
        "- Safe compressible tail: m5..m6 (~12 tokens, closed at m6)",
      ].join("\n"),
    );
  });

  it("offers only presets that re-validate, block merge first when blocks dominate", () => {
    const state = idSpaceState();

    for (const preset of generateValidPresets(state)) {
      expect(validateCompressRange(state, preset.startId, preset.endId).ok).toBe(true);
    }

    const retryLines = formatCompressErrorResponse(state, ['startId "m9" is not on this branch'])
      .split("\n")
      .filter((line) => line.startsWith("[DCP Error]") || line.includes("startId="));
    expect(retryLines).toEqual([
      '[DCP Error] Invalid range: startId "m9" is not on this branch.',
      '1. [Merge existing blocks only] startId="b1", endId="b2" (condenses 2 blocks (~58 tokens, 83%) -> depth:1)',
      '2. [Uncompressed up to safe tail] startId="m5", endId="m6" (2 active msg(s), ~12 tokens)',
    ]);
  });
});

describe("behavior: shared timeline", () => {
  it("does not hide intervening messages or suggest compression for a split block", () => {
    const messages = [userMsg("one"), assistantMsg("keep this"), userMsg("three")];
    const state = stateOf([
      ...messages.map((message, i) => messageEntry(`e${i + 1}`, message)),
      blockEntry("cb", {
        blockId: "split",
        title: "Damaged block",
        summary: "Not a contiguous interval",
        children: messageRefs("e1", "e3"),
      }),
    ]);
    expect(projectContextMessages(messages, state, DEFAULT_PI_DCP_CONFIG)).toEqual(messages);
    expect(validateCompressRange(state, "b1", "m2").ok).toBe(false);
    expect(generateValidPresets(state)).toEqual([]);
    expect(computeIdSpaceMetrics(state).compressibleActiveCount).toBe(0);
  });

  it("closes over all results of a call and counts a repeated child only once", () => {
    const state = stateOf([
      userEntry("e1", "before"),
      toolCallEntry("e2", [{ id: "job" }]),
      toolResultEntry("e3", "job", "partial"),
      toolResultEntry("e4", "job", "done"),
      blockEntry("cb", {
        blockId: "first",
        title: "Earlier turn",
        summary: "Duplicate child",
        children: messageRefs("e1", "e1"),
      }),
    ]);
    expect(validateCompressRange(state, "b1", "m3").ok).toBe(false);
    expect(validateCompressRange(state, "b1", "m2", { autoCloseToolPairs: true })).toMatchObject({
      ok: true,
      endAlias: "m4",
      coveredEntryIds: ["e1", "e2", "e3", "e4"],
      autoExpandedEnd: { includedAliases: ["m3", "m4"] },
    });
  });
});

describe("behavior: projection", () => {
  it("folds blocks, merges them with the following user turn, and tags only active messages", () => {
    const messages = [
      userMsg("Plan the refactor"),
      assistantMsg("Reading src/projector.ts"),
      userMsg("Continue"),
      assistantMsg("Fold complete"),
    ];
    const entries = [
      ...messages.map((message, index) => messageEntry(`e${index + 1}`, message)),
      blockEntry("cb1", {
        blockId: "blk_1",
        title: "Planning",
        summary: "Plan drafted",
        children: messageRefs("e1", "e2"),
        priority: 2,
      }),
    ];
    const state = stateOf(entries);

    const before = JSON.stringify(messages);
    const projected = projectContextMessages(messages, state, DEFAULT_PI_DCP_CONFIG);

    expect(JSON.stringify(messages)).toBe(before);
    expect(projected.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(textOf(projected[0])).toBe(
      "[DCP Block #b1 | depth:0 | priority:2 | covers 2 msgs | Planning]\nPlan drafted\n\n---\n\nContinue\n@m3@",
    );
    expect(textOf(projected[1])).toBe("Fold complete\n@m4@");
  });

  it("keeps already-projected messages byte-identical when the branch grows", () => {
    const messages = [userMsg("one"), assistantMsg("two")];
    const entries = messages.map((message, index) => messageEntry(`e${index + 1}`, message));
    const early = projectContextMessages(messages, stateOf(entries), DEFAULT_PI_DCP_CONFIG);

    const grown = [...messages, userMsg("three")];
    const grownEntries = grown.map((message, index) => messageEntry(`e${index + 1}`, message));
    const later = projectContextMessages(grown, stateOf(grownEntries), DEFAULT_PI_DCP_CONFIG);

    expect(later.slice(0, early.length)).toEqual(early);
  });

  it("does not list pi-dcp user-origin records as a human user message", () => {
    const entries: SessionEntry[] = [
      userEntry("e1", "real question"),
      assistantEntry("e2", "answer"),
      {
        type: "custom",
        id: "uo1",
        parentId: "e2",
        timestamp: ENTRY_TIMESTAMP,
        customType: DCP_USER_ORIGIN_CUSTOM_TYPE,
        data: { entryId: "e3", sessionId: "s1", timestamp: 0 },
      },
      messageEntry("e3", userMsg("injected extension input")),
    ];

    // The injected user turn is projected like any active message; it only stops counting
    // as a human turn for pressure, pruning and the snapshot's user list.
    const snapshot = renderIdSpaceSnapshot(stateOf(entries));
    expect(snapshot).toContain("User messages: m1");
    expect(snapshot).not.toContain("User messages: m1\n- User messages: m3");
  });
});

describe("behavior: context pressure", () => {
  function testConfig(overrides: TestConfigOverrides = {}): PiDcpConfig {
    return {
      ...DEFAULT_PI_DCP_CONFIG,
      ...overrides,
      contextLimits: { ...DEFAULT_PI_DCP_CONFIG.contextLimits, ...overrides.contextLimits },
    };
  }

  it("resolves the tighter of absolute and percentage thresholds", () => {
    const window = { tokens: 0, contextWindow: 128_000, percent: null };
    expect(resolveContextLimits(DEFAULT_PI_DCP_CONFIG.contextLimits, window)).toEqual({
      min: 64_000,
      max: 102_400,
    });
  });

  it("stays silent below the soft target and escalates only on growth or critical usage", () => {
    const state = stateOf([
      userEntry("e1", "u".repeat(2_000)),
      assistantEntry("e2", "a".repeat(2_000)),
    ]);
    const limits = testConfig().contextLimits;
    let watermark = IDLE_WATERMARK;
    const usage = (tokens: number) => ({ tokens, contextWindow: 200_000, percent: null });

    expect(evaluateContextPressure(limits, state, usage(50_000), watermark, 0).level).toBe("none");

    const first = evaluateContextPressure(limits, state, usage(110_000), watermark, 0);
    expect(first.level).toBe("soft");
    expect(first.triggerKind).toBe("soft");
    expect(first.resolvedMin).toBe(100_000);
    expect(first.resolvedMax).toBe(160_000);

    watermark = advanceWatermark(watermark, usage(110_000), first.metrics.topBlockCount, 0);
    expect(evaluateContextPressure(limits, state, usage(110_000), watermark, 0).level).toBe("none");

    // nudgeStepTokens = 25_000 measured from the recorded watermark.
    expect(evaluateContextPressure(limits, state, usage(135_000), watermark, 0).level).toBe("soft");
    expect(evaluateContextPressure(limits, state, usage(165_000), watermark, 0).level).toBe(
      "critical",
    );
  });

  it.each([
    { enabled: false, tokens: 185_000 },
    { enabled: true, tokens: -1 },
    { enabled: true, tokens: null },
    { enabled: true, tokens: Infinity },
  ])(
    "reports usage without triggering when enabled=$enabled and tokens=$tokens",
    ({ enabled, tokens }) => {
      const limits = testConfig({ contextLimits: { enabled } }).contextLimits;
      const usage = { tokens, contextWindow: 200_000, percent: 92.5 };
      const result = evaluateContextPressure(limits, stateOf([]), usage, IDLE_WATERMARK, 20);
      expect(result).toMatchObject({
        level: "none",
        triggerKind: "none",
        rawTokens: tokens ?? 0,
        effectiveTokensForMax: tokens ?? 0,
        usagePercent: usage.percent,
        resolvedMin: undefined,
        resolvedMax: undefined,
        gatedByLowYield: false,
      });
    },
  );

  it("gates a nudge when the safe prefix holds nothing worth compressing", () => {
    const state = stateOf([
      userEntry("e1", "u".repeat(750)),
      assistantEntry("e2", "a".repeat(750)),
    ]);
    const evaluation = evaluateContextPressure(
      testConfig().contextLimits,
      state,
      { tokens: 165_000, contextWindow: 200_000, percent: null },
      IDLE_WATERMARK,
      0,
    );

    expect(evaluation.level).toBe("none");
    expect(evaluation.gatedByLowYield).toBe(true);
    expect(evaluation.metrics.compressibleActiveTokens).toBe(375);
  });

  it("subtracts active summaries from the max check only while summaryBuffer is on", () => {
    const state = stateOf([
      userEntry("e1", "a".repeat(4_000)),
      assistantEntry("e2", "b".repeat(4_000)),
      blockEntry("cb1", {
        blockId: "blk_1",
        title: "One",
        summary: "s".repeat(4_000),
        children: messageRefs("e1"),
      }),
      blockEntry("cb2", {
        blockId: "blk_2",
        title: "Two",
        summary: "s".repeat(4_000),
        children: messageRefs("e2"),
      }),
    ]);
    const usage = { tokens: 160_500, contextWindow: 200_000, percent: null };
    const buffered = testConfig().contextLimits;
    const unbuffered = testConfig({ contextLimits: { summaryBuffer: false } }).contextLimits;

    expect(evaluateContextPressure(buffered, state, usage, IDLE_WATERMARK, 0)).toMatchObject({
      level: "soft",
      effectiveTokensForMax: 158_466,
    });
    expect(evaluateContextPressure(unbuffered, state, usage, IDLE_WATERMARK, 0).level).toBe(
      "critical",
    );
  });
});

describe("behavior: recall enrichment", () => {
  function recallState(): DcpRuntimeState {
    return stateOf([
      userEntry("e1", "Debug TokenRefreshTimeout"),
      toolResultEntry("e2", "tc1", "Error: TokenRefreshTimeout at src/auth/refresh.ts:88"),
      blockEntry("cb1", {
        blockId: "blk_recall",
        title: "Auth refresh debugging",
        summary: "Found TokenRefreshTimeout in refresh.ts:88",
        children: messageRefs("e1", "e2"),
        priority: 2,
      }),
      userEntry("e3", "Active follow-up on TokenRefreshTimeout"),
    ]);
  }

  function hit(entryId: string, role: "user" | "toolResult" | "assistant", snippet: string) {
    return {
      sessionId: "sess-1",
      entryId,
      isCurrentSession: true,
      branchStatus: "active_branch" as const,
      role,
      timestamp: Date.parse(ENTRY_TIMESTAMP),
      snippet,
      fullTextLength: snippet.length,
    };
  }

  it("expands a folded leaf block once, keeps the ancestor path and annotates active hits", () => {
    const details: IncomingSessionSearchDetails = {
      schema: "pi-session-search/v1",
      query: "TokenRefreshTimeout",
      isRegex: false,
      scope: "current_session",
      totalMatches: 3,
      hits: [
        hit("e1", "user", "Debug TokenRefreshTimeout"),
        hit("e2", "toolResult", "Error: TokenRefreshTimeout at src/auth/refresh.ts:88"),
        hit("e3", "user", "Active follow-up on TokenRefreshTimeout"),
      ],
    };

    const result = enrichSessionSearchResult(details, recallState(), {
      maxInlineChars: 20_000,
      overflowSnippetRadius: 1_500,
      tempFileRetentionDays: 7,
    });

    expect(result.expandedBlockIds).toEqual(["blk_recall"]);
    expect(result.overflowFiles).toEqual([]);
    expect(result.enrichedText.split("\n")[0]).toBe(
      '[session_search + DCP Recall] query="TokenRefreshTimeout" scope=current_session (3/3 hits)',
    );
    // Two hits inside #b1 share one expansion; the third hit stays active.
    expect(result.enrichedText.match(/=== Leaf Block #b1/g)).toHaveLength(1);
    expect(result.enrichedText).toContain("Ancestor Summary Path: #b1 (top-level/leaf)");
    expect(result.enrichedText).toContain("- #b1 [depth:0, 2 msgs] Auth refresh debugging");
    expect(result.enrichedText).toContain("[active uncompressed | @m3@ | user | entry: e3");
    expect(result.enrichedText.match(/<<< HIT >>>/g)).toHaveLength(2);
  });

  it("warns instead of implying absence when a cross-session scan was incomplete", () => {
    const result = enrichSessionSearchResult(
      {
        schema: "pi-session-search/v1",
        query: "nothing-here",
        isRegex: false,
        scope: "all_sessions",
        totalMatches: 0,
        hits: [],
        indexedFiles: 2,
        totalHistoricalFiles: 5,
        unindexedFiles: 3,
      },
      recallState(),
      DEFAULT_PI_DCP_CONFIG.recall,
    );

    expect(result.enrichedText).toContain(
      "[Search incomplete] Indexed 2/5 historical session(s) (3 not yet indexed).",
    );
    expect(result.enrichedText).toContain("do not assume the item does not exist");
  });
});

type TestConfigOverrides = Partial<Omit<PiDcpConfig, "contextLimits">> & {
  contextLimits?: Partial<PiDcpConfig["contextLimits"]>;
};
