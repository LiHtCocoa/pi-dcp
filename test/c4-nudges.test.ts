import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import piDcpExtension from "../src/index.ts";
import * as configModule from "../src/config.ts";
import { DCP_SYSTEM_PROMPT, DEFAULT_PI_DCP_CONFIG } from "../src/config.ts";
import { stripAssistantMessageEcho } from "../src/messages.ts";
import { buildRuntimeStateFromBranch } from "../src/history.ts";
import { DCP_CUSTOM_TYPE, DCP_NUDGE_CUSTOM_TYPE, type DcpNudgeEventV1 } from "../src/protocol.ts";
import { assistantMsg, msg, textOf, toolResultMsg, userMsg } from "./helpers.ts";

type Hook = (
  event: { messages?: AgentMessage[] },
  ctx: ExtensionContext,
) => { messages: AgentMessage[] } | undefined;
const marker = "<dcp-system-reminder>";
const reminders = (messages: AgentMessage[]) => messages.filter((m) => textOf(m).includes(marker));
const system = (content: string): Extract<AgentMessage, { role: "system" }> => ({
  role: "system",
  content,
  timestamp: 1,
});
const calls = (...ids: string[]) =>
  msg({
    role: "assistant",
    timestamp: 21,
    content: ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: id } })),
  });
const result = (id: string) =>
  toolResultMsg({ toolCallId: id, toolName: "read", text: `result ${id}`, timestamp: 22 });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pi-dcp-c4-"));
  let session = SessionManager.create(dir, dir);
  let usage = 210_000;
  let failing = false;
  let compat = false;
  let attempts = 0;
  let compressTool: ToolDefinition<Record<string, unknown>, Record<string, unknown>> | undefined;
  const hooks = new Map<string, Hook>();
  const spy = vi.spyOn(configModule, "loadPiDcpConfig").mockReturnValue({
    ...DEFAULT_PI_DCP_CONFIG,
    locator: { mode: "seq" },
  });
  try {
    piDcpExtension({
      on: (name: string, hook: Hook) => hooks.set(name, hook),
      registerCommand: () => {},
      registerTool: (
        definition: ToolDefinition<Record<string, unknown>, Record<string, unknown>>,
      ) => {
        if (definition.name === "compress") compressTool = definition;
      },
      appendEntry: (type: string, data: unknown) => {
        attempts++;
        if (failing) throw new Error("disk full");
        session.appendCustomEntry(type, data);
      },
    } as unknown as ExtensionAPI);
  } finally {
    spy.mockRestore();
  }
  const ctx = () =>
    ({
      sessionManager: session,
      getContextUsage: () => ({ tokens: usage, contextWindow: 250_000, percent: null }),
      model: { provider: "test", id: "test", compat: { requiresAssistantAfterToolResult: compat } },
    }) as unknown as ExtensionContext;
  const input = () => structuredClone(session.buildSessionProjection().messages);
  return {
    get session() {
      return session;
    },
    set session(value) {
      session = value;
    },
    set usage(value: number) {
      usage = value;
    },
    set failing(value: boolean) {
      failing = value;
    },
    set compat(value: boolean) {
      compat = value;
    },
    get attempts() {
      return attempts;
    },
    input,
    hooks,
    compress: (callId: string, startId: string, endId: string) =>
      compressTool!.execute(
        callId,
        { startId, endId, title: "Crossed Continue", summary: "Completed both steps", priority: 3 },
        undefined,
        undefined,
        ctx() as ExtensionToolContext,
      ),
    hook: (messages = input()) => hooks.get("context_with_system")!({ messages }, ctx())!.messages,
    tree: (id: string) => {
      session.branch(id);
      hooks.get("session_tree")!({}, ctx());
    },
    events: () =>
      Array.from(
        buildRuntimeStateFromBranch(session.getBranch()).nudgesByAfterEntryId.values(),
      ).flat(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

type Fixture = ReturnType<typeof fixture>;
function run(test: (f: Fixture) => void) {
  const f = fixture();
  try {
    test(f);
  } finally {
    f.cleanup();
  }
}
function history(s: SessionManager) {
  const head = s.appendMessage(system("head"));
  const u1 = s.appendMessage(userMsg("Completed work. ".repeat(700), 10));
  const a1 = s.appendMessage(assistantMsg("Done", 11));
  const mid = s.appendMessage(system("mid: preserve prompt/tools"));
  const u2 = s.appendMessage(userMsg("Continue", 20));
  return { head, u1, a1, mid, u2 };
}
function fold(s: SessionManager, ids: string[]) {
  s.appendCustomEntry(DCP_CUSTOM_TYPE, {
    version: 1,
    blockId: "a-fold",
    title: "Done",
    summary: "Finished old work",
    priority: 3,
    depth: 0,
    children: ids.map((id) => ({ kind: "message", id })),
    coveredMessageCount: ids.length,
    estimatedSavedChars: 1000,
    createdAt: 100,
  });
}

function measured(tokens: number, stopReason = "stop") {
  return msg({
    ...assistantMsg("Measured", 1),
    stopReason,
    usage: { input: tokens, totalTokens: 0 },
  });
}

describe("context_with_system: freshness after compress", () => {
  it.each([
    { trigger: "critical", tokens: 210_000, steps: 1 },
    { trigger: "soft", tokens: 120_000, steps: 1 },
    { trigger: "iteration", tokens: 120_000, steps: 12 },
  ])(
    "defers $trigger until an assistant measures the folded prompt",
    async ({ trigger, tokens, steps }) => {
      const f = fixture();
      try {
        f.usage = tokens;
        history(f.session);
        // Keep ample compressible yield and a closed batch: only freshness should gate the nudge.
        f.session.appendMessage(assistantMsg("Remaining work. ".repeat(600), 24));
        for (let i = 1; i < steps; i++) f.session.appendMessage(assistantMsg("Step", 24 + i));
        f.session.appendMessage(
          msg({
            ...measured(tokens, "toolUse"),
            content: [{ type: "toolCall", id: "fold", name: "compress", arguments: {} }],
          }),
        );
        expect((await f.compress("fold", "m1", "m2")).details).toMatchObject({
          ok: true,
          alias: "b1",
        });
        f.session.appendMessage(
          toolResultMsg({ toolCallId: "fold", toolName: "compress", text: "ok", timestamp: 30 }),
        );
        const file = f.session.getSessionFile()!;
        const before = readFileSync(file, "utf8");
        const stale = f.hook();
        expect(stale.map(textOf).join(" ")).toContain("[DCP Block #b1");
        expect(reminders(stale)).toEqual([]);
        expect(f.hook()).toEqual(stale);
        expect(f.attempts).toBe(1); // only the block
        expect(readFileSync(file, "utf8")).toBe(before);

        // Same reported value, but a new sample (timestamps need not advance).
        const fresh = f.session.appendMessage(measured(tokens));
        expect(reminders(f.hook())).toHaveLength(1);
        expect(f.events()).toMatchObject([{ trigger, afterEntryId: fresh }]);
      } finally {
        f.cleanup();
      }
    },
  );

  it("rebuilds freshness on resume and /tree; only a retained successful sample counts", () =>
    run((f) => {
      const { u1, a1 } = history(f.session);
      const before = f.session.appendMessage(assistantMsg("Remaining work. ".repeat(600), 24));
      fold(f.session, [u1, a1]);
      const folded = f.session.getLeafId()!;
      f.session = SessionManager.open(f.session.getSessionFile()!, f.session.getSessionDir());
      f.session.appendMessage(assistantMsg("no usage", 26));
      f.session.appendMessage(measured(0));
      f.session.appendMessage(measured(210_000, "error"));
      f.session.appendMessage(measured(210_000, "aborted"));
      const omitted = f.session.appendMessage(measured(210_000));
      f.session.appendContextEdit(omitted, null);
      f.session.appendMessage(userMsg("New request", 27));
      expect(reminders(f.hook())).toEqual([]);
      expect(f.attempts).toBe(0);
      f.tree(before);
      expect(reminders(f.hook())).toHaveLength(1);
      f.tree(folded);
      expect(reminders(f.hook())).toEqual([]);
      f.session.appendMessage(msg({ ...assistantMsg("fresh"), usage: { totalTokens: 210_000 } }));
      expect(reminders(f.hook())).toHaveLength(1);
    }));

  it("stays quiet across consecutive folds and accepts a low fresh reading before later growth", () =>
    run((f) => {
      const { u1, a1 } = history(f.session);
      f.session.appendMessage(assistantMsg("Remaining work. ".repeat(600), 24));
      fold(f.session, [u1, a1]);
      f.session.appendCustomEntry(DCP_CUSTOM_TYPE, {
        version: 1,
        blockId: "another-fold",
        title: "Combined",
        summary: "Finished",
        priority: 3,
        depth: 1,
        children: [{ kind: "block", id: "a-fold" }],
        coveredMessageCount: 2,
        estimatedSavedChars: 500,
        createdAt: 99,
      });
      f.session.appendMessage(userMsg("Continue", 25));
      expect(reminders(f.hook())).toEqual([]);
      f.usage = 5_000;
      f.session.appendMessage(measured(5_000));
      expect(reminders(f.hook())).toEqual([]);
      expect(f.attempts).toBe(0);
      f.usage = 120_000;
      f.session.appendMessage(measured(120_000));
      expect(reminders(f.hook())).toHaveLength(1);
      expect(f.events()[0].trigger).toBe("soft");
    }));

  it("re-arms soft pressure after replacing one block with one, preserving surviving reminders", async () => {
    const f = fixture();
    try {
      f.usage = 120_000;
      const { u1, a1 } = history(f.session);
      fold(f.session, [u1, a1]);
      f.session.appendMessage(measured(120_000));
      f.session.appendMessage(assistantMsg("Remaining work. ".repeat(600), 24));
      const [old] = reminders(f.hook());
      expect(old).toBeDefined();
      f.session.appendMessage(
        msg({
          ...measured(120_000, "toolUse"),
          content: [{ type: "toolCall", id: "refold", name: "compress", arguments: {} }],
        }),
      );
      expect((await f.compress("refold", "b1", "m3")).details).toMatchObject({
        ok: true,
        alias: "b2",
      });
      f.session.appendMessage(
        toolResultMsg({ toolCallId: "refold", toolName: "compress", text: "ok", timestamp: 30 }),
      );
      expect(reminders(f.hook())).toEqual([old]);
      f.session.appendMessage(measured(120_000));
      expect(reminders(f.hook())).toHaveLength(2);
      expect(f.events().map((event) => event.trigger)).toEqual(["soft", "soft"]);
    } finally {
      f.cleanup();
    }
  });
});

describe("context_with_system: durable pressure reminders", () => {
  it("aligns interior omissions and latest replacements without reassigning raw aliases", () =>
    run((f) => {
      const { a1 } = history(f.session);
      const failed = f.session.appendMessage(calls("bad"));
      const failedResult = f.session.appendMessage(result("bad"));
      f.session.appendMessage(assistantMsg("Recovered", 24));
      f.session.appendMessage(userMsg("Next", 25));
      f.session.appendContextEdit(failed, null);
      f.session.appendContextEdit(failedResult, null);
      f.session.appendContextEdit(a1, null);
      f.session.appendContextEdit(a1, { content: "replacement" });
      f.usage = 0;
      const out = f.hook();
      expect(out.map(textOf)).toEqual([
        "head",
        expect.stringMatching(/@m1@$/),
        "replacement\n@m2@",
        "mid: preserve prompt/tools",
        "Continue\n@m3@",
        "Recovered\n@m6@",
        "Next\n@m7@",
      ]);
      expect(f.attempts).toBe(0);
    }));

  it("honors built-in compaction's retained range and discards events with trimmed anchors", () =>
    run((f) => {
      const { a1, u2 } = history(f.session);
      f.hook();
      const kept = f.session.appendMessage(userMsg("Kept", 30));
      f.session.appendContextEdit(a1, null);
      f.session.appendCompaction("native summary", kept, 210_000);
      f.usage = 0;
      const out = f.hook();
      expect(out.map((m) => m.role)).toEqual(["system", "compactionSummary", "user"]);
      expect(textOf(out.at(-1))).toBe("Kept\n@m4@");
      expect(f.events()[0].afterEntryId).toBe(u2);
      expect(reminders(out)).toEqual([]);
    }));

  it("preserves system/tool state, defers a partial batch, and appends after c1/c2/c3", () =>
    run((f) => {
      history(f.session);
      expect(f.hooks.has("context")).toBe(false);
      f.session.appendMessage(calls("c1", "c2", "c3"));
      f.session.appendMessage(result("c1"));
      expect(reminders(f.hook())).toEqual([]);
      f.session.appendMessage(result("c2"));
      const anchor = f.session.appendMessage(result("c3"));
      const input = f.input();
      const toolPatch = { name: "read", description: "Reads", parameters: { type: "object" } };
      const patched = input.map((m) =>
        m.role === "system" ? { ...m, toolsAdded: [toolPatch] } : m,
      );
      const out = f.hook(patched);
      expect(out[0]).toEqual(patched[0]);
      expect(out[3]).toEqual(patched[3]);
      expect(out.slice(-5).map((m) => m.role)).toEqual([
        "assistant",
        "toolResult",
        "toolResult",
        "toolResult",
        "user",
      ]);
      const [event] = f.events();
      expect(event).toMatchObject({
        afterEntryId: anchor,
        deliveryStrategy: "user-event",
        trigger: "critical",
      });
      expect(out.at(-1)).toEqual({
        role: "user",
        content: [{ type: "text", text: event.text }],
        timestamp: event.createdAt,
      });
      const jsonl = readFileSync(f.session.getSessionFile()!, "utf8");
      expect(jsonl.split("\n").filter((line) => line.includes(DCP_NUDGE_CUSTOM_TYPE))).toHaveLength(
        1,
      );
      expect(f.input()).toEqual(input);
    }));

  it("replays precisely across a quiet turn and repeated/omitted attempts without another write", () =>
    run((f) => {
      const { u2 } = history(f.session);
      const sent = f.hook();
      expect(f.hook()).toEqual(sent);
      const failed = f.session.appendMessage(calls("failed"));
      const bad = f.session.appendMessage(result("failed"));
      f.session.appendContextEdit(failed, null);
      f.session.appendContextEdit(bad, null);
      expect(f.hook()).toEqual(sent);
      expect(f.events().map((event) => event.afterEntryId)).toEqual([u2]);
      const freshCall = f.session.appendMessage(calls("fresh"));
      const freshResult = f.session.appendMessage(result("fresh"));
      f.usage = 0;
      const next = f.hook();
      expect(JSON.stringify(next.slice(0, sent.length))).toBe(JSON.stringify(sent));
      f.session.appendContextEdit(freshCall, null);
      f.session.appendContextEdit(freshResult, null);
      expect(f.attempts).toBe(1);
    }));

  it("does not write on a recovery boundary whose newly visible tail had no event", () =>
    run((f) => {
      history(f.session);
      f.usage = 0;
      expect(reminders(f.hook())).toEqual([]);
      const failed = f.session.appendMessage(calls("failed"));
      const bad = f.session.appendMessage(result("failed"));
      f.session.appendContextEdit(failed, null);
      f.session.appendContextEdit(bad, null);
      f.usage = 210_000;
      expect(reminders(f.hook())).toEqual([]);
      expect(f.attempts).toBe(0);
      f.session.appendMessage(userMsg("New boundary", 30));
      expect(reminders(f.hook())).toHaveLength(1);
    }));

  it("reclaims a folded anchor without moving an event attached to a surviving message", () =>
    run((f) => {
      const { u1, a1, u2 } = history(f.session);
      f.hook();
      const a2 = f.session.appendMessage(assistantMsg("done again", 24));
      f.session.appendMessage(userMsg("Third", 25));
      f.hook();
      const [old, live] = f.events();
      f.usage = 0;
      fold(f.session, [u1, a1, u2, a2]);
      const out = f.hook();
      expect(reminders(out).map(textOf)).toEqual([live.text]);
      expect(textOf(out.at(-2))).toContain("Third\n@m5@");
      expect(f.events()).toEqual([old, live]);
      expect(f.attempts).toBe(2);
    }));

  it("resumes from disk and forks either side without leaking the event to its sibling", () =>
    run((f) => {
      const { u2 } = history(f.session);
      const sent = f.hook();
      const eventLeaf = f.session.getLeafId()!;
      const file = f.session.getSessionFile()!;
      f.usage = 0;
      f.session = SessionManager.open(file, f.session.getSessionDir());
      expect(f.hook()).toEqual(sent);
      f.tree(u2);
      const sibling = f.session.appendMessage(assistantMsg("other branch", 31));
      expect(reminders(f.hook())).toEqual([]);
      f.tree(eventLeaf);
      expect(f.hook()).toEqual(sent);
      f.session.createBranchedSession(eventLeaf);
      expect(f.hook()).toEqual(sent);
      const dir = f.session.getSessionDir();
      f.session = SessionManager.open(file, dir);
      f.session.createBranchedSession(sibling);
      expect(reminders(f.hook())).toEqual([]);
      expect(f.attempts).toBe(1);
    }));

  it("preserves folds and durable reminders across pi-bump's historical Continue conversion", () =>
    run((f) => {
      const { u1, a1 } = history(f.session);
      f.hook(); // Persist an event on m3 before continuing.
      const [event] = f.events();
      fold(f.session, [u1, a1]);
      f.session.appendCustomMessageEntry("__invisible_continue", "", false, {});
      const bump = (messages: AgentMessage[], timestamp: number): AgentMessage[] =>
        messages.map((m) =>
          m.role === "custom" && m.customType === "__invisible_continue"
            ? userMsg("Continue", timestamp)
            : m,
        );

      const input = bump(f.input(), 100);
      const before = structuredClone(input);
      const projected = f.hook(input);
      expect(input).toEqual(before);
      expect(projected.map(textOf).join("\n")).toContain("[DCP Block #b1");
      expect(projected.map(textOf).join("\n")).not.toContain("Completed work.");
      expect(reminders(projected).map(textOf)).toEqual([event.text]);
      expect(projected.at(-1)).toEqual(userMsg("Continue", 100));
      expect(f.hook(bump(f.input(), 101)).at(-1)).toEqual(userMsg("Continue", 101));
      expect(f.attempts).toBe(1); // Unmatched tail cannot anchor a durable event.

      f.session.appendMessage(assistantMsg("Resumed", 102));
      f.session.appendCustomMessageEntry("__invisible_continue", "", false, {});
      f.session.appendMessage(assistantMsg("Resumed again", 103));
      f.session.appendMessage(userMsg("Next", 104));
      f.usage = 0;
      const next = f.hook(bump(f.input(), 105));
      expect(next.filter((m) => textOf(m) === "Continue")).toHaveLength(2);
      expect(next.map(textOf)).toContain("Resumed\n@m4@");
      expect(next.map(textOf)).toContain("Resumed again\n@m5@");
      expect(textOf(next.at(-1))).toBe("Next\n@m6@");
      expect(reminders(next).map(textOf)).toEqual([event.text]);
    }));

  it("folds inserted messages inside the inclusive range and preserves outside messages in order", () =>
    run((f) => {
      const { u1, a1 } = history(f.session);
      fold(f.session, [u1, a1]);
      f.usage = 0;
      const messages = f.input();
      const prefix = userMsg("foreign prefix", 42);
      const inside = userMsg("foreign inside", 43);
      const suffix = userMsg("foreign suffix", 44);
      const shifted = [messages[0], prefix, messages[1], inside, ...messages.slice(2), suffix];
      const out = f.hook(shifted);
      expect(out.map(textOf)).toEqual([
        "head",
        "foreign prefix",
        expect.stringContaining("[DCP Block #b1"),
        "mid: preserve prompt/tools",
        "Continue\n@m3@",
        "foreign suffix",
      ]);
      expect(out.filter((m) => [42, 43, 44].includes(m.timestamp))).toEqual([prefix, suffix]);
      expect(shifted).toContain(inside);
      expect(f.attempts).toBe(0);
    }));

  it("compresses across a persisted invisible Continue with the real compress tool, including on resume", async () => {
    const f = fixture();
    try {
      f.usage = 0;
      f.session.appendMessage(system("head"));
      f.session.appendMessage(userMsg("First task", 10));
      f.session.appendMessage(assistantMsg("First result", 11));
      f.session.appendCustomMessageEntry("__invisible_continue", "", false, {});
      f.session.appendMessage(assistantMsg("Second result", 12));
      f.session.appendCustomMessageEntry("__invisible_continue", "", false, {});
      f.session.appendMessage(userMsg("Next task", 13));
      const callId = "compress-cross";
      f.session.appendMessage(
        msg({
          role: "assistant",
          timestamp: 14,
          content: [
            {
              type: "toolCall",
              id: callId,
              name: "compress",
              arguments: { startId: "m1", endId: "m3" },
            },
          ],
        }),
      );
      const bump = (messages: AgentMessage[], timestamp: number): AgentMessage[] =>
        messages.map((m) =>
          m.role === "custom" && m.customType === "__invisible_continue"
            ? userMsg("Continue", timestamp)
            : m,
        );
      const before = f.hook(bump(f.input(), 90));
      expect(before.filter((m) => textOf(m) === "Continue")).toHaveLength(2);
      const compressed = await f.compress(callId, "m1", "m3");
      expect(compressed.isError).not.toBe(true);
      expect(compressed.details).toMatchObject({ ok: true, alias: "b1", coveredMessageCount: 3 });
      f.session.appendMessage(
        toolResultMsg({
          toolCallId: callId,
          toolName: "compress",
          text: "compressed",
          timestamp: 15,
        }),
      );

      const check = (timestamp: number) => {
        const input = bump(f.input(), timestamp);
        const projected = f.hook(input);
        expect(projected.map(textOf)).toEqual([
          "head",
          expect.stringContaining("[DCP Block #b1"),
          "Continue",
          "Next task\n@m4@",
          "@m5@",
          "compressed\n@m6@",
        ]);
        expect(projected[2]).toEqual(userMsg("Continue", timestamp));
        expect(input.filter((m) => textOf(m) === "Continue")).toHaveLength(2);
      };
      check(91);
      const file = f.session.getSessionFile()!;
      f.session = SessionManager.open(file, f.session.getSessionDir());
      check(92);
    } finally {
      f.cleanup();
    }
  });

  it("preserves system/tool control messages inside a folded conversation interval", () =>
    run((f) => {
      const { u1, a1, u2 } = history(f.session);
      fold(f.session, [u1, a1, u2]);
      f.usage = 0;
      const input = f.input();
      const mid = input[3];
      const projected = f.hook(input);
      expect(projected.map(textOf)).toEqual([
        "head",
        expect.stringContaining("[DCP Block #b1"),
        "mid: preserve prompt/tools",
      ]);
      expect(projected.at(-1)).toEqual(mid);
    }));

  it("disambiguates timestamp collisions by content and rejects indistinguishable duplicates", () =>
    run((f) => {
      history(f.session);
      f.usage = 0;
      const messages = f.input();
      const foreign = userMsg("foreign at same timestamp", 20);
      const shifted = [...messages.slice(0, -1), foreign, messages.at(-1)!];
      const out = f.hook(shifted);
      expect(out.at(-2)).toEqual(foreign);
      expect(textOf(out.at(-1))).toBe("Continue\n@m3@");
      const duplicate = [...messages, structuredClone(messages.at(-1)!)];
      expect(f.hook(duplicate)).toBe(duplicate);
      expect(f.attempts).toBe(0);
    }));

  it("retains content-only transforms on unique identities without tagging injected messages", () =>
    run((f) => {
      history(f.session);
      f.usage = 0;
      const messages = f.input();
      const edited = userMsg("edited by earlier context hook", 20);
      const input = [...messages.slice(0, -1), userMsg("Continue", 90), edited];
      const out = f.hook(input);
      expect(out.at(-2)).toEqual(userMsg("Continue", 90));
      expect(textOf(out.at(-1))).toBe("edited by earlier context hook\n@m3@");
    }));

  it("leaves missing or reordered durable identities unchanged and never emits before a successful append", () =>
    run((f) => {
      history(f.session);
      const messages = f.input();
      const missing = messages.slice(0, -1);
      expect(f.hook(missing)).toBe(missing);
      const reordered = [messages[0], messages[2], messages[1], ...messages.slice(3)];
      expect(f.hook(reordered)).toBe(reordered);
      expect(f.attempts).toBe(0);
      f.failing = true;
      f.usage = 120_000;
      expect(reminders(f.hook())).toEqual([]);
      expect(f.events()).toEqual([]);
      f.failing = false;
      expect(reminders(f.hook())).toHaveLength(1);
      expect(f.attempts).toBe(2);
    }));

  it("validates event schema and keeps the first duplicate; never treats event entries as messages", () =>
    run((f) => {
      history(f.session);
      const sent = f.hook();
      const [event] = f.events();
      const append = (data: Partial<DcpNudgeEventV1>) =>
        f.session.appendCustomEntry(DCP_NUDGE_CUSTOM_TYPE, data);
      append({ ...event, text: `${marker}other</dcp-system-reminder>` });
      append({ ...event, requestKey: "bad-version", version: 2 as 1 });
      append({ ...event, requestKey: "bad-body", text: "bad" });
      append({
        ...event,
        requestKey: "bad-observation",
        observation: { ...event.observation!, tokens: -1 },
      });
      expect(f.events()).toEqual([event]);
      expect(f.hook()).toEqual(sent);
    }));

  it("replays distinct reminders at the same anchor in append order", () =>
    run((f) => {
      history(f.session);
      f.hook();
      const [event] = f.events();
      const second = {
        ...event,
        requestKey: "second",
        text: marker + "second</dcp-system-reminder>",
      };
      f.session.appendCustomEntry(DCP_NUDGE_CUSTOM_TYPE, second);
      expect(reminders(f.hook()).map(textOf)).toEqual([event.text, second.text]);
    }));

  it("persists compatible post-tool tail-append and retains user-reminder anti-echo behavior", () =>
    run((f) => {
      history(f.session);
      f.session.appendMessage(calls("c1"));
      f.session.appendMessage(result("c1"));
      f.compat = true;
      const out = f.hook();
      expect(out.at(-1)?.role).toBe("toolResult");
      expect(reminders(out)).toEqual([out.at(-1)]);
      const [event] = f.events();
      expect(event.deliveryStrategy).toBe("tail-append");
      f.compat = false;
      expect(f.hook()).toEqual(out);
      const standalone = userMsg(event.text);
      expect(stripAssistantMessageEcho(standalone)).toBe(standalone);
      expect(
        textOf(
          stripAssistantMessageEcho(
            assistantMsg(`Before
${event.text}
After`),
          ),
        ),
      ).toBe("Before\n\nAfter");
      expect(DCP_SYSTEM_PROMPT).toContain("latest visible ID space");
    }));

  it("persists and replays reminders in SessionManager.inMemory() sessions", () =>
    run((f) => {
      f.session = SessionManager.inMemory();
      history(f.session);
      const first = f.hook();
      expect(reminders(first)).toHaveLength(1);
      expect(f.events()).toHaveLength(1);
      f.usage = 0;
      expect(f.hook()).toEqual(first);
      expect(f.attempts).toBe(1);
    }));
});
