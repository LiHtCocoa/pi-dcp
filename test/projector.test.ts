import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { assistantMsg, blocksOf, msg, textOf, userMsg } from "./helpers.ts";
import { DEFAULT_PI_DCP_CONFIG, type PiDcpConfig } from "../src/config.ts";
import { planContextProjection, projectContextMessages } from "./context.ts";
import { buildRuntimeStateFromBranch } from "../src/history.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
} from "../src/protocol.ts";

const SEQ_CONFIG: PiDcpConfig = {
  ...DEFAULT_PI_DCP_CONFIG,
  locator: { mode: "seq" },
};

function makeMsgEntry(id: string, message: AgentMessage): SessionEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:00:00.000Z",
    message,
  };
}

describe("projector: 3-stage pure-function projection & passive pruning", () => {
  it("preserves byte-identical historical active messages when passivePruning is disabled (Prompt Cache safe)", () => {
    const msgs: AgentMessage[] = [
      userMsg("Hello world"),
      assistantMsg("Hi there"),
      userMsg("Check status"),
    ];
    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, "e3");

    const snapshotBefore = JSON.stringify(msgs);
    const projected = projectContextMessages(msgs, state, SEQ_CONFIG);

    // Input array and objects must NEVER be mutated
    expect(JSON.stringify(msgs)).toBe(snapshotBefore);

    expect(projected.length).toBe(3);
    expect(textOf(projected[0])).toBe("Hello world\n@m1@");
    expect(textOf(projected[1])).toBe("Hi there\n@m2@");
    expect(textOf(projected[2])).toBe("Check status\n@m3@");

    // Adding a new turn must NOT change earlier projected messages' bytes
    const msgsNext: AgentMessage[] = [...msgs, assistantMsg("All green")];
    const entriesNext = msgsNext.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const stateNext = buildRuntimeStateFromBranch(entriesNext, "e4");
    const projectedNext = projectContextMessages(msgsNext, stateNext, SEQ_CONFIG);

    expect(JSON.stringify(projectedNext.slice(0, 3))).toBe(JSON.stringify(projected));

    // Default line-prefix mode injects zero @mN@ markers and preserves byte-identical history
    const defaultProjected = projectContextMessages(msgs, state, DEFAULT_PI_DCP_CONFIG);
    expect(textOf(defaultProjected[0])).toBe("Hello world");
    expect(textOf(defaultProjected[1])).toBe("Hi there");
    expect(textOf(defaultProjected[2])).toBe("Check status");
  });

  it("folds top-level blocks and normalizes adjacent synthetic blocks + user messages", () => {
    const msgs: AgentMessage[] = [
      userMsg("u1"),
      assistantMsg("a1"),
      userMsg("u2"),
      assistantMsg("a2"),
      userMsg("u3 active"),
    ];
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
          blockId: "blk_1",
          title: "Task 1",
          summary: "Did task 1",
          priority: 2,
          depth: 0,
          children: [
            { kind: "message", id: "e1" },
            { kind: "message", id: "e2" },
          ],
          coveredMessageCount: 2,
          estimatedSavedChars: 10,
          createdAt: 1000,
        },
      },
      {
        type: "custom",
        id: "cb2",
        parentId: null,
        timestamp: "2026-12-01T10:02:00.000Z",
        customType: DCP_CUSTOM_TYPE,
        data: {
          version: DCP_SCHEMA_VERSION,
          blockId: "blk_2",
          title: "Task 2",
          summary: "Did task 2",
          priority: 3,
          depth: 0,
          children: [
            { kind: "message", id: "e3" },
            { kind: "message", id: "e4" },
          ],
          coveredMessageCount: 2,
          estimatedSavedChars: 10,
          createdAt: 2000,
        },
      },
    ];

    const state = buildRuntimeStateFromBranch(entries, "cb2");
    const projected = projectContextMessages(msgs, state, SEQ_CONFIG);

    // Adjacent b1, b2, and active user message m5 are normalized into a single user message with @m5@
    expect(projected.length).toBe(1);
    expect(projected[0].role).toBe("user");
    const textCombined = textOf(projected[0]);
    expect(textCombined).toContain(
      "[DCP Block #b1 | depth:0 | priority:2 | covers 2 msgs | Task 1]",
    );
    expect(textCombined).toContain(
      "[DCP Block #b2 | depth:0 | priority:3 | covers 2 msgs | Task 2]",
    );
    expect(textCombined).toContain("u3 active\n@m5@");

    const plan = planContextProjection(msgs, state, {
      ...SEQ_CONFIG,
      inlineReferences: { enabled: true },
    });
    expect(plan.messages).toEqual(projected);
    expect([...plan.visibleBlocks!]).toEqual([
      ["b1", { kind: "block", id: "blk_1", text: "Did task 1", proseText: "Did task 1" }],
      ["b2", { kind: "block", id: "blk_2", text: "Did task 2", proseText: "Did task 2" }],
      ["m5", { kind: "message", id: "e5", text: "u3 active", proseText: "u3 active" }],
    ]);

    // Mixed assistant text + toolCall separates proseText from full text; toolCall-only omits proseText
    const mixedMsgs: AgentMessage[] = [
      userMsg("run"),
      msg({
        role: "assistant",
        content: [
          { type: "text", text: "Checking logs" },
          { type: "toolCall", id: "tc_1", name: "bash", arguments: { command: "ls" } },
        ],
      }),
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "tc_2", name: "bash", arguments: { command: "pwd" } }],
      }),
    ];
    const mixedEntries = mixedMsgs.map((m, i) => makeMsgEntry(`em${i + 1}`, m));
    const mixedState = buildRuntimeStateFromBranch(mixedEntries, "em3");
    const mixedPlan = planContextProjection(mixedMsgs, mixedState, {
      ...SEQ_CONFIG,
      inlineReferences: { enabled: true },
    });
    expect(mixedPlan.visibleBlocks?.get("m2")).toEqual({
      kind: "message",
      id: "em2",
      text: 'Checking logs\n[toolCall:bash] {"command":"ls"}',
      proseText: "Checking logs",
    });
    expect(mixedPlan.visibleBlocks?.get("m3")).toEqual({
      kind: "message",
      id: "em3",
      text: '[toolCall:bash] {"command":"pwd"}',
    });
    expect(mixedPlan.visibleBlocks?.get("m3")?.proseText).toBeUndefined();
    expect(planContextProjection(msgs, state, SEQ_CONFIG).visibleBlocks).toBeUndefined();
    expect(planContextProjection(msgs, state, DEFAULT_PI_DCP_CONFIG).visibleBlocks?.size).toBe(3);
    expect(
      planContextProjection([], state, {
        ...DEFAULT_PI_DCP_CONFIG,
        inlineReferences: { enabled: true },
      }).visibleBlocks,
    ).toBeUndefined();
  });

  it("keeps the last write within one assistant batch, even with path aliases", () => {
    const batch = msg({
      role: "assistant",
      content: [
        { type: "toolCall", name: "write", id: "missing", arguments: { path: "x" } },
        { type: "toolCall", name: "write", id: "first", arguments: { path: "@x", content: "old" } },
        {
          type: "toolCall",
          name: "write",
          id: "last",
          arguments: { file_path: "x", content: "new" },
        },
      ],
    });
    const state = buildRuntimeStateFromBranch([makeMsgEntry("e1", batch)]);
    const [projected] = projectContextMessages([batch], state, {
      ...DEFAULT_PI_DCP_CONFIG,
      passivePruning: {
        ...DEFAULT_PI_DCP_CONFIG.passivePruning,
        enabled: true,
        protectedRecentTurns: 0,
      },
    });
    const [missing, first, last] = blocksOf(projected);
    expect(missing.arguments).toEqual({ path: "x" });
    expect(first.arguments?.content).toBe("[DCP superseded: file later overwritten]");
    expect(last.arguments?.content).toBe("new");
    expect(blocksOf(batch)[1].arguments?.content).toBe("old");
  });

  it("applies all 3 passive pruning rules only outside protectedRecentTurns without mutating input", () => {
    const bigFailedInput = "X".repeat(600);
    const msgs: AgentMessage[] = [
      // Turn 1 (old - prunable)
      userMsg("Turn 1"),
      msg({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc_read_1",
            name: "read",
            arguments: { path: "a.ts", limit: 10 },
          },
          {
            type: "toolCall",
            id: "tc_write_1",
            name: "write",
            arguments: { path: "out.ts", content: "v1" },
          },
          {
            type: "toolCall",
            id: "tc_err_1",
            name: "bash",
            arguments: { command: bigFailedInput },
          },
        ],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_read_1",
        toolName: "read",
        content: [{ type: "text", text: "old read content" }],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_write_1",
        toolName: "write",
        content: [{ type: "text", text: "wrote v1" }],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_err_1",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "Command failed with exit code 1" }],
      }),
      // Turn 2
      userMsg("Turn 2"),
      assistantMsg("ok 2"),
      // Turn 3
      userMsg("Turn 3"),
      assistantMsg("ok 3"),
      // Turn 4
      userMsg("Turn 4"),
      assistantMsg("ok 4"),
      // Turn 5 (recent - protected; repeats read with reordered keys & overwrites out.ts)
      userMsg("Turn 5"),
      msg({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc_read_2",
            name: "read",
            arguments: { limit: 10, path: "a.ts" },
          },
          {
            type: "toolCall",
            id: "tc_write_2",
            name: "write",
            arguments: { path: "out.ts", content: "v2" },
          },
        ],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_read_2",
        toolName: "read",
        content: [{ type: "text", text: "latest read content" }],
      }),
      msg({
        role: "toolResult",
        toolCallId: "tc_write_2",
        toolName: "write",
        content: [{ type: "text", text: "wrote v2" }],
      }),
    ];

    const entries = msgs.map((m, i) => makeMsgEntry(`e${i + 1}`, m));
    const state = buildRuntimeStateFromBranch(entries, `e${msgs.length}`);
    const config: PiDcpConfig = {
      ...SEQ_CONFIG,
      passivePruning: {
        ...SEQ_CONFIG.passivePruning,
        enabled: true,
        deduplicateTools: true,
        supersedeWrites: true,
        purgeErrors: true,
        purgeErrorAfterTurns: 4,
        protectedRecentTurns: 2,
      },
    };

    const originalSnapshot = JSON.stringify(msgs);
    const projected = projectContextMessages(msgs, state, config);

    // Input must remain completely unmutated
    expect(JSON.stringify(msgs)).toBe(originalSnapshot);

    // Rule 1: earlier read toolResult deduped, latest kept
    expect(textOf(projected[2])).toContain(
      "[DCP deduped: identical call superseded by later output]",
    );
    expect(textOf(projected[13])).toContain("latest read content");

    // Rule 2: earlier write content superseded, latest kept
    const oldAssistantBlocks = blocksOf(projected[1]);
    expect(oldAssistantBlocks[1].arguments?.content).toBe(
      "[DCP superseded: file later overwritten]",
    );
    const newAssistantBlocks = blocksOf(projected[12]);
    expect(newAssistantBlocks[1].arguments?.content).toBe("v2");

    // Rule 3: old error toolCall large input purged, while error toolResult text itself is preserved
    expect(oldAssistantBlocks[2].arguments?.command).toBe(
      "[DCP purged: input of failed call older than 4 turns]",
    );
    expect(textOf(projected[4])).toContain("Command failed with exit code 1");

    const visible = planContextProjection(msgs, state, {
      ...config,
      inlineReferences: { enabled: true },
    });
    expect(visible.messages).toEqual(projected);
    expect(visible.visibleBlocks?.get("m3")?.text).toBe(
      "[DCP deduped: identical call superseded by later output]",
    );
    expect(visible.visibleBlocks?.get("m2")?.text).toContain(
      "[DCP superseded: file later overwritten]",
    );
    expect(visible.visibleBlocks?.get("m2")?.text).not.toContain(bigFailedInput);
    expect(visible.visibleBlocks?.get("m14")?.text).toBe("latest read content");

    // A synthetic fifth user message must not age the failed call by another turn.
    const injected = buildRuntimeStateFromBranch([
      ...entries,
      {
        type: "custom",
        id: "origin",
        parentId: "e15",
        timestamp: "2026-12-01T10:00:00.000Z",
        customType: DCP_USER_ORIGIN_CUSTOM_TYPE,
        data: { version: 1, origin: "extension", entryId: "e12" },
      },
    ]);
    const preserved = projectContextMessages(msgs, injected, config);
    expect(blocksOf(preserved[1])[2].arguments?.command).toBe(bigFailedInput);
  });
});
