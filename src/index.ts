import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isDcpEnabledForModel,
  loadPiDcpConfig,
  loadPiDcpConfigWithWarnings,
  resolveModelPolicy,
} from "./config.ts";
import {
  CompressParams,
  buildInlineScope,
  createRecord,
  failure,
  resolveSummary,
  sameRange,
  selectRange,
  success,
  type Summary,
} from "./compression.ts";
import { trackUserOrigins } from "./user-origin.ts";
import { IDLE_WATERMARK, settledWatermark, type NudgeWatermark } from "./nudges.ts";
import { deliverNudge, planContextProjection } from "./projector.ts";
import { DCP_INLINE_REFERENCE_PROMPT, DCP_SYSTEM_PROMPT } from "./prompts.ts";
import {
  cleanupExpiredRecallFiles,
  enrichSessionSearchResult,
  isSessionSearchDetails,
} from "./recall-enricher.ts";
import { stripAssistantMessageEcho } from "./strip.ts";
import { estimateTokensFromChars, formatTokenCount } from "./tokens.ts";
import { DcpStateCache, getTopLevelBlocks } from "./tree-store.ts";
import {
  DCP_CUSTOM_TYPE,
  DCP_NUDGE_CUSTOM_TYPE,
  type DcpRuntimeState,
  type PiDcpConfig,
  type VisibleContextBlock,
} from "./types.ts";

export { CompressParams, buildInlineScope };

interface VisibleSnapshot {
  sessionId: string;
  leafId: string | null;
  modelKey: string | undefined;
  blocks: ReadonlyMap<string, VisibleContextBlock>;
}

function formatStatusBar(state: DcpRuntimeState): string | undefined {
  const topBlocks = getTopLevelBlocks(state);
  if (topBlocks.length === 0) return undefined;
  // Sum characters first and convert the total once: per-block Math.ceil would accumulate
  // rounding error across many blocks.
  const totalSavedChars = topBlocks.reduce(
    (sum, blk) => sum + Math.max(0, blk.estimatedSavedChars),
    0,
  );
  const savedLabel = formatTokenCount(estimateTokensFromChars(totalSavedChars));
  return `DCP: ${topBlocks.length} blk${topBlocks.length > 1 ? "s" : ""} (~${savedLabel} tokens saved)`;
}

function getModelKey(ctx: ExtensionContext): string | undefined {
  const provider = ctx.model?.provider;
  const id = ctx.model?.id;
  return provider && id ? `${provider}/${id}` : undefined;
}

export default function piDcpExtension(pi: ExtensionAPI): void {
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
    visibleSnapshot = undefined;
  });
  const stateCache = new DcpStateCache();
  let watermark: NudgeWatermark = IDLE_WATERMARK;
  let config: PiDcpConfig = loadPiDcpConfig();
  let lastModelKey: string | undefined;
  let visibleSnapshot: VisibleSnapshot | undefined;
  let branchEpoch = 0;
  const isEnabledForCtx = (ctx: ExtensionContext): boolean =>
    isDcpEnabledForModel(config, ctx.model?.provider, ctx.model?.id);

  const origins = trackUserOrigins(pi, isEnabledForCtx, () => stateCache.invalidate());
  function resetBranch() {
    branchEpoch++;
    visibleSnapshot = undefined;
    watermark = IDLE_WATERMARK;
    origins.clear();
    stateCache.invalidate();
  }

  const rebuildAndRefresh = (ctx: ExtensionContext): DcpRuntimeState => {
    stateCache.invalidate();
    const state = stateCache.getOrRebuild(ctx.sessionManager);
    if (ctx.hasUI)
      ctx.ui.setStatus("pi-dcp", config.ui.showStatusBar ? formatStatusBar(state) : undefined);
    return state;
  };

  // User-only, read-only browser. No new model tool or session entry.
  pi.registerCommand("dcp", {
    description: "Browse current DCP ID space and compression topics",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const { buildBrowserSnapshot, showDcpBrowser } = await import("./browser.ts");
      const state = stateCache.getOrRebuild(ctx.sessionManager);
      const { contextLimits } = resolveModelPolicy(config, getModelKey(ctx));
      await showDcpBrowser(ctx, buildBrowserSnapshot(state, isEnabledForCtx(ctx), contextLimits));
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const loaded = loadPiDcpConfigWithWarnings({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() ?? true,
    });
    config = loaded.config;
    resetBranch();
    lastModelKey = getModelKey(ctx);

    if (ctx.hasUI && loaded.warnings.length > 0) {
      ctx.ui.notify(
        `pi-dcp: ${loaded.warnings.length} configuration warning(s): ${loaded.warnings[0]}`,
        "warning",
      );
    }

    rebuildAndRefresh(ctx);
    // Fire-and-forget async cleanup of expired recall overflow files
    void cleanupExpiredRecallFiles(config.recall.tempFileRetentionDays);
  });

  pi.on("session_tree", async (_event, ctx) => {
    resetBranch();
    rebuildAndRefresh(ctx);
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
      isEnabledForCtx(ctx) && config.prompts.injectSystemPrompt && compressActive;

    if (shouldInject) {
      sections.dcp = config.inlineReferences.enabled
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
    // Never reuse a prior request's snapshot if projection fails or DCP is disabled.
    visibleSnapshot = undefined;
    origins.flush(ctx);
    const modelKey = getModelKey(ctx);
    if (modelKey !== lastModelKey) {
      watermark = IDLE_WATERMARK;
      lastModelKey = modelKey;
    }
    if (!isEnabledForCtx(ctx)) return undefined;

    const state = stateCache.getOrRebuild(ctx.sessionManager);
    const usage = ctx.getContextUsage?.();
    // In-memory Pi sessions (`SessionManager.inMemory()`) still retain appended entries
    // in the active branch for the session lifetime; only require an appendEntry sink.
    const canAppend = typeof pi.appendEntry === "function";
    const compat = ctx.model?.compat;
    const codemodeActive = pi.getActiveTools?.()?.includes("codemode");
    const plan = planContextProjection(event.messages, state, config, {
      contextUsage: usage,
      modelKey,
      watermark,
      createdAt: canAppend ? Date.now() : undefined,
      codemodeActive,
      requiresAssistantAfterToolResult:
        compat &&
        "requiresAssistantAfterToolResult" in compat &&
        compat.requiresAssistantAfterToolResult === true,
    });
    if (plan.visibleBlocks) {
      visibleSnapshot = {
        sessionId: ctx.sessionManager.getSessionId(),
        leafId: state.leafId,
        modelKey,
        blocks: plan.visibleBlocks,
      };
    }
    if (!usage || !plan.pressure) return { messages: plan.messages };

    if (plan.pendingNudge) {
      // appendEntry is synchronous (throws on persistence failure). No await between
      // reading the current branch, committing the event and delivering it.
      try {
        pi.appendEntry(DCP_NUDGE_CUSTOM_TYPE, plan.pendingNudge);
      } catch {
        return { messages: plan.messages };
      }
      stateCache.invalidate();
      watermark = settledWatermark(plan.pressure, usage, true);
      return { messages: deliverNudge(plan.messages, plan.messages.length - 1, plan.pendingNudge) };
    }
    watermark = settledWatermark(plan.pressure, usage, false);
    return { messages: plan.messages };
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "session_search") return;
    if (event.isError) return;
    if (!isSessionSearchDetails(event.details)) return;

    const state = stateCache.getOrRebuild(ctx.sessionManager);
    const enriched = enrichSessionSearchResult(event.details, state, config.recall);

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
    async execute(executionId, params, _signal, _onUpdate, ctx) {
      const toolCallId = transcriptCalls.get(executionId) ?? executionId;
      origins.flush(ctx);
      const { contextLimits: idSpaceOptions } = resolveModelPolicy(config, getModelKey(ctx));
      const { sessionManager } = ctx;
      const select = () =>
        selectRange(
          stateCache.getOrRebuild(sessionManager),
          toolCallId,
          params.startId,
          params.endId,
          idSpaceOptions,
        );
      const initial = select();
      if (initial.error) return initial.error;
      let range = initial.range;
      let summary: Summary = { text: params.summary.trim(), diagnostics: [] };
      const inline = config.inlineReferences.enabled && isEnabledForCtx(ctx);

      // Keep literal summaries synchronous. Even when disabled we must reject active self embeds.
      if (params.summary.includes("![[") && (inline || params.summary.includes("self"))) {
        const sessionId = sessionManager.getSessionId();
        const epoch = branchEpoch;
        const snapshot = visibleSnapshot;
        const readable =
          snapshot &&
          snapshot.sessionId === sessionId &&
          snapshot.modelKey === getModelKey(ctx) &&
          (snapshot.leafId === null ||
            sessionManager.getBranch().some((entry) => entry.id === snapshot.leafId));
        const scope = inline
          ? buildInlineScope(readable ? snapshot.blocks : undefined, range.slots)
          : undefined;
        const result = await resolveSummary(
          params.summary,
          scope,
          initial.active,
          toolCallId,
          _signal,
        );

        // One revalidation barrier after imports and worker waits; no await before append.
        if (epoch !== branchEpoch || sessionId !== sessionManager.getSessionId()) {
          return failure(
            "[DCP] Session or branch changed during compression; no block was written.",
          );
        }
        if (typeof result === "string") return failure(result);
        const current = select();
        if (current.error) return current.error;
        if (!sameRange(range.slots, current.range.slots)) {
          return failure(
            "[DCP] Compression range changed during evaluation; no block was written.",
          );
        }
        summary = result;
        if (scope && range.slots.every((slot) => scope.has(slot.alias))) {
          summary.visibleChars = range.slots.reduce(
            (sum, slot) => sum + scope.get(slot.alias)!.length,
            0,
          );
        }
        range = current.range;
      }

      const record = createRecord(
        range,
        params.title.trim().slice(0, 80),
        summary.text,
        params.priority,
      );
      // Persist branch-bound custom entry (contains only immutable entry.id / blockId)
      pi.appendEntry(DCP_CUSTOM_TYPE, record);
      // Re-arm even when replacing one top-level block leaves the count unchanged.
      watermark = IDLE_WATERMARK;

      // Rebuild state immediately to assign the new monotonic bK alias and refresh SSOT
      const nextState = rebuildAndRefresh(ctx);
      return success(nextState, record, range, toolCallId, idSpaceOptions, summary);
    },
  });
}

export * from "./tokens.ts";
export * from "./types.ts";
export * from "./config.ts";
export * from "./strip.ts";
export * from "./prompts.ts";
export * from "./nudges.ts";
export * from "./tree-store.ts";
export * from "./validator.ts";
export * from "./id-space.ts";
export * from "./projector.ts";
export * from "./recall-enricher.ts";
