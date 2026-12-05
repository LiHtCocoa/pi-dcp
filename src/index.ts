import * as crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  isDcpEnabledForModel,
  loadPiDcpConfig,
  loadPiDcpConfigWithWarnings,
  resolveEffectiveConfig,
  resolveRoleName,
} from "./config.ts";
import {
  formatCompressErrorResponse,
  formatCompressSuccessResponse,
} from "./id-space.ts";
import { DcpNudgeTracker } from "./nudges.ts";
import { projectContextMessages } from "./projector.ts";
import { DCP_SYSTEM_PROMPT } from "./prompts.ts";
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
  DCP_SCHEMA_VERSION,
  type DcpBlockRecord,
  type DcpChildRef,
  type DcpRuntimeState,
  type PiDcpConfig,
} from "./types.ts";
import { findActiveTurnStartSlotIdx, validateCompressRange } from "./validator.ts";

export const CompressParams = Type.Object({
  startId: Type.String({
    description:
      "Start boundary of the range to compress: an active message marker (e.g. 'm5' or '@m5@') or an existing top-level block anchor (e.g. 'b1').",
  }),
  endId: Type.String({
    description:
      "End boundary (inclusive) of the range to compress: an active message marker (e.g. 'm18') or a top-level block anchor (e.g. 'b2'). Must be at or after startId in timeline order.",
  }),
  title: Type.String({
    description:
      "Concise semantic title describing the completed sub-task or topic (max 80 chars).",
  }),
  summary: Type.String({
    description:
      "Self-contained On-policy summary preserving key decisions, exact file paths, symbol names, verified facts, and unresolved constraints.",
  }),
  priority: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: 5,
      default: 3,
      description:
        "Retention importance: 1 = critical architectural decision, 5 = low-value exploratory chatter.",
    })
  ),
});

function formatStatusBar(state: DcpRuntimeState, activeRole?: string): string | undefined {
  const topBlocks = getTopLevelBlocks(state);
  if (topBlocks.length === 0) return activeRole ? `DCP [${activeRole}]: 0 blks` : undefined;
  // Sum characters first and convert the total once: per-block Math.ceil would accumulate
  // rounding error across many blocks.
  const totalSavedChars = topBlocks.reduce(
    (sum, blk) => sum + Math.max(0, blk.estimatedSavedChars),
    0
  );
  const savedLabel = formatTokenCount(estimateTokensFromChars(totalSavedChars));
  const prefix = activeRole ? `DCP [${activeRole}]` : "DCP";
  return `${prefix}: ${topBlocks.length} blk${topBlocks.length > 1 ? "s" : ""} (~${savedLabel} tokens saved)`;
}

function updateStatusBar(
  ctx: ExtensionContext,
  state: DcpRuntimeState,
  config: PiDcpConfig,
  activeRole?: string
): void {
  if (!ctx.hasUI) return;
  if (!config.ui.showStatusBar) {
    ctx.ui.setStatus("pi-dcp", undefined);
    return;
  }
  ctx.ui.setStatus("pi-dcp", formatStatusBar(state, activeRole));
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
      transcriptCalls.set(event.toolCallId, transcriptCalls.get(event.parentToolCallId) ?? event.parentToolCallId);
    }
  });
  pi.on("tool_execution_end", (event) => { transcriptCalls.delete(event.toolCallId); });
  pi.on("turn_end", () => { transcriptCalls.clear(); });
  pi.registerFlag?.("dcp-role", {
    type: "string",
    description: "Select a pi-dcp role profile defined in pi-dcp.json",
  });

  const stateCache = new DcpStateCache();
  const nudgeTracker = new DcpNudgeTracker();
  let baseConfig: PiDcpConfig = loadPiDcpConfig();
  let config: PiDcpConfig = baseConfig;
  let activeRole: string | undefined;
  let runtimeRoleOverride: string | undefined;

  const rebuildAndRefresh = (ctx: ExtensionContext): DcpRuntimeState => {
    stateCache.invalidate();
    const state = stateCache.getOrRebuild(ctx.sessionManager);
    updateStatusBar(ctx, state, config, activeRole);
    return state;
  };

  const applyActiveRole = (modelKey?: string): string[] => {
    const requestedRole = resolveRoleName({
      runtimeRole: runtimeRoleOverride,
      flagRole: pi.getFlag?.("dcp-role"),
      env: process.env,
      modelKey,
      modelRoles: baseConfig.modelRoles,
      configRole: baseConfig.role,
    });
    const effective = resolveEffectiveConfig(baseConfig, requestedRole);
    config = effective.config;
    activeRole = effective.activeRole;
    return effective.warnings;
  };

  const isEnabledForCtx = (ctx: ExtensionContext): boolean =>
    isDcpEnabledForModel(config, ctx.model?.provider, ctx.model?.id);

  pi.registerCommand?.("dcp-role", {
    description: "Inspect or switch the active pi-dcp role profile for this session",
    handler: async (args, ctx) => {
      const requested = args.trim();
      const available = Object.keys(baseConfig.roles);

      if (!requested) {
        const currentLabel = activeRole ?? "default";
        const listLabel = available.length > 0 ? available.join(", ") : "(none configured)";
        if (ctx.hasUI) {
          ctx.ui.notify(`pi-dcp role: ${currentLabel} | configured roles: ${listLabel}`, "info");
        }
        return;
      }

      if (requested === "default" || requested === "reset") {
        runtimeRoleOverride = undefined;
      } else {
        runtimeRoleOverride = requested;
      }

      nudgeTracker.clear();
      const roleWarnings = applyActiveRole(getModelKey(ctx));
      updateStatusBar(ctx, stateCache.getOrRebuild(ctx.sessionManager), config, activeRole);

      if (ctx.hasUI) {
        if (roleWarnings.length > 0) {
          ctx.ui.notify(`pi-dcp: ${roleWarnings[0]}`, "warning");
        } else {
          ctx.ui.notify(`pi-dcp role switched to: ${activeRole ?? "default"}`, "info");
        }
      }
    },
  });

  // Lifecycle 1: session_start (handles startup, reload, new, resume, and fork)
  pi.on("session_start", async (_event, ctx) => {
    const loaded = loadPiDcpConfigWithWarnings({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() ?? true,
    });
    baseConfig = loaded.config;
    runtimeRoleOverride = undefined;
    const roleWarnings = applyActiveRole(getModelKey(ctx));
    const allWarnings = [...loaded.warnings, ...roleWarnings];
    nudgeTracker.clear();

    if (ctx.hasUI && allWarnings.length > 0) {
      ctx.ui.notify(
        `pi-dcp: ${allWarnings.length} configuration warning(s): ${allWarnings[0]}`,
        "warning"
      );
    }

    rebuildAndRefresh(ctx);
    // Fire-and-forget async cleanup of expired recall overflow files
    void cleanupExpiredRecallFiles(config.recall.tempFileRetentionDays);
  });

  // Restored sessions are initialized above; interactive/programmatic model changes
  // select the new role before the next projection and invalidate the old watermark.
  pi.on("model_select", async (event, ctx) => {
    const roleWarnings = applyActiveRole(`${event.model.provider}/${event.model.id}`);
    nudgeTracker.clear();
    updateStatusBar(ctx, stateCache.getOrRebuild(ctx.sessionManager), config, activeRole);
    if (ctx.hasUI && roleWarnings.length > 0) {
      ctx.ui.notify(`pi-dcp: ${roleWarnings[0]}`, "warning");
    }
  });

  // Lifecycle 2: session_tree (/tree navigation and /undo)
  pi.on("session_tree", async (_event, ctx) => {
    // Switching branch invalidates the previous branch's incremental watermark
    nudgeTracker.clear();
    rebuildAndRefresh(ctx);
  });

  // Lifecycle 3: session_shutdown (clear in-memory cache and status indicator)
  pi.on("session_shutdown", async (_event, ctx) => {
    stateCache.invalidate();
    nudgeTracker.clear();
    if (ctx.hasUI) {
      ctx.ui.setStatus("pi-dcp", undefined);
    }
  });

  // Lifecycle 4: before_agent_start — inject/clear DCP system prompt section
  pi.on("before_agent_start", async (event, ctx) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return undefined;

    const activeTools = pi.getActiveTools?.();
    const compressActive = activeTools ? activeTools.includes("compress") : true;
    const shouldInject =
      isEnabledForCtx(ctx) && config.prompts.injectSystemPrompt && compressActive;

    if (shouldInject) {
      sections.dcp = DCP_SYSTEM_PROMPT;
    } else {
      delete sections.dcp;
    }
    return undefined;
  });

  // Lifecycle 5: message_end — strip echoed @mN@ markers and reminder tags from assistant output
  pi.on("message_end", async (event, ctx) => {
    if (!isEnabledForCtx(ctx)) return undefined;
    if (event.message.role !== "assistant") return undefined;

    const stripped = stripAssistantMessageEcho(event.message);
    if (stripped !== event.message) {
      return { message: stripped };
    }
    return undefined;
  });

  // Lifecycle 6: context — pure read-only projection before each LLM request
  pi.on("context", async (event, ctx) => {
    if (!isEnabledForCtx(ctx)) return undefined;

    const state = stateCache.getOrRebuild(ctx.sessionManager);
    const usage = ctx.getContextUsage?.();
    const projected = projectContextMessages(event.messages, state, config, {
      contextUsage: usage
        ? {
            tokens: usage.tokens,
            contextWindow: usage.contextWindow,
            percent: usage.percent,
          }
        : undefined,
      modelKey: getModelKey(ctx),
      nudgeTracker,
    });
    return { messages: projected };
  });

  // Lifecycle 7: tool_result — synchronous recall enrichment for pi-session-search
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

  // Single active compression tool: compress
  pi.registerTool({
    name: "compress",
    label: "Compress Context",
    description:
      "Fold a chronological range of active messages (mN) and/or top-level blocks (bK) into one summary block in active context. Raw history stays lossless in the session log; invalid boundaries return the current ID space and valid ranges.",
    promptSnippet:
      "Fold a range of messages or blocks (mN / bK) into a summary block",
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
      const state = stateCache.getOrRebuild(ctx.sessionManager);
      const activeTurnStartSlotIdx = findActiveTurnStartSlotIdx(state, toolCallId);

      const validation = validateCompressRange(state, params.startId, params.endId, {
        currentToolCallId: toolCallId,
        activeTurnStartSlotIdx,
      });

      if (!validation.ok) {
        const errorText = formatCompressErrorResponse(
          state,
          validation.errors,
          { currentToolCallId: toolCallId, activeTurnStartSlotIdx },
          validation.alignedSuggestion
        );
        return {
          content: [{ type: "text", text: errorText }],
          details: { ok: false, errors: validation.errors },
          isError: true,
        };
      }

      const trimmedTitle = params.title.trim().slice(0, 80);
      const trimmedSummary = params.summary.trim();
      const priority = Math.min(5, Math.max(1, Math.round(params.priority ?? 3)));

      const children: DcpChildRef[] = validation.slots.map((slot) =>
        slot.kind === "block"
          ? { kind: "block", id: slot.blockId }
          : { kind: "message", id: slot.entryId }
      );

      const depth = validation.maxChildDepth >= 0 ? validation.maxChildDepth + 1 : 0;
      const estimatedSavedChars = Math.max(
        0,
        validation.estimatedOriginalChars - (trimmedTitle.length + trimmedSummary.length)
      );

      const record: DcpBlockRecord = {
        version: DCP_SCHEMA_VERSION,
        blockId: `blk_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
        title: trimmedTitle,
        summary: trimmedSummary,
        priority,
        depth,
        children,
        coveredMessageCount: validation.coveredEntryIds.length,
        estimatedSavedChars,
        createdAt: Date.now(),
      };

      // Persist branch-bound custom entry (contains only immutable entry.id / blockId)
      pi.appendEntry(DCP_CUSTOM_TYPE, record);

      // Rebuild state immediately to assign the new monotonic bK alias and refresh SSOT
      const nextState = rebuildAndRefresh(ctx);
      const hydrated = nextState.blocksById.get(record.blockId);
      const nextActiveTurnStartSlotIdx = findActiveTurnStartSlotIdx(nextState, toolCallId);

      const successText = hydrated
        ? formatCompressSuccessResponse(
            nextState,
            hydrated,
            validation.startAlias,
            validation.endAlias,
            { currentToolCallId: toolCallId, activeTurnStartSlotIdx: nextActiveTurnStartSlotIdx }
          )
        : `[DCP] Compressed (${validation.startAlias}..${validation.endAlias}) -> ${record.blockId}.`;

      return {
        content: [{ type: "text", text: successText }],
        details: {
          ok: true,
          blockId: record.blockId,
          alias: hydrated?.alias,
          depth: record.depth,
          coveredMessageCount: record.coveredMessageCount,
          estimatedSavedChars: record.estimatedSavedChars,
          estimatedSavedTokens: estimateTokensFromChars(record.estimatedSavedChars),
        },
      };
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
