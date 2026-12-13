import { describe, expect, it } from "vitest";
import { DcpSession } from "../src/session.ts";
import { project } from "../src/projection.ts";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy } from "../src/config.ts";
import type { SessionEntry, ExtensionContext, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { msg } from "./helpers.ts";
import {
  ancestors,
  buildRuntimeStateFromBranch,
  messagesOf,
  topLevel,
  type DcpRuntimeState,
  type HydratedDcpBlock,
} from "../src/history.ts";
const getTopLevelBlocks = (s: DcpRuntimeState) => s.timelineSlots.filter((x) => x.kind === "block");
import {
  canonicalJson,
  computeMessageTextLength,
  isStandardAgentMessage,
  toolCalls,
  withAppendedText,
  withContent,
  withPrependedText,
} from "../src/messages.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type DcpBlockRecord,
  type DcpChildRef,
  type DcpNudgeEventV1,
} from "../src/protocol.ts";

const TS = "2026-12-01T10:00:00.000Z";

function msgEntry(
  id: string,
  role: "user" | "assistant" | "toolResult",
  text: string,
  parentId: string | null = null,
  extra: Record<string, unknown> = {},
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: TS,
    message: msg({
      role,
      content: [{ type: "text", text }],
      timestamp: Date.parse(TS),
      ...extra,
    }),
  };
}

function blockEntry(
  id: string,
  record: DcpBlockRecord,
  parentId: string | null = null,
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: TS,
    customType: DCP_CUSTOM_TYPE,
    data: record,
  };
}

function blockRecord(
  blockId: string,
  children: DcpChildRef[],
  overrides: Partial<DcpBlockRecord> = {},
): DcpBlockRecord {
  return {
    version: DCP_SCHEMA_VERSION,
    blockId,
    title: `Block ${blockId}`,
    summary: `Summary ${blockId}`,
    priority: 3,
    depth: 0,
    children,
    coveredMessageCount: children.filter((child) => child.kind === "message").length,
    estimatedSavedChars: 10,
    createdAt: 1,
    ...overrides,
  };
}

const m = (id: string): DcpChildRef => ({ kind: "message", id });
const b = (id: string): DcpChildRef => ({ kind: "block", id });

function nudgeEntry(id: string, event: DcpNudgeEventV1): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: TS,
    customType: DCP_NUDGE_CUSTOM_TYPE,
    data: event,
  };
}

function nudge(overrides: Partial<DcpNudgeEventV1> = {}): DcpNudgeEventV1 {
  return {
    version: 1,
    eventId: "ev",
    source: "pi-dcp",
    kind: "context-pressure",
    trigger: "soft",
    afterEntryId: "e1",
    requestKey: "rk",
    text: "<dcp-system-reminder>pressure</dcp-system-reminder>",
    createdAt: 1,
    deliveryStrategy: "user-event",
    ...overrides,
  };
}

function userOriginEntry(id: string, entryId: string): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: TS,
    customType: DCP_USER_ORIGIN_CUSTOM_TYPE,
    data: { version: 1, entryId, origin: "extension" },
  };
}

function contextEditEntry(
  id: string,
  targetId: string,
  replacement: { content: string } | null,
): SessionEntry {
  return {
    type: "context_edit",
    id,
    parentId: null,
    timestamp: TS,
    targetId,
    replacement,
  } as SessionEntry;
}

function assistantWithUsage(id: string, totalTokens: number): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: TS,
    message: msg({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage: { totalTokens },
      timestamp: Date.parse(TS),
    }),
  };
}

function blockOf(state: DcpRuntimeState, alias: string): HydratedDcpBlock {
  const node = state.byAlias.get(alias);
  if (!node || node.kind !== "block") throw new Error(`missing block ${alias}`);
  return node;
}

describe("history: monotonic aliasing, hierarchical DAG & branch rewind", () => {
  it("preserves monotonic mN numbering after compressing m1..m5 into b1", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "user", "msg 1"),
      msgEntry("e2", "assistant", "msg 2"),
      msgEntry("e3", "user", "msg 3"),
      msgEntry("e4", "assistant", "msg 4"),
      msgEntry("e5", "user", "msg 5"),
      blockEntry("cb1", blockRecord("blk_1", ["e1", "e2", "e3", "e4", "e5"].map(m))),
      msgEntry("e6", "assistant", "msg 6 after compression"),
    ];

    const state = buildRuntimeStateFromBranch(entries, "e6");

    // m1..m5 retain their original aliases; new message is strictly m6 (never reset to m1)
    expect(state.byEntryId.get("e1")?.alias).toBe("m1");
    expect(state.byEntryId.get("e5")?.alias).toBe("m5");
    expect(state.byEntryId.get("e6")?.alias).toBe("m6");
    expect(state.byAlias.get("b1")).toMatchObject({ blockId: "blk_1", kind: "block" });

    // Timeline is [b1] -> [m6]; b1 owns the retained span instead of exposing leaves
    expect(state.timelineSlots).toMatchObject([
      { kind: "block", alias: "b1", blockId: "blk_1", start: 0, end: 5, count: 5 },
      { kind: "message", alias: "m6", entryId: "e6", start: 5, end: 6 },
    ]);

    const b1 = blockOf(state, "b1");
    expect(messagesOf(state, b1).map((node) => node.alias)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(topLevel(state.byEntryId.get("e6")!)).toBe(state.byEntryId.get("e6"));
    expect(ancestors(state.byEntryId.get("e6"))).toEqual([]);
  });

  it("builds multi-level recursive tree (b1 + b2 + m11..m15 -> b3 depth:1) and reverse ancestor chain", () => {
    const entries: SessionEntry[] = [];
    for (let i = 1; i <= 15; i++) {
      entries.push(msgEntry(`e${i}`, i % 2 === 1 ? "user" : "assistant", `content ${i}`));
    }
    entries.push(blockEntry("cb1", blockRecord("blk_1", ["e1", "e2", "e3", "e4", "e5"].map(m))));
    entries.push(blockEntry("cb2", blockRecord("blk_2", ["e6", "e7", "e8", "e9", "e10"].map(m))));
    entries.push(
      blockEntry(
        "cb3",
        blockRecord(
          "blk_3",
          [b("blk_1"), b("blk_2"), ...["e11", "e12", "e13", "e14", "e15"].map(m)],
          { title: "Merged Block 3", depth: 1 },
        ),
      ),
    );

    const state = buildRuntimeStateFromBranch(entries, "cb3");

    // Ancestor chain for e2 (m2) is [b1, b3]; for e12 it is [b3]
    expect(ancestors(state.byEntryId.get("e2")).map((node) => node.alias)).toEqual(["b1", "b3"]);
    expect(ancestors(state.byEntryId.get("e12")).map((node) => node.alias)).toEqual(["b3"]);

    // Only b3 is top-level, and it owns the whole retained span
    expect(getTopLevelBlocks(state).map((node) => node.alias)).toEqual(["b3"]);
    expect(blockOf(state, "b3")).toMatchObject({ start: 0, end: 15, count: 15 });
    expect(messagesOf(state, blockOf(state, "b3")).map((node) => node.alias)).toEqual(
      Array.from({ length: 15 }, (_, i) => `m${i + 1}`),
    );

    // Simulate /undo truncating b3: b1 and b2 automatically resurface as top-level blocks
    const rewoundEntries = entries.slice(0, entries.length - 1);
    const rewoundState = buildRuntimeStateFromBranch(rewoundEntries, "cb2");
    expect(getTopLevelBlocks(rewoundState).map((node) => node.alias)).toEqual(["b1", "b2"]);
    expect(ancestors(rewoundState.byEntryId.get("e2")).map((node) => node.alias)).toEqual(["b1"]);
    expect(rewoundState.byEntryId.get("e12")?.parent).toBeUndefined();
    expect(rewoundState.timelineSlots.map((slot) => slot.alias)).toEqual([
      "b1",
      "b2",
      "m11",
      "m12",
      "m13",
      "m14",
      "m15",
    ]);
    // A rewound top-level block only owns the messages of its own entry data
    expect(messagesOf(rewoundState, blockOf(rewoundState, "b1")).map((node) => node.alias)).toEqual(
      ["m1", "m2", "m3", "m4", "m5"],
    );
  });

  it("breaks cyclic parent links and ignores dangling and duplicate references", () => {
    const first = blockRecord("a", [b("b"), b("missing")], { depth: 1 });
    const state = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "before"),
      blockEntry("c1", first),
      blockEntry("c2", blockRecord("b", [b("a"), m("e1"), m("e1")])),
      blockEntry("c3", first),
      msgEntry("e2", "user", "after"),
    ]);
    expect(state.timelineSlots.map((node) => node.alias)).toEqual(["b1", "m2"]);
    expect(ancestors(state.byEntryId.get("e1")).map((node) => node.blockId)).toEqual(["b", "a"]);
    expect(messagesOf(state, blockOf(state, "b1")).map((node) => node.alias)).toEqual(["m1"]);
    expect(state.byAlias.has("b3")).toBe(false);
  });

  it("ignores hallucinated @m99@ markers in message text (anti-hallucination hard isolation)", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "user", "Please compress @m99@ to @m100@"),
      msgEntry("e2", "assistant", "Sure, looking at @m99@"),
    ];
    const state = buildRuntimeStateFromBranch(entries, "e2");
    expect(state.byAlias.has("m99")).toBe(false);
    expect(state.byAlias.get("m1")?.entryId).toBe("e1");
    expect(state.byAlias.get("m2")?.entryId).toBe("e2");
  });
});

describe("history: persisted entries (nudges, user origin, edits, compaction)", () => {
  it("keeps only valid nudge events and dedupes a replayed request per anchor", () => {
    const valid = nudge();
    const state = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "go"),
      nudgeEntry("n1", valid),
      // Same requestKey at the same anchor must not be replayed twice
      nudgeEntry("n2", { ...valid, eventId: "ev-dup" }),
      nudgeEntry("n3", { ...valid, eventId: "ev-other", requestKey: "rk-2" }),
      nudgeEntry("n4", { ...valid, eventId: "ev-bad-text", requestKey: "rk-3", text: "plain" }),
      nudgeEntry("n5", {
        ...valid,
        eventId: "ev-bad-strategy",
        requestKey: "rk-4",
        deliveryStrategy: "bogus" as never,
      }),
      nudgeEntry("n6", {
        ...valid,
        eventId: "ev-bad-observation",
        requestKey: "rk-5",
        observation: {
          tokens: -1,
          percent: null,
          softLimit: null,
          maxLimit: null,
          topBlockCount: 0,
          assistantSteps: 0,
        },
      }),
      nudgeEntry("n7", {
        ...valid,
        eventId: "ev-empty-anchor",
        requestKey: "rk-6",
        afterEntryId: " ",
      }),
    ]);

    const atAnchor = state.nudgesByAfterEntryId.get("e1") ?? [];
    expect(atAnchor.map((event) => event.requestKey)).toEqual(["rk", "rk-2"]);
    expect(state.nudgesByAfterEntryId.size).toBe(1);
  });

  it("marks extension-injected user turns as non-human without resetting assistantSteps", () => {
    const state = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "human start"),
      msgEntry("e2", "assistant", "one"),
      msgEntry("e3", "user", "[background job done]"),
      userOriginEntry("uo1", "e3"),
      msgEntry("e4", "assistant", "two"),
      msgEntry("e5", "assistant", "three"),
    ]);

    expect(state.byEntryId.get("e1")?.human).toBe(true);
    expect(state.byEntryId.get("e3")?.human).toBe(false);
    // e3 is extension-injected, so the run started at e1 keeps counting
    expect(state.assistantSteps).toBe(3);
    expect(state.byEntryId.get("e5")?.laterTurns).toBe(0);
    expect(state.byEntryId.get("e4")?.laterTurns).toBe(0);
  });

  it("starts retained history after the latest compaction boundary", () => {
    const state = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "compacted away"),
      msgEntry("e2", "assistant", "kept"),
      msgEntry("e3", "user", "tail"),
      {
        type: "compaction",
        id: "cp1",
        parentId: "e3",
        timestamp: TS,
        summary: "compacted",
        firstKeptEntryId: "e2",
        tokensBefore: 100,
      } as SessionEntry,
    ]);

    expect(state.byAlias.has("m1")).toBe(false);
    expect(state.orderedMessages.map((node) => node.alias)).toEqual(["m2", "m3"]);
    expect(state.timelineSlots.map((slot) => slot.alias)).toEqual(["m2", "m3"]);
  });

  it("applies the last context edit and omits a null replacement from the timeline", () => {
    const edited = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "original"),
      msgEntry("e2", "assistant", "old content"),
      contextEditEntry("ce1", "e2", { content: "first edit" }),
      contextEditEntry("ce2", "e2", { content: "last edit" }),
      contextEditEntry("ce3", "e1", { content: "rewritten question" }),
    ]);
    const e1 = edited.byEntryId.get("e1")!;
    const e2 = edited.byEntryId.get("e2")!;
    expect(e1.message.content).toBe("rewritten question");
    // Non-user string replacements are re-wrapped as a text block
    expect(e2.message.content).toEqual([{ type: "text", text: "last edit" }]);
    expect(e2.textLength).toBe("last edit".length);
    expect(edited.hasOmittedTail).toBe(false);

    const omitted = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "kept"),
      msgEntry("e2", "assistant", "dropped tail"),
      contextEditEntry("ce1", "e2", null),
    ]);
    expect(omitted.hasOmittedTail).toBe(true);
    expect(omitted.byEntryId.has("e2")).toBe(false);
    expect(omitted.orderedMessages.map((node) => node.alias)).toEqual(["m1"]);
  });

  it("tracks post-compression usage samples and the pending compress call", () => {
    const block = blockEntry("cb1", blockRecord("blk_1", [m("e1")]));
    const beforeSample = buildRuntimeStateFromBranch([
      assistantWithUsage("e1", 10),
      block,
      assistantWithUsage("e2", 20),
    ]);
    expect(beforeSample.awaitingPostCompressionUsage).toBe(false);

    const noSample = buildRuntimeStateFromBranch([assistantWithUsage("e1", 10), block]);
    expect(noSample.awaitingPostCompressionUsage).toBe(true);

    const failedSample = buildRuntimeStateFromBranch([
      assistantWithUsage("e1", 10),
      block,
      {
        type: "message",
        id: "e2",
        parentId: null,
        timestamp: TS,
        message: msg({
          role: "assistant",
          content: [{ type: "text", text: "boom" }],
          usage: { totalTokens: 20 },
          stopReason: "error",
        }),
      } as SessionEntry,
    ]);
    expect(failedSample.awaitingPostCompressionUsage).toBe(true);
  });

  it("exposes a pending compress call only until its result arrives", () => {
    const call = msgEntry("e1", "assistant", "compress", null, {
      content: [{ type: "toolCall", id: "tc1", name: "compress", arguments: {} }],
    });
    const result: SessionEntry = {
      type: "message",
      id: "e2",
      parentId: "e1",
      timestamp: TS,
      message: msg({ role: "toolResult", toolCallId: "tc1", toolName: "compress", content: [] }),
    };
    const pending = buildRuntimeStateFromBranch([call]);
    expect(pending.pendingCompress?.entryId).toBe("e1");
    const completed = buildRuntimeStateFromBranch([call, result]);
    expect(completed.pendingCompress).toBeUndefined();
  });
});

describe("history: messagesOf isolation for sparse, duplicated and nested records", () => {
  it("never reveals intervening text for a sparse top-level record", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "user", "keep 1"),
      msgEntry("e2", "assistant", "hole 2"),
      msgEntry("e3", "user", "keep 3"),
      msgEntry("e4", "assistant", "hole 4"),
      msgEntry("e5", "user", "keep 5"),
      blockEntry("cb1", blockRecord("blk_1", [m("e1"), m("e3"), m("e5")])),
    ];
    const state = buildRuntimeStateFromBranch(entries, "cb1");
    const block = blockOf(state, "b1");

    // The stored span is contiguous but the record has holes
    expect(block).toMatchObject({ start: 0, end: 5, count: 3 });
    expect(messagesOf(state, block).map((node) => node.alias)).toEqual(["m1", "m3", "m5"]);
    expect(state.contiguous).toBe(false);
    const input = state.orderedMessages.map((node) => node.message);
    const projection = project(input, state, resolvePolicy(DEFAULT_PI_DCP_CONFIG));
    expect(projection.messages).toBe(input);
    expect(projection.anchor).toBeUndefined();
    expect(projection.visibleBlocks).toBeUndefined();
  });

  it("keeps ownership unambiguous for duplicated children and interleaved records", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "user", "a"),
      msgEntry("e2", "assistant", "b"),
      msgEntry("e3", "user", "c"),
      msgEntry("e4", "assistant", "d"),
      blockEntry("cb1", blockRecord("outer", [m("e1"), b("inner")])),
      blockEntry("cb2", blockRecord("inner", [m("e1"), m("e2")], { depth: 1 })),
    ];
    const state = buildRuntimeStateFromBranch(entries, "cb2");

    // The duplicated message keeps a single owner: the outermost block
    expect(ancestors(state.byEntryId.get("e1")).map((node) => node.blockId)).toEqual(["outer"]);
    // outer covers inner's messages too, but never the other way around
    expect(messagesOf(state, blockOf(state, "b1")).map((node) => node.alias)).toEqual(["m1", "m2"]);
    expect(messagesOf(state, blockOf(state, "b2")).map((node) => node.alias)).toEqual(["m2"]);
  });

  it("returns no messages for a record whose children all disappeared", () => {
    const state = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "live"),
      blockEntry("cb1", blockRecord("stale", [m("gone-a"), m("gone-b")])),
    ]);
    const stale = blockOf(state, "b1");
    expect(stale.count).toBe(0);
    expect(messagesOf(state, stale)).toEqual([]);
    expect(state.byEntryId.get("e1")?.parent).toBeUndefined();
    expect(state.timelineSlots.map((slot) => slot.alias)).toEqual(["m1"]);
  });

  it("resolves messagesOf through a 10,000-level nested block chain without recursion", () => {
    const depth = 10_000;
    const entries: SessionEntry[] = [msgEntry("e1", "user", "bottom")];
    for (let i = 1; i <= depth; i++) {
      const children = i === depth ? [m("e1")] : [b(`blk_${i + 1}`)];
      entries.push(blockEntry(`c${i}`, blockRecord(`blk_${i}`, children, { depth: i - 1 })));
    }

    const state = buildRuntimeStateFromBranch(entries, `c${depth}`);

    expect(state.blocksById.size).toBe(depth);
    expect(getTopLevelBlocks(state).map((node) => node.alias)).toEqual(["b1"]);
    const outer = blockOf(state, "b1");
    expect(outer).toMatchObject({ start: 0, end: 1, count: 1 });
    expect(state.timelineSlots).toHaveLength(1);
    expect(state.timelineSlots[0]).toBe(outer);

    // ancestors walks inward-out: innermost owner first, outermost root last
    const chain = ancestors(state.byEntryId.get("e1"));
    expect(chain).toHaveLength(depth);
    expect(chain[0].alias).toBe(`b${depth}`);
    expect(chain.at(-1)?.alias).toBe("b1");
    expect(topLevel(state.byEntryId.get("e1")!)).toBe(outer);
    expect(messagesOf(state, outer).map((node) => node.alias)).toEqual(["m1"]);
    expect(messagesOf(state, blockOf(state, `b${depth}`)).map((node) => node.alias)).toEqual([
      "m1",
    ]);
  });
});

describe("DcpSession.history", () => {
  it("reuses the cached state until the leaf or branch length changes", () => {
    const branch: SessionEntry[] = [msgEntry("e1", "user", "go")];
    let leaf = "e1";
    const ctx = {
      sessionManager: { getLeafId: () => leaf, getBranch: () => branch },
    } as unknown as ExtensionContext;
    const cache = new DcpSession({} as ExtensionAPI, DEFAULT_PI_DCP_CONFIG);

    const first = cache.history(ctx);
    expect(cache.history(ctx)).toBe(first);

    leaf = "e2";
    branch.push(msgEntry("e2", "assistant", "done"));
    const rebuilt = cache.history(ctx);
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.leafId).toBe("e2");
    expect(rebuilt.branchEntryCount).toBe(2);

    cache.invalidate();
    expect(cache.history(ctx)).not.toBe(rebuilt);
  });
});

describe("messages: content helpers", () => {
  it("classifies only standard role messages", () => {
    expect(isStandardAgentMessage(null)).toBe(false);
    expect(isStandardAgentMessage(undefined)).toBe(false);
    expect(isStandardAgentMessage({ role: "system" } as never)).toBe(false);
    expect(isStandardAgentMessage({ role: "user", content: "hi" } as never)).toBe(true);
    expect(isStandardAgentMessage({ role: "toolResult", content: [] } as never)).toBe(true);
  });

  it("measures text, thinking and tool call arguments per message", () => {
    expect(computeMessageTextLength(msg({ role: "user", content: "abcd" }))).toBe(4);
    expect(
      computeMessageTextLength(
        msg({
          role: "assistant",
          content: [
            { type: "text", text: "abc" },
            { type: "thinking", thinking: "de" },
            { type: "toolCall", name: "read", arguments: { a: 1 } },
          ],
        }),
      ),
    ).toBe(3 + 2 + 4 + JSON.stringify({ a: 1 }).length);
    expect(computeMessageTextLength(msg({ role: "user", content: 42 as never }))).toBe(0);
    expect(toolCalls(msg({ role: "assistant", content: [] }))).toEqual([]);
    expect(toolCalls(msg({ role: "user", content: [] }))).toEqual([]);
  });

  it("replaces content without mutating the source message", () => {
    const source = msg({ role: "assistant", content: [{ type: "text", text: "old" }] });
    const replaced = withContent(source, "new");
    expect(replaced).toMatchObject({ role: "assistant", content: "new" });
    expect(source.content).toEqual([{ type: "text", text: "old" }]);
  });

  it("appends and prepends text while keeping other blocks shared", () => {
    const call = { type: "toolCall" as const, id: "tc", name: "read", arguments: {} };
    const source = msg({
      role: "assistant",
      content: [{ type: "text", text: "prefix" }, call],
    });
    const appended = withAppendedText(source, "!");
    expect(appended.content).toEqual([{ type: "text", text: "prefix!" }, call]);
    expect((appended.content as unknown[])[1]).toBe(call);

    const withoutText = withAppendedText(msg({ role: "assistant", content: [call] }), "tail");
    expect(withoutText.content).toEqual([call, { type: "text", text: "tail" }]);

    const prepended = withPrependedText(source, "note");
    expect(prepended.content).toEqual([
      { type: "text", text: "note\n\n---\n\n" },
      { type: "text", text: "prefix" },
      call,
    ]);

    const stringContent = withPrependedText(msg({ role: "user", content: "body" }), "head");
    expect(stringContent.content).toBe("head\n\n---\n\nbody");
  });

  it("canonicalizes JSON with sorted keys at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
      '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
    );
    expect(canonicalJson([3, 1, 2])).toBe("[3,1,2]");
    expect(canonicalJson(null)).toBe("null");
  });
});
