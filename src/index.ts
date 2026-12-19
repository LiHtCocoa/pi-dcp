import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { compress, type CompressToolParams } from "./compression.ts";
import {
  DEFAULT_PI_DCP_CONFIG,
  loadPiDcpConfig,
  loadPiDcpConfigWithWarnings,
  type PiDcpConfig,
} from "./config.ts";
import { messageText, stripAssistantMessageEcho } from "./messages.ts";
import { DCP_USER_ORIGIN_CUSTOM_TYPE, Origin, isSessionSearchDetails } from "./protocol.ts";
import { cleanupExpiredRecallFiles, enrichSessionSearchResult } from "./recall-enricher.ts";
import { DcpSession } from "./session.ts";
import { resolveSurfaceFromConfig } from "./surface.ts";

export default function piDcpExtension(pi: ExtensionAPI): void {
  const initialConfig = loadPiDcpConfig();
  const session = new DcpSession(pi, initialConfig);
  const calls = new Map<string, string>();
  let extInputs: string[] = [];

  const reset = () => {
    calls.clear();
    session.reset();
    extInputs = [];
  };

  const flushOrigins = (ctx: ExtensionContext) => {
    if (!session.enabled(ctx)) return (extInputs = []);
    if (!extInputs.length || typeof pi.appendEntry !== "function") return;
    const branch = ctx.sessionManager.getBranch();
    const marked = new Set<string>();
    for (let i = branch.length - 1; i >= 0 && extInputs.length; i--) {
      const e = branch[i];
      if (
        e.type === "custom" &&
        e.customType === DCP_USER_ORIGIN_CUSTOM_TYPE &&
        Check(Origin, e.data)
      ) {
        marked.add(e.data.entryId);
      } else if (e.type === "message" && e.message.role === "user" && !marked.has(e.id)) {
        const idx = extInputs.lastIndexOf(messageText(e.message)?.proseText ?? "");
        if (idx < 0) continue;
        extInputs.splice(idx, 1);
        marked.add(e.id);
        try {
          pi.appendEntry(DCP_USER_ORIGIN_CUSTOM_TYPE, {
            version: 1,
            entryId: e.id,
            origin: "extension",
          });
          session.invalidate();
        } catch {}
      }
    }
  };

  pi.on("input", ({ source, text }, ctx) => {
    if (!session.enabled(ctx)) return;
    if (source === "extension") {
      extInputs.push(text);
      if (extInputs.length > 64) extInputs.shift();
    } else extInputs = extInputs.filter((x) => x !== text);
  });
  pi.on("tool_call", (e) => {
    if (e.parentToolCallId !== undefined)
      calls.set(e.toolCallId, calls.get(e.parentToolCallId) ?? e.parentToolCallId);
  });
  pi.on("tool_execution_end", (e) => {
    calls.delete(e.toolCallId);
  });
  pi.on("turn_start", (_e, ctx) => {
    flushOrigins(ctx);
  });
  pi.on("turn_end", () => {
    calls.clear();
    session.endTurn();
  });

  pi.registerCommand("dcp", {
    description: "Browse current DCP timeline / ID space and compression topics",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const { buildBrowserSnapshot, showDcpBrowser } = await import("./browser.ts");
      const p = session.policy(ctx);
      await showDcpBrowser(
        ctx,
        buildBrowserSnapshot(session.history(ctx), p.enabled, {
          ...p.pressure,
          locatorMode: p.locatorMode,
          visibleBlocks: session.readable(ctx),
        }),
      );
    },
  });

  const syncCompressTool = (config: PiDcpConfig) => {
    const surface = resolveSurfaceFromConfig(config, DEFAULT_PI_DCP_CONFIG.locator.mode);
    pi.registerTool({
      name: surface.tool.name,
      label: surface.tool.label,
      description: surface.tool.description,
      promptSnippet: surface.tool.promptSnippet,
      parameters: surface.tool.parameters,
      executionMode: "sequential",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      async execute(id, params, signal, _onUpdate, ctx) {
        flushOrigins(ctx);
        return compress(session, ctx, calls.get(id) ?? id, params as CompressToolParams, signal);
      },
    });
  };

  pi.on("session_start", async (_e, ctx) => {
    const { config, warnings } = loadPiDcpConfigWithWarnings({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() ?? true,
    });
    session.config = config;
    syncCompressTool(config);
    reset();
    if (ctx.hasUI && warnings.length) {
      ctx.ui.notify(`pi-dcp: ${warnings.length} config warning(s): ${warnings[0]}`, "warning");
    }
    session.refresh(ctx);
    void cleanupExpiredRecallFiles(config.recall.tempFileRetentionDays);
  });

  pi.on("session_tree", async (_e, ctx) => {
    reset();
    session.refresh(ctx);
  });

  pi.on("session_shutdown", async (_e, ctx) => {
    reset();
    if (ctx.hasUI) ctx.ui.setStatus("pi-dcp", undefined);
  });

  pi.on("before_agent_start", async (ev, ctx) => {
    const sections = ev.systemPromptOptions?.sections;
    if (!sections) return;
    const active = pi.getActiveTools?.()?.includes("compress") ?? true;
    if (session.enabled(ctx) && session.config.prompts.injectSystemPrompt && active) {
      sections.dcp = resolveSurfaceFromConfig(
        session.config,
        DEFAULT_PI_DCP_CONFIG.locator.mode,
      ).systemPrompt;
    } else delete sections.dcp;
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (!session.enabled(ctx)) return;
    if (message.role === "user") return void flushOrigins(ctx);
    if (message.role !== "assistant") return;
    const stripped = stripAssistantMessageEcho(message, session.config.locator.mode);
    if (stripped !== message) return { message: stripped };
  });

  pi.on("context_with_system", (ev, ctx) => {
    flushOrigins(ctx);
    return session.context(ctx, ev.messages);
  });

  pi.on("tool_result", async (ev, ctx) => {
    if (ev.toolName !== "session_search" || ev.isError || !isSessionSearchDetails(ev.details))
      return;
    const out = enrichSessionSearchResult(ev.details, session.history(ctx), session.config.recall, {
      locatorMode: session.config.locator.mode,
    });
    return {
      content: [{ type: "text", text: out.enrichedText }],
      details: {
        ...ev.details,
        dcpEnriched: true,
        expandedBlockIds: out.expandedBlockIds,
        overflowFiles: out.overflowFiles,
      },
    };
  });

  syncCompressTool(initialConfig);
}
