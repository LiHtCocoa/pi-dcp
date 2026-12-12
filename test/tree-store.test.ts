import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { msg } from "./helpers.ts";
import { ancestors, buildRuntimeStateFromBranch, getTopLevelBlocks } from "../src/tree-store.ts";
import { DCP_CUSTOM_TYPE, DCP_SCHEMA_VERSION, type DcpBlockRecord } from "../src/types.ts";

function msgEntry(
  id: string,
  role: "user" | "assistant" | "toolResult",
  text: string,
  parentId: string | null = null,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-01T10:00:00.000Z",
    message: msg({
      role,
      content: [{ type: "text", text }],
      timestamp: Date.parse("2026-12-01T10:00:00.000Z"),
    }),
  };
}

function blockEntry(id: string, record: DcpBlockRecord): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:05:00.000Z",
    customType: DCP_CUSTOM_TYPE,
    data: record,
  };
}

describe("tree-store: monotonic aliasing, hierarchical DAG & branch rewind", () => {
  it("preserves monotonic mN numbering after compressing m1..m5 into b1", () => {
    const entries: SessionEntry[] = [
      msgEntry("e1", "user", "msg 1"),
      msgEntry("e2", "assistant", "msg 2"),
      msgEntry("e3", "user", "msg 3"),
      msgEntry("e4", "assistant", "msg 4"),
      msgEntry("e5", "user", "msg 5"),
      blockEntry("cb1", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_1",
        title: "Phase 1",
        summary: "Summary of e1..e5",
        priority: 2,
        depth: 0,
        children: [
          { kind: "message", id: "e1" },
          { kind: "message", id: "e2" },
          { kind: "message", id: "e3" },
          { kind: "message", id: "e4" },
          { kind: "message", id: "e5" },
        ],
        coveredMessageCount: 5,
        estimatedSavedChars: 100,
        createdAt: 1000,
      }),
      msgEntry("e6", "assistant", "msg 6 after compression"),
    ];

    const state = buildRuntimeStateFromBranch(entries, "e6");

    // m1..m5 retain their original aliases; new message is strictly m6 (never reset to m1)
    expect(state.byEntryId.get("e1")?.alias).toBe("m1");
    expect(state.byEntryId.get("e5")?.alias).toBe("m5");
    expect(state.byEntryId.get("e6")?.alias).toBe("m6");
    expect(state.byAlias.get("b1")).toMatchObject({ blockId: "blk_1" });

    // Timeline has [b1] -> [m6]
    expect(state.timelineSlots).toMatchObject([
      {
        kind: "block",
        alias: "b1",
        blockId: "blk_1",
        leaves: expect.arrayContaining([
          expect.objectContaining({ index: 0 }),
          expect.objectContaining({ index: 4 }),
        ]),
      },
      { kind: "message", alias: "m6", entryId: "e6", index: 5 },
    ]);
  });

  it("builds multi-level recursive tree (b1 + b2 + m11..m15 -> b3 depth:1) and reverse ancestor chain", () => {
    const entries: SessionEntry[] = [];
    for (let i = 1; i <= 15; i++) {
      entries.push(msgEntry(`e${i}`, i % 2 === 1 ? "user" : "assistant", `content ${i}`));
    }

    // b1 covers e1..e5
    entries.push(
      blockEntry("cb1", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_1",
        title: "Block 1",
        summary: "Sum 1",
        priority: 3,
        depth: 0,
        children: ["e1", "e2", "e3", "e4", "e5"].map((id) => ({ kind: "message", id })),
        coveredMessageCount: 5,
        estimatedSavedChars: 50,
        createdAt: 1000,
      }),
    );

    // b2 covers e6..e10
    entries.push(
      blockEntry("cb2", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_2",
        title: "Block 2",
        summary: "Sum 2",
        priority: 3,
        depth: 0,
        children: ["e6", "e7", "e8", "e9", "e10"].map((id) => ({ kind: "message", id })),
        coveredMessageCount: 5,
        estimatedSavedChars: 50,
        createdAt: 2000,
      }),
    );

    // b3 merges b1 + b2 + e11..e15
    entries.push(
      blockEntry("cb3", {
        version: DCP_SCHEMA_VERSION,
        blockId: "blk_3",
        title: "Merged Block 3",
        summary: "Sum 3",
        priority: 1,
        depth: 1,
        children: [
          { kind: "block", id: "blk_1" },
          { kind: "block", id: "blk_2" },
          ...["e11", "e12", "e13", "e14", "e15"].map((id) => ({ kind: "message" as const, id })),
        ],
        coveredMessageCount: 15,
        estimatedSavedChars: 200,
        createdAt: 3000,
      }),
    );

    const state = buildRuntimeStateFromBranch(entries, "cb3");

    // Ancestor chain for e2 (m2) should be [b1, b3]
    const chainM2 = ancestors(state.byEntryId.get("e2"));
    expect(chainM2?.map((b) => b.alias)).toEqual(["b1", "b3"]);

    // Ancestor chain for e12 (directly in b3) should be [b3]
    const chainM12 = ancestors(state.byEntryId.get("e12"));
    expect(chainM12?.map((b) => b.alias)).toEqual(["b3"]);

    // Only b3 is top-level
    expect(getTopLevelBlocks(state).map((b) => b.alias)).toEqual(["b3"]);
    expect(state.blocksById.get("blk_3")?.leaves.length).toBe(15);

    // Simulate /undo truncating b3: b1 and b2 automatically resurface as top-level blocks!
    const rewoundEntries = entries.slice(0, entries.length - 1);
    const rewoundState = buildRuntimeStateFromBranch(rewoundEntries, "cb2");
    expect(getTopLevelBlocks(rewoundState).map((b) => b.alias)).toEqual(["b1", "b2"]);
    expect(ancestors(rewoundState.byEntryId.get("e2"))?.map((b) => b.alias)).toEqual(["b1"]);
    expect(!!rewoundState.byEntryId.get("e12")?.parent).toBe(false);
    expect(rewoundState.timelineSlots.map((s) => s.alias)).toEqual([
      "b1",
      "b2",
      "m11",
      "m12",
      "m13",
      "m14",
      "m15",
    ]);
  });

  it("breaks cyclic parent links and ignores dangling and duplicate references", () => {
    const first: DcpBlockRecord = {
      version: DCP_SCHEMA_VERSION,
      blockId: "a",
      title: "A",
      summary: "cycle",
      priority: 2,
      depth: 1,
      children: [
        { kind: "block", id: "b" },
        { kind: "block", id: "missing" },
      ],
      coveredMessageCount: 1,
      estimatedSavedChars: 10,
      createdAt: 1,
    };
    const state = buildRuntimeStateFromBranch([
      msgEntry("e1", "user", "before"),
      blockEntry("c1", first),
      blockEntry("c2", {
        ...first,
        blockId: "b",
        depth: 0,
        children: [
          { kind: "block", id: "a" },
          { kind: "message", id: "e1" },
          { kind: "message", id: "e1" },
        ],
      }),
      blockEntry("c3", first),
      msgEntry("e2", "user", "after"),
    ]);
    expect(state.timelineSlots.map((node) => node.alias)).toEqual(["b1", "m2"]);
    expect(ancestors(state.byEntryId.get("e1")).map((node) => node.blockId)).toEqual(["b", "a"]);
    expect(state.blocksById.get("a")?.leaves.map((node) => node.alias)).toEqual(["m1"]);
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
