import { it, expect } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildRuntimeStateFromBranch, messagesOf, type TimelineSlot } from "../src/history.ts";
import { ranges } from "../src/ranges.ts";
import { project } from "../src/projection.ts";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy } from "../src/config.ts";
import { msg, toolResultMsg, userMsg, textOf } from "./helpers.ts";
import { compress } from "../src/compression.ts";
import { DcpSession } from "../src/session.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const SEQ_CONFIG = {
  ...DEFAULT_PI_DCP_CONFIG,
  locator: { mode: "seq" as const },
};

// The oracle stores explicit lists of original positions, no cuts, aliases, or parent links.
it("refines explicit leaf sets after every small legal sequence of persisted compressions", async () => {
  const sm = SessionManager.inMemory();
  const session = new DcpSession(
    {
      appendEntry: (k: string, data: unknown) => sm.appendCustomEntry(k, data),
    } as unknown as ExtensionAPI,
    SEQ_CONFIG,
  );
  const ctx = { sessionManager: sm, hasUI: false } as unknown as ExtensionContext;
  for (let i = 0; i < 4; i++) sm.appendMessage(userMsg(`source:${i}`, i + 1));
  sm.appendMessage(
    msg({
      role: "assistant",
      timestamp: 5,
      content: [{ type: "toolCall", id: "live", name: "compress", arguments: {} }],
    }),
  );
  type Root = { leaves: number[]; block: boolean };
  const leaves = (slot: TimelineSlot) =>
    slot.kind === "message"
      ? [slot.start]
      : messagesOf(session.history(ctx), slot).map((m) => m.start);
  let paths = 0;
  async function walk(roots: Root[]) {
    paths++;
    const state = session.history(ctx);
    const slots = state.timelineSlots;
    expect(slots.map((s) => ({ leaves: leaves(s), block: s.kind === "block" }))).toEqual(roots);
    const request = sm.buildSessionContext().messages;
    const visible = project(request, state, resolvePolicy(SEQ_CONFIG))
      .messages.map(textOf)
      .join(" ");
    for (const root of roots)
      for (const x of root.leaves)
        if (x !== 4) expect(visible.includes(`source:${x}`)).toBe(!root.block);
    const fork = sm.getLeafId()!;
    for (let a = 0; a < roots.length; a++)
      for (let b = 0; b < roots.length; b++) {
        const ok = a <= b && b < roots.length - 1 && (a !== b || !roots[a].block);
        const result = await compress(session, ctx, "live", {
          startId: slots[a].alias,
          endId: slots[b].alias,
          title: "topic",
          summary: "fold",
        });
        expect(result.details.ok).toBe(ok);
        if (!ok) {
          expect(sm.getLeafId()).toBe(fork);
          continue;
        }
        const merged = { block: true, leaves: roots.slice(a, b + 1).flatMap((r) => r.leaves) };
        await walk([...roots.slice(0, a), merged, ...roots.slice(b + 1)]);
        sm.branch(fork);
        session.reset();
      }
  }
  await walk([0, 1, 2, 3, 4].map((x) => ({ leaves: [x], block: false })));
  expect(paths).toBe(2548);
}, 30000);

it("matches tool-edge membership with interleaved results and every subset of omitted messages", () => {
  let checks = 0;
  for (const reverse of [false, true])
    for (let mask = 0; mask < 32; mask++) {
      const sm = SessionManager.inMemory();
      const call = (id: string) => ({ type: "toolCall", name: "read", id, arguments: {} });
      const result = (id: string) => toolResultMsg({ toolCallId: id, toolName: "read", text: id });
      const input = [
        msg({ role: "assistant", content: [call("a"), call("b")] }),
        userMsg("gap"),
        result(reverse ? "b" : "a"),
        result(reverse ? "a" : "b"),
        userMsg("tail"),
      ];
      const ids = input.map((m) => sm.appendMessage(m));
      for (const [i, id] of ids.entries()) if (mask & (1 << i)) sm.appendContextEdit(id, null);
      const history = buildRuntimeStateFromBranch(sm.getBranch());
      const visible = ids.filter((_, i) => !(mask & (1 << i)));
      expect(history.orderedMessages.map((n) => n.entryId)).toEqual(visible);
      for (const left of history.timelineSlots)
        for (const right of history.timelineSlots) {
          const chosen = visible.slice(left.start, right.end);
          const valid =
            chosen.length > 0 &&
            [2, 3].every(
              (i) =>
                !visible.includes(ids[0]) ||
                !visible.includes(ids[i]) ||
                chosen.includes(ids[0]) === chosen.includes(ids[i]),
            );
          const selected = ranges(history).select(left.alias, right.alias);
          expect(selected.ok).toBe(valid);
          if (selected.ok) expect(selected.slots.map((n) => n.entryId)).toEqual(chosen);
          checks++;
        }
    }
  expect(checks).toBe(480);
});
