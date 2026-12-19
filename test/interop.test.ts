import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  SessionEntry,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import piDcpExtension from "../src/index.ts";
import { DCP_USER_ORIGIN_CUSTOM_TYPE } from "../src/protocol.ts";

type AnyRecord = Record<string, unknown>;

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  details: AnyRecord | undefined;
  isError: boolean | undefined;
}

/**
 * Lightweight in-memory Pi Runtime Harness supporting branching (/tree, /undo),
 * chained context & tool_result hooks, and zero-coupling multi-extension execution.
 */
class MockPiRuntime {
  private entries = new Map<string, SessionEntry>();
  private insertionOrder: SessionEntry[] = [];
  private leafId: string | null = null;
  private tools = new Map<string, ToolDefinition<AnyRecord, AnyRecord>>();
  private commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  private listeners = new Map<
    string,
    Array<(event: AnyRecord, ctx: ExtensionContext) => unknown>
  >();
  private nextId = 1;
  public statusText: string | undefined;
  public activeTools: string[] | undefined;
  public contextUsage: { tokens: number; contextWindow: number; percent: number } | undefined;

  public readonly api: ExtensionAPI;
  public readonly sessionManager: ExtensionContext["sessionManager"];
  public readonly ctx: ExtensionContext;

  constructor(private readonly sessionDir: string) {
    // SAFETY: the harness implements the read-only subset of SessionManager that
    // both extensions use (cwd/dir/id/file/entries/branch/leaf).
    this.sessionManager = {
      getCwd: () => this.sessionDir,
      getSessionDir: () => this.sessionDir,
      getSessionId: () => "integration-sess",
      getSessionFile: () => path.join(this.sessionDir, "integration.jsonl"),
      getEntries: () => [...this.insertionOrder],
      getEntry: (id: string) => this.entries.get(id),
      getBranch: (fromId?: string) => {
        const target = fromId ?? this.leafId;
        const chain: SessionEntry[] = [];
        let cursor = target ? this.entries.get(target) : undefined;
        while (cursor) {
          chain.push(cursor);
          cursor = cursor.parentId ? this.entries.get(cursor.parentId) : undefined;
        }
        return chain.reverse();
      },
      getLeafId: () => this.leafId,
    } as unknown as ExtensionContext["sessionManager"];

    // SAFETY: only the UI surface DCP touches (notify/setStatus) is implemented.
    this.ctx = {
      cwd: this.sessionDir,
      mode: "tui",
      hasUI: true,
      ui: {
        notify: () => {},
        setStatus: (_key: string, text: string | undefined) => {
          this.statusText = text;
        },
      },
      sessionManager: this.sessionManager,
      getContextUsage: () => this.contextUsage,
    } as unknown as ExtensionContext;

    // SAFETY: only the registration surface the extensions under test use is implemented.
    this.api = {
      getActiveTools: () =>
        this.activeTools ? [...this.activeTools] : ["read", "bash", "compress"],
      registerCommand: (name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
        this.commands.set(name, options);
      },
      registerTool: (def: ToolDefinition<AnyRecord, AnyRecord>) => {
        this.tools.set(def.name, def);
      },
      appendEntry: (customType: string, data: unknown) => {
        this.appendRaw({
          type: "custom",
          id: `c_${this.nextId++}`,
          parentId: this.leafId,
          timestamp: new Date().toISOString(),
          customType,
          data,
        } as SessionEntry);
      },
      on: (event: string, handler: (event: AnyRecord, ctx: ExtensionContext) => unknown) => {
        const list = this.listeners.get(event) ?? [];
        list.push(handler);
        this.listeners.set(event, list);
        return () => {
          const idx = list.indexOf(handler);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
    } as unknown as ExtensionAPI;
  }

  private appendRaw(entry: SessionEntry): SessionEntry {
    this.entries.set(entry.id, entry);
    this.insertionOrder.push(entry);
    this.leafId = entry.id;
    return entry;
  }

  appendMessage(message: AgentMessage): SessionEntry {
    return this.appendRaw({
      type: "message",
      id: `m_entry_${this.nextId++}`,
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      message,
    } as SessionEntry);
  }

  async edit(targetId: string) {
    this.appendRaw({
      type: "context_edit",
      id: "edit_" + this.nextId++,
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      targetId,
      replacement: { content: "modified" },
    } as SessionEntry);
  }

  async navigateTree(targetLeafId: string | null): Promise<void> {
    const oldLeafId = this.leafId;
    this.leafId = targetLeafId;
    for (const h of this.listeners.get("session_tree") ?? []) {
      await h({ newLeafId: targetLeafId, oldLeafId }, this.ctx);
    }
  }

  async emitSessionStart(): Promise<void> {
    for (const h of this.listeners.get("session_start") ?? []) {
      await h({ reason: "startup" }, this.ctx);
    }
  }

  async emitInput(text: string, source: "interactive" | "rpc" | "extension"): Promise<void> {
    for (const h of this.listeners.get("input") ?? []) {
      await h({ type: "input", text, source }, this.ctx);
    }
  }

  async emitMessageEnd(message: AgentMessage): Promise<void> {
    for (const h of this.listeners.get("message_end") ?? []) {
      await h({ type: "message_end", message }, this.ctx);
    }
  }

  async emitTurnStart(): Promise<void> {
    for (const h of this.listeners.get("turn_start") ?? []) {
      await h({ type: "turn_start" }, this.ctx);
    }
  }

  async runContextHook(): Promise<AgentMessage[]> {
    let messages: AgentMessage[] = this.sessionManager
      .getBranch()
      .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
      .map((e) => structuredClone(e.message));

    for (const h of this.listeners.get("context_with_system") ?? []) {
      const res = (await h({ messages }, this.ctx)) as { messages?: AgentMessage[] } | undefined;
      if (res && Array.isArray(res.messages)) {
        messages = res.messages;
      }
    }
    return messages;
  }

  async callTool(
    name: string,
    params: AnyRecord,
    toolCallId = `tc_${this.nextId++}`,
    options?: {
      assistantBlocks?: unknown[];
      parentToolCallId?: string;
      duringExecution?: () => Promise<void>;
    },
  ): Promise<ToolCallResult> {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);

    const transcriptCallId = options?.parentToolCallId ?? toolCallId;
    const content = options?.assistantBlocks ?? [
      {
        type: "toolCall",
        id: transcriptCallId,
        name: options?.parentToolCallId ? "codemode" : name,
        arguments: params,
      },
    ];
    // Simulate Pi persisting the assistant turn before tool execution
    this.appendMessage({
      role: "assistant",
      content,
    } as unknown as AgentMessage);

    for (const h of this.listeners.get("tool_call") ?? []) {
      await h(
        {
          toolName: name,
          toolCallId,
          parentToolCallId: options?.parentToolCallId,
          input: params,
        },
        this.ctx,
      );
    }

    // SAFETY: this.ctx implements the hook-facing surface; tool execution in the
    // harness never touches the extra tools/executeTool members.
    const toolCtx = this.ctx as unknown as ExtensionToolContext;
    const pending = tool.execute(toolCallId, params, undefined, undefined, toolCtx);
    if (options?.duringExecution) await options.duringExecution();
    const executed = (await pending) as {
      content: Array<{ type: "text"; text: string }>;
      details?: AnyRecord;
      isError?: boolean;
    };

    let event = {
      toolName: name,
      toolCallId,
      input: params,
      content: executed.content,
      details: executed.details,
      isError: executed.isError ?? false,
    };

    for (const h of this.listeners.get("tool_result") ?? []) {
      const patch = (await h(event, this.ctx)) as
        | { content?: typeof event.content; details?: unknown; isError?: boolean }
        | undefined;
      if (patch) {
        event = {
          ...event,
          content: patch.content ?? event.content,
          details: (patch.details !== undefined ? patch.details : event.details) as
            | AnyRecord
            | undefined,
          isError: patch.isError !== undefined ? patch.isError : event.isError,
        };
      }
    }

    const result: ToolCallResult = {
      content: event.content,
      details: event.details,
      isError: event.isError,
    };

    this.appendMessage({
      role: "toolResult",
      toolCallId,
      toolName: name,
      content: result.content,
      details: result.details,
      isError: result.isError ?? false,
    } as unknown as AgentMessage);

    return result;
  }

  getCommandNames(): string[] {
    return [...this.commands.keys()];
  }

  getToolNames(): string[] {
    return Array.from(this.tools.keys());
  }
}

/**
 * The cross-plugin test needs a sibling pi-session-search checkout. Keep the two
 * repositories independently cloneable: point PI_SESSION_SEARCH_PATH at a local
 * checkout, or place this repo next to pi-session-search.
 */
const siblingRoot =
  process.env.PI_SESSION_SEARCH_PATH ??
  path.resolve(import.meta.dirname, "..", "..", "pi-session-search");
const siblingEntry = path.join(siblingRoot, "src", "index.ts");
const hasSibling = fs.existsSync(siblingEntry);

async function loadSessionSearchExtension(): Promise<(pi: ExtensionAPI) => void> {
  const mod = (await import(/* @vite-ignore */ pathToFileURL(siblingEntry).href)) as {
    default: (pi: ExtensionAPI) => void;
  };
  return mod.default;
}

describe("end-to-end integration: pi-dcp standalone", () => {
  it("registers only `compress` and uses zero-injection line-prefix by default without any helper extension", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-int-standalone-"));
    try {
      const runtime = new MockPiRuntime(tmpDir);
      piDcpExtension(runtime.api);
      await runtime.emitSessionStart();

      expect(runtime.getToolNames()).toEqual(["compress"]);
      expect(runtime.getCommandNames()).toContain("dcp");

      runtime.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Investigate TokenRefreshTimeout in src/auth/refresh.ts" }],
      } as unknown as AgentMessage);

      const projected = await runtime.runContextHook();
      expect(projected.length).toBe(1);
      expect(JSON.stringify(projected[0])).not.toContain("@m1@");
      expect(JSON.stringify(projected[0])).toContain("Investigate TokenRefreshTimeout");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("inline references: real compress integration", () => {
  it.each(["navigation", "replacement"])(
    "rejects stale inline summaries on %s during evaluation",
    async (change) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-switch-"));
      try {
        fs.mkdirSync(path.join(dir, ".pi"));
        fs.writeFileSync(
          path.join(dir, ".pi", "pi-dcp.json"),
          JSON.stringify({ locator: { mode: "seq" }, inlineReferences: { enabled: true } }),
        );
        const runtime = new MockPiRuntime(dir);
        piDcpExtension(runtime.api);
        await runtime.emitSessionStart();
        const fork = runtime.appendMessage({ role: "user", content: "original", timestamp: 1 });
        await runtime.runContextHook();
        const result = await runtime.callTool(
          "compress",
          { startId: "m1", endId: "m1", title: "stale", summary: "![[m1]]" },
          "stale-call",
          {
            duringExecution: () =>
              change === "navigation" ? runtime.navigateTree(fork.id) : runtime.edit(fork.id),
          },
        );
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain(
          change === "navigation" ? "Session or branch changed" : "Compression range changed",
        );
        expect(
          runtime.sessionManager
            .getEntries()
            .some((entry) => entry.type === "custom" && entry.customType === "pi-dcp:block"),
        ).toBe(false);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("persists materialized Markdown once, scopes it to the visible range, and keeps failures non-fatal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-inline-"));
    try {
      fs.mkdirSync(path.join(dir, ".pi"));
      fs.writeFileSync(
        path.join(dir, ".pi", "pi-dcp.json"),
        JSON.stringify({ locator: { mode: "seq" }, inlineReferences: { enabled: true } }),
      );
      const runtime = new MockPiRuntime(dir);
      piDcpExtension(runtime.api);
      await runtime.emitSessionStart();
      runtime.appendMessage({
        role: "user",
        content: "original instruction",
        timestamp: 1,
      } as AgentMessage);
      runtime.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "FAIL parser\n![[m1]]" }],
        timestamp: 2,
      } as unknown as AgentMessage);
      const fork = runtime.appendMessage({
        role: "user",
        content: "outside",
        timestamp: 3,
      } as AgentMessage);
      await runtime.runContextHook();

      const first = await runtime.callTool("compress", {
        startId: "m1",
        endId: "m2",
        title: "first",
        summary: "![[m2]] | ![[match(m2, /FAIL.*/ )]] | ![[match(m2, /missing/)]] | ![[m3]]",
      });
      expect(first.isError).toBeFalsy();
      expect(first.details?.inlineDiagnostics).toEqual([
        { code: "no_match", id: "m2" },
        { code: "unresolved", id: "m3" },
      ]);
      const rawBlocks = () =>
        runtime.sessionManager
          .getBranch()
          .filter(
            (e): e is Extract<SessionEntry, { type: "custom" }> =>
              e.type === "custom" && e.customType === "pi-dcp:block",
          )
          .map((e) => e.data as { version: number; summary: string });
      expect(rawBlocks()[0]).toMatchObject({
        version: 1,
        summary: "FAIL parser\n![[m1]] | FAIL parser |  | ![[m3]]",
      });
      await runtime.runContextHook();
      const merged = await runtime.callTool("compress", {
        startId: "b1",
        endId: "m3",
        title: "merged",
        summary: "![[b1]] / ![[m3]]",
      });
      expect(merged.isError).toBeFalsy();
      expect(rawBlocks()[1].summary).toBe(
        "FAIL parser\n![[m1]] | FAIL parser |  | ![[m3]] / outside",
      );

      // Restore a branch, but deliberately do not project it. A stale alias cannot be used.
      await runtime.navigateTree(fork.id);
      const withoutSnapshot = await runtime.callTool("compress", {
        startId: "m1",
        endId: "m2",
        title: "new branch",
        summary: "![[m2]]",
      });
      expect(withoutSnapshot.isError).toBeFalsy();
      expect(rawBlocks()[0].summary).toBe("![[m2]]");

      await runtime.navigateTree(fork.id);
      fs.writeFileSync(
        path.join(dir, ".pi", "pi-dcp.json"),
        JSON.stringify({ locator: { mode: "seq" }, inlineReferences: { enabled: false } }),
      );
      await runtime.emitSessionStart();
      await runtime.runContextHook();
      const disabled = await runtime.callTool("compress", {
        startId: "m1",
        endId: "m2",
        title: "disabled",
        summary: "![[m2]]",
      });
      expect(disabled.isError).toBeFalsy();
      expect(disabled.details?.inlineDiagnostics).toBeUndefined();
      expect(rawBlocks()[0].summary).toBe("![[m2]]");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports ![[mN.text]] and ![[self]] across direct/codemode calls, echo stripping, composition, and failure boundaries", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-self-"));
    try {
      fs.mkdirSync(path.join(dir, ".pi"));
      fs.writeFileSync(
        path.join(dir, ".pi", "pi-dcp.json"),
        JSON.stringify({ locator: { mode: "seq" }, inlineReferences: { enabled: true } }),
      );
      const runtime = new MockPiRuntime(dir);
      piDcpExtension(runtime.api);
      await runtime.emitSessionStart();

      runtime.appendMessage({
        role: "user",
        content: "Keep exact constraints",
        timestamp: 1,
      } as AgentMessage);
      runtime.appendMessage({
        role: "assistant",
        content: [
          { type: "text", text: "Root cause in `query.py`" },
          {
            type: "toolCall",
            id: "tc_prev",
            name: "codemode",
            arguments: { code: "console.log('giant script')" },
          },
        ],
        timestamp: 2,
      } as unknown as AgentMessage);
      const checkpoint = runtime.appendMessage({
        role: "toolResult",
        toolCallId: "tc_prev",
        toolName: "codemode",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        timestamp: 3,
      } as unknown as AgentMessage);

      const rawBlocks = () =>
        runtime.sessionManager
          .getBranch()
          .filter(
            (e): e is Extract<SessionEntry, { type: "custom" }> =>
              e.type === "custom" && e.customType === "pi-dcp:block",
          )
          .map((e) => e.data as { summary: string });

      // 1. Direct ![[self]] with Markdown backticks + echo stripping + single-pass ![[m1]] & ![[m2.text]] composition + non-recursive ![[self]]
      await runtime.runContextHook();
      const selfBody = [
        "User: ![[m1]]",
        "Note: ![[m2.text]]",
        "```ts",
        "const x = `keep ${backticks}`;",
        "```",
        "Literal self: ![[self]]",
        "@m99@",
      ].join("\n");
      const direct = await runtime.callTool(
        "compress",
        { startId: "m1", endId: "m3", title: "direct self", summary: " ![[self]] " },
        "tc_direct",
        {
          assistantBlocks: [
            { type: "thinking", thinking: "internal reasoning" },
            { type: "text", text: selfBody },
            { type: "toolCall", id: "tc_direct", name: "compress", arguments: {} },
          ],
        },
      );
      expect(direct.isError).toBeFalsy();
      expect(direct.details?.inlineDiagnostics).toEqual([{ code: "unresolved", id: "self" }]);
      expect(rawBlocks()[0].summary).toBe(
        [
          "User: Keep exact constraints",
          "Note: Root cause in `query.py`",
          "```ts",
          "const x = `keep ${backticks}`;",
          "```",
          "Literal self: ![[self]]",
        ].join("\n"),
      );
      expect(rawBlocks()[0].summary).not.toContain("giant script");
      expect(rawBlocks()[0].summary).not.toContain("@m99@");

      // 1b. Composed summary mixing prose, ![[m1]], ![[self]], and ![[match(self, ...)]]
      await runtime.navigateTree(checkpoint.id);
      await runtime.runContextHook();
      const mixed = await runtime.callTool(
        "compress",
        {
          startId: "m1",
          endId: "m3",
          title: "mixed self",
          summary: "User: ![[m1]]\n\n![[self]]\n\nKey line: ![[match(self, /^Fix:.*$/m)]]",
        },
        "tc_mixed",
        {
          assistantBlocks: [
            { type: "text", text: "Notes from ![[m2.text]]\nFix: guard `null` in `query.py`" },
            { type: "toolCall", id: "tc_mixed", name: "compress", arguments: {} },
          ],
        },
      );
      expect(mixed.isError).toBeFalsy();
      expect(mixed.details?.inlineDiagnostics).toBeUndefined();
      expect(rawBlocks()[0].summary).toBe(
        [
          "User: Keep exact constraints",
          "",
          "Notes from Root cause in `query.py`",
          "Fix: guard `null` in `query.py`",
          "",
          "Key line: Fix: guard `null` in `query.py`",
        ].join("\n"),
      );

      // 1c. Escaped/code-span `![[self]]` is literal Markdown and does not require preceding text
      await runtime.navigateTree(checkpoint.id);
      await runtime.runContextHook();
      const codeSpanSelf = await runtime.callTool(
        "compress",
        { startId: "m1", endId: "m3", title: "code span self", summary: "Use `![[self]]` in docs" },
        "tc_codespan",
        {
          assistantBlocks: [
            { type: "toolCall", id: "tc_codespan", name: "compress", arguments: {} },
          ],
        },
      );
      expect(codeSpanSelf.isError).toBeFalsy();
      expect(rawBlocks()[0].summary).toBe("Use `![[self]]` in docs");

      // 2. Nested codemode call (parentToolCallId maps executionId -> assistant codemode toolCall)
      await runtime.navigateTree(checkpoint.id);
      await runtime.runContextHook();
      const nested = await runtime.callTool(
        "compress",
        { startId: "m1", endId: "m3", title: "nested self", summary: "![[self]]" },
        "tc_inner_compress",
        {
          parentToolCallId: "tc_outer_cm",
          assistantBlocks: [
            { type: "text", text: "Earlier text not adjacent" },
            { type: "toolCall", id: "tc_other", name: "read", arguments: {} },
            { type: "text", text: "Adjacent codemode summary with `code`" },
            {
              type: "toolCall",
              id: "tc_outer_cm",
              name: "codemode",
              arguments: { code: "tools.compress(...)" },
            },
          ],
        },
      );
      expect(nested.isError).toBeFalsy();
      expect(rawBlocks()[0].summary).toBe("Adjacent codemode summary with `code`");

      // 3. Failure boundaries: missing text, whitespace-only, thinking between text & call, toolCall between text & call, duplicate ID
      const badCases: Array<{
        label: string;
        blocks: unknown[];
        callId: string;
        expectedMsg: string;
      }> = [
        {
          label: "missing text",
          callId: "tc_bad_1",
          expectedMsg: "Missing visible assistant text",
          blocks: [{ type: "toolCall", id: "tc_bad_1", name: "compress", arguments: {} }],
        },
        {
          label: "whitespace-only text",
          callId: "tc_bad_2",
          expectedMsg: "Missing visible assistant text",
          blocks: [
            { type: "text", text: "   \n\t  " },
            { type: "toolCall", id: "tc_bad_2", name: "compress", arguments: {} },
          ],
        },
        {
          label: "thinking between text and toolCall",
          callId: "tc_bad_3",
          expectedMsg: "Missing visible assistant text",
          blocks: [
            { type: "text", text: "Summary" },
            { type: "thinking", thinking: "intervening" },
            { type: "toolCall", id: "tc_bad_3", name: "compress", arguments: {} },
          ],
        },
        {
          label: "another toolCall between text and toolCall",
          callId: "tc_bad_4",
          expectedMsg: "Missing visible assistant text",
          blocks: [
            { type: "text", text: "Summary" },
            { type: "toolCall", id: "tc_mid", name: "read", arguments: {} },
            { type: "toolCall", id: "tc_bad_4", name: "compress", arguments: {} },
          ],
        },
        {
          label: "duplicate toolCall id",
          callId: "tc_bad_5",
          expectedMsg: "[DCP",
          blocks: [
            { type: "text", text: "Summary A" },
            { type: "toolCall", id: "tc_bad_5", name: "compress", arguments: {} },
            { type: "text", text: "Summary B" },
            { type: "toolCall", id: "tc_bad_5", name: "compress", arguments: {} },
          ],
        },
      ];
      for (const tc of badCases) {
        await runtime.navigateTree(checkpoint.id);
        await runtime.runContextHook();
        const res = await runtime.callTool(
          "compress",
          { startId: "m1", endId: "m3", title: tc.label, summary: "![[self]]" },
          tc.callId,
          { assistantBlocks: tc.blocks },
        );
        expect(res.isError, tc.label).toBe(true);
        expect(res.content[0].text, tc.label).toContain(tc.expectedMsg);
        expect(rawBlocks(), tc.label).toHaveLength(0);
      }

      // 4. Explicit rejection when inlineReferences.enabled is false (pure or mixed, never persists literal "![[self]]"; code spans still pass)
      await runtime.navigateTree(checkpoint.id);
      fs.writeFileSync(
        path.join(dir, ".pi", "pi-dcp.json"),
        JSON.stringify({ locator: { mode: "seq" }, inlineReferences: { enabled: false } }),
      );
      await runtime.emitSessionStart();
      await runtime.runContextHook();
      const disabledSelf = await runtime.callTool(
        "compress",
        { startId: "m1", endId: "m3", title: "disabled self", summary: "Prefix\n![[self]]" },
        "tc_dis",
        {
          assistantBlocks: [
            { type: "text", text: "Should not be used" },
            { type: "toolCall", id: "tc_dis", name: "compress", arguments: {} },
          ],
        },
      );
      expect(disabledSelf.isError).toBe(true);
      expect(disabledSelf.content[0].text).toContain("inlineReferences.enabled");
      expect(rawBlocks()).toHaveLength(0);

      await runtime.navigateTree(checkpoint.id);
      await runtime.runContextHook();
      const disabledCodeSpan = await runtime.callTool(
        "compress",
        { startId: "m1", endId: "m3", title: "disabled code span", summary: "Literal `![[self]]`" },
        "tc_dis_code",
        {
          assistantBlocks: [
            { type: "toolCall", id: "tc_dis_code", name: "compress", arguments: {} },
          ],
        },
      );
      expect(disabledCodeSpan.isError).toBeFalsy();
      expect(rawBlocks()[0].summary).toBe("Literal `![[self]]`");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!hasSibling)("end-to-end integration: pi-session-search + pi-dcp", () => {
  it("supports full lifecycle: 2x compress -> recursive merge -> hallucinated ID recovery -> /undo & /tree -> synchronous recall enrichment", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-int-full-"));
    try {
      fs.mkdirSync(path.join(tmpDir, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, ".pi", "pi-dcp.json"),
        JSON.stringify({ locator: { mode: "seq" } }),
      );
      const runtime = new MockPiRuntime(tmpDir);
      const piSessionSearchExtension = await loadSessionSearchExtension();
      piSessionSearchExtension(runtime.api);
      piDcpExtension(runtime.api);

      expect(runtime.getToolNames().sort()).toEqual(["compress", "session_search"]);
      await runtime.emitSessionStart();

      // Phase 1 conversation (m1..m2)
      runtime.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Investigate TokenRefreshTimeout in src/auth/refresh.ts" }],
      } as unknown as AgentMessage);
      runtime.appendMessage({
        role: "assistant",
        content: [
          { type: "text", text: "Found race condition in TokenRefreshTimeout lock guard." },
        ],
      } as unknown as AgentMessage);

      // Phase 2 conversation (m3..m4)
      runtime.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Patch refresh.ts and run tests" }],
      } as unknown as AgentMessage);
      const checkpointBeforeCompress = runtime.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "Patched refresh.ts and all auth tests pass." }],
      } as unknown as AgentMessage);

      // Verify context projection injects @m1@..@m4@
      const ctxBefore = await runtime.runContextHook();
      expect(ctxBefore.length).toBe(4);
      expect(JSON.stringify(ctxBefore[0])).toContain("@m1@");
      expect(JSON.stringify(ctxBefore[3])).toContain("@m4@");

      // Trigger hallucinated ID error (EC-03) -> verify SSOT & valid preset returned
      const badCall = await runtime.callTool("compress", {
        startId: "m999",
        endId: "m4",
        title: "Bad call",
        summary: "Should fail",
      });
      expect(badCall.isError).toBe(true);
      const badText = badCall.content[0].text;
      expect(badText).toContain("--- Valid ID Space (SSOT) ---");
      expect(badText).toContain("- Safe tail: m1..m4");
      expect(badText).toContain("closed at m4");

      // Compress #1: m1..m2 -> b1
      const c1 = await runtime.callTool("compress", {
        startId: "m1",
        endId: "m2",
        title: "Auth race condition root cause",
        summary: "Identified TokenRefreshTimeout race in src/auth/refresh.ts.",
        priority: 2,
      });
      expect(c1.isError).toBeFalsy();
      expect(c1.content[0].text).toContain("new block #b1");

      // Compress #2: m3..m4 -> b2
      const c2 = await runtime.callTool("compress", {
        startId: "m3",
        endId: "m4",
        title: "Auth patch & verification",
        summary: "Patched refresh.ts and verified tests.",
        priority: 2,
      });
      expect(c2.isError).toBeFalsy();
      expect(c2.content[0].text).toContain("new block #b2");

      // Recursive merge #3: b1..b2 -> b3 (depth: 1)
      const c3 = await runtime.callTool("compress", {
        startId: "b1",
        endId: "b2",
        title: "Auth module milestone",
        summary: "Root-caused and fixed TokenRefreshTimeout end-to-end.",
        priority: 1,
      });
      expect(c3.isError).toBeFalsy();
      expect(c3.content[0].text).toContain("new block #b3");
      expect(c3.content[0].text).toContain("depth: 1");

      // Synchronous recall enrichment via session_search (penetrating b3 -> b1 leaf block!)
      const searchRes = await runtime.callTool("session_search", {
        query: "TokenRefreshTimeout",
      });
      expect(searchRes.isError).toBeFalsy();
      const enrichedText = searchRes.content[0].text;
      expect(enrichedText).toContain("[session_search + DCP Recall]");
      expect(enrichedText).toContain("#b3 (top-level) -> #b1 (leaf)");
      expect(enrichedText).toContain("Found race condition in TokenRefreshTimeout lock guard.");
      expect(searchRes.details?.dcpEnriched).toBe(true);

      // Simulate /undo + /tree back to checkpointBeforeCompress (EC-01 & EC-02)
      await runtime.navigateTree(checkpointBeforeCompress.id);
      const ctxAfterUndo = await runtime.runContextHook();
      // All 4 original messages restored as active, zero DCP blocks present on this branch!
      expect(ctxAfterUndo.length).toBe(4);
      expect(JSON.stringify(ctxAfterUndo[0])).not.toContain("[DCP Block");
      expect(JSON.stringify(ctxAfterUndo[0])).toContain("@m1@");

      // New branch can compress cleanly without any state corruption
      const cNewBranch = await runtime.callTool("compress", {
        startId: "m1",
        endId: "m4",
        title: "New branch summary",
        summary: "Fresh compression on alternate branch.",
      });
      expect(cNewBranch.isError).toBeFalsy();
      expect(cNewBranch.content[0].text).toContain("new block #b1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("standalone: compression UX", () => {
  it("does not write extension origin entries when disabled", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-disabled-"));
    try {
      fs.mkdirSync(path.join(dir, ".pi"));
      fs.writeFileSync(path.join(dir, ".pi", "pi-dcp.json"), JSON.stringify({ enabled: false }));
      const runtime = new MockPiRuntime(dir);
      piDcpExtension(runtime.api);
      await runtime.emitSessionStart();
      const message: AgentMessage = { role: "user", content: "Injected", timestamp: 42 };
      await runtime.emitInput("Injected", "extension");
      await runtime.emitMessageEnd(message);
      const entry = runtime.appendMessage(message);
      await runtime.emitTurnStart();
      await runtime.runContextHook();
      expect(runtime.sessionManager.getBranch()).toEqual([entry]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tracks extension user origin across Pi hook order, auto-closes endId with ![[self]], and gates ![[self]] hint by active tools", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-e2e-ux-"));
    try {
      fs.mkdirSync(path.join(tmpDir, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, ".pi", "pi-dcp.json"),
        JSON.stringify({
          locator: { mode: "seq" },
          inlineReferences: { enabled: true },
          contextLimits: {
            minContextLimit: 50_000,
            maxContextLimit: 100_000,
            minCompressibleTokens: 10,
          },
        }),
      );

      const runtime = new MockPiRuntime(tmpDir);
      piDcpExtension(runtime.api);
      await runtime.emitSessionStart();

      // 1. Real human interactive message (input -> message_end -> appendMessage, exact Pi order)
      const humanMsg = {
        role: "user",
        content: [{ type: "text", text: "Human task: inspect files " + "a".repeat(400) }],
        timestamp: 1001,
      } as unknown as AgentMessage;
      // A consumed extension input with identical text must not steal a later human message.
      await runtime.emitInput("Human task: inspect files " + "a".repeat(400), "extension");
      await runtime.emitInput("Human task: inspect files " + "a".repeat(400), "interactive");
      await runtime.emitMessageEnd(humanMsg);
      runtime.appendMessage(humanMsg);
      await runtime.emitTurnStart();

      // 2. Assistant toolCall + toolResult pair (m2 -> m3)
      runtime.appendMessage({
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_read_1", name: "read", arguments: { path: "foo.ts" } },
        ],
        timestamp: 1002,
      } as unknown as AgentMessage);
      runtime.appendMessage({
        role: "toolResult",
        toolCallId: "tc_read_1",
        toolName: "read",
        content: [{ type: "text", text: "export const x = 1; " + "b".repeat(400) }],
        isError: false,
        timestamp: 1003,
      } as unknown as AgentMessage);

      // 3. Extension-injected user message (sendUserMessage -> source: "extension")
      const extText = "[subagent finished] status ok";
      const extMsg = {
        role: "user",
        content: [{ type: "text", text: extText }],
        timestamp: 1004,
      } as unknown as AgentMessage;
      await runtime.emitInput(extText, "extension");
      await runtime.emitMessageEnd(extMsg);
      const extEntry = runtime.appendMessage(extMsg);
      await runtime.emitTurnStart();

      // Only the extension message gets a pi-dcp:user-origin custom entry
      const originEntries = runtime.sessionManager
        .getBranch()
        .filter((e) => e.type === "custom" && e.customType === DCP_USER_ORIGIN_CUSTOM_TYPE);
      expect(originEntries).toHaveLength(1);
      expect((originEntries[0] as Extract<SessionEntry, { type: "custom" }>).data).toMatchObject({
        entryId: extEntry.id,
        origin: "extension",
      });

      // 4. Context hook without codemode active -> pressure nudge omits ![[self]] tip and hides ext user from User messages
      runtime.activeTools = ["read", "bash", "compress"];
      runtime.contextUsage = { tokens: 70_000, contextWindow: 200_000, percent: 35 };
      const ctxNoCodemode = await runtime.runContextHook();
      const lastNoCodemode = ctxNoCodemode[ctxNoCodemode.length - 1] as {
        content: Array<{ text?: string }>;
      };
      const nudgeNoCodemode = lastNoCodemode.content.map((p) => p.text ?? "").join("");
      expect(nudgeNoCodemode).toContain("<dcp-system-reminder>");
      expect(nudgeNoCodemode).not.toContain("![[self]]");
      expect(nudgeNoCodemode).toContain("- User messages: m1\n");
      expect(nudgeNoCodemode).not.toContain("latest: m4");

      // 5. Next turn WITH codemode active -> ceiling nudge fires and includes ![[self]] tip
      runtime.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "continuing analysis" }],
        timestamp: 1005,
      } as unknown as AgentMessage);
      runtime.activeTools = ["codemode", "compress"];
      runtime.contextUsage = { tokens: 120_000, contextWindow: 200_000, percent: 60 };
      const ctxWithCodemode = await runtime.runContextHook();
      const lastWithCodemode = ctxWithCodemode[ctxWithCodemode.length - 1] as {
        content: Array<{ text?: string }>;
      };
      const nudgeWithCodemode = lastWithCodemode.content.map((p) => p.text ?? "").join("");
      expect(nudgeWithCodemode).toContain("<dcp-system-reminder>");
      expect(nudgeWithCodemode).toContain("Context budget exceeded: 120.0k / 100.0k tokens");
      expect(nudgeWithCodemode).toContain('summary: "![[self]]"');

      // 6. Real compress call splits toolCall (m2) from toolResult (m3) while also using ![[self]] (async path!)
      const autoRes = await runtime.callTool(
        "compress",
        {
          startId: "m1",
          endId: "m2",
          title: "Initial read",
          summary: "![[self]]",
        },
        "tc_auto_self",
        {
          assistantBlocks: [
            { type: "text", text: "Read foo.ts and confirmed export x = 1." },
            {
              type: "toolCall",
              id: "tc_auto_self",
              name: "compress",
              arguments: {
                startId: "m1",
                endId: "m2",
                title: "Initial read",
                summary: "![[self]]",
              },
            },
          ],
        },
      );
      expect(autoRes.isError).toBeFalsy();
      expect(autoRes.content[0].text).toContain("Compressed (m1..m3) -> new block #b1");
      expect(autoRes.content[0].text).toContain(
        "Note: Auto-expanded endId m2 -> m3 to include matching toolResult(s) (m3) and keep toolCall/toolResult pairs atomic.",
      );
      expect(autoRes.details?.autoExpandedEnd).toEqual({
        requestedEndAlias: "m2",
        actualEndAlias: "m3",
        includedAliases: ["m3"],
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
