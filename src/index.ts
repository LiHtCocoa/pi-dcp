import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadPiDcpConfig, loadPiDcpConfigWithWarnings } from "./config.ts";
import { CompressParams, compress } from "./compression.ts";
import { DcpSession } from "./session.ts";
import { trackUserOrigins } from "./user-origin.ts";
import { DCP_INLINE_REFERENCE_PROMPT, DCP_SYSTEM_PROMPT } from "./prompts.ts";
import {
  cleanupExpiredRecallFiles,
  enrichSessionSearchResult,
  isSessionSearchDetails,
} from "./recall-enricher.ts";
import { stripAssistantMessageEcho } from "./strip.ts";

export default function piDcpExtension(pi: ExtensionAPI): void {
  const session = new DcpSession(pi, loadPiDcpConfig());
  // Only host-issued edges, never script arguments or slash-delimited ID guesses.
  const transcriptCalls = new Map<string, string>();
  pi.on("tool_call", (event) => {
    if (event.parentToolCallId !== undefined) {
      transcriptCalls.set(
        event.toolCallId,
        transcriptCalls.get(event.parentToolCallId) ?? event.parentToolCallId,
      );
    }
  });
  pi.on("tool_execution_end", (event) => {
    transcriptCalls.delete(event.toolCallId);
  });
  pi.on("turn_end", () => {
    transcriptCalls.clear();
    session.endTurn();
  });
  const isEnabledForCtx = (ctx: ExtensionContext) => session.enabled(ctx);
  const origins = trackUserOrigins(pi, isEnabledForCtx, () => session.invalidate());
  function resetBranch() {
    session.reset();
    origins.clear();
  }

  // User-only, read-only browser. No new model tool or session entry.
  pi.registerCommand("dcp", {
    description: "Browse current DCP ID space and compression topics",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const { buildBrowserSnapshot, showDcpBrowser } = await import("./browser.ts");
      const policy = session.policy(ctx);
      await showDcpBrowser(
        ctx,
        buildBrowserSnapshot(session.history(ctx), policy.enabled, policy.pressure),
      );
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const loaded = loadPiDcpConfigWithWarnings({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() ?? true,
    });
    session.config = loaded.config;
    resetBranch();

    if (ctx.hasUI && loaded.warnings.length > 0) {
      ctx.ui.notify(
        `pi-dcp: ${loaded.warnings.length} configuration warning(s): ${loaded.warnings[0]}`,
        "warning",
      );
    }

    session.refresh(ctx);
    // Fire-and-forget async cleanup of expired recall overflow files
    void cleanupExpiredRecallFiles(session.config.recall.tempFileRetentionDays);
  });

  pi.on("session_tree", async (_event, ctx) => {
    resetBranch();
    session.refresh(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    resetBranch();
    if (ctx.hasUI) {
      ctx.ui.setStatus("pi-dcp", undefined);
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return undefined;

    const compressActive = pi.getActiveTools?.()?.includes("compress") ?? true;
    const shouldInject =
      isEnabledForCtx(ctx) && session.config.prompts.injectSystemPrompt && compressActive;

    if (shouldInject) {
      sections.dcp = session.config.inlineReferences.enabled
        ? `${DCP_SYSTEM_PROMPT}\n\n${DCP_INLINE_REFERENCE_PROMPT}`
        : DCP_SYSTEM_PROMPT;
    } else {
      delete sections.dcp;
    }
    return undefined;
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (!isEnabledForCtx(ctx)) return;
    if (message.role === "user") return origins.observe(message);
    if (message.role !== "assistant") return;
    const stripped = stripAssistantMessageEcho(message);
    if (stripped !== message) return { message: stripped };
  });

  // Run after legacy context transforms and pi-lens; keep system/tool patches in place.
  pi.on("context_with_system", (event, ctx) => {
    origins.flush(ctx);
    return session.context(ctx, event.messages);
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "session_search") return;
    if (event.isError) return;
    if (!isSessionSearchDetails(event.details)) return;

    const state = session.history(ctx);
    const enriched = enrichSessionSearchResult(event.details, state, session.config.recall);

    return {
      content: [{ type: "text", text: enriched.enrichedText }],
      details: {
        ...event.details,
        dcpEnriched: true,
        expandedBlockIds: enriched.expandedBlockIds,
        overflowFiles: enriched.overflowFiles,
      },
    };
  });

  pi.registerTool({
    name: "compress",
    label: "Compress Context",
    description:
      "Fold a chronological range of active messages (mN) and/or top-level blocks (bK) into one summary block in active context. Raw history stays lossless in the session log; invalid boundaries return the current ID space and valid ranges.",
    promptSnippet: "Fold a range of messages or blocks (mN / bK) into a summary block",
    parameters: CompressParams,
    executionMode: "sequential",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(executionId, params, signal, _onUpdate, ctx) {
      const toolCallId = transcriptCalls.get(executionId) ?? executionId;
      origins.flush(ctx);
      return compress(session, ctx, toolCallId, params, signal);
    },
  });
}

export { CompressParams, buildInlineScope } from "./compression.ts";
export * from "./tokens.ts";
export * from "./protocol.ts";
export * from "./messages.ts";
export * from "./config.ts";
export * from "./strip.ts";
export * from "./prompts.ts";
export * from "./pressure.ts";
export * from "./history.ts";
export * from "./ranges.ts";
export * from "./display.ts";
export * from "./projection.ts";
export * from "./recall-enricher.ts";
