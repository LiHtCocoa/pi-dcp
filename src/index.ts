import * as crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  isDcpEnabledForModel,
  loadPiDcpConfig,
  loadPiDcpConfigWithWarnings,
  resolveModelPolicy,
} from "./config.ts";
import { formatCompressErrorResponse, formatCompressSuccessResponse } from "./id-space.ts";
import { commitNudgePressure, DcpNudgeTracker } from "./nudges.ts";
import { deliverNudge, planContextProjection } from "./projector.ts";
import { DCP_INLINE_REFERENCE_PROMPT, DCP_SYSTEM_PROMPT } from "./prompts.ts";
import type { InlineDiagnostic } from "./inline.ts";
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
  DCP_SCHEMA_VERSION,
  DCP_USER_ORIGIN_CUSTOM_TYPE,
  type DcpBlockRecord,
  type DcpChildRef,
  type DcpRuntimeState,
  type DcpUserOriginRecord,
  type PiDcpConfig,
  type VisibleContextBlock,
  type TimelineSlot,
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
      'Self-contained On-policy summary preserving key decisions, exact file paths, symbol names, verified facts, and unresolved constraints. When inline references are enabled, you may pass "![[self]]" to reuse your visible assistant text written immediately before this call (avoids backtick/quote escaping in codemode).',
  }),
  priority: Type.Optional(
    Type.Number({
      minimum: 1,
      maximum: 5,
      default: 3,
      description:
        "Retention importance: 1 = critical architectural decision, 5 = low-value exploratory chatter.",
    }),
  ),
});

interface VisibleSnapshot {
  sessionId: string;
  leafId: string | null;
  modelKey: string | undefined;
  blocks: ReadonlyMap<string, VisibleContextBlock>;
}

/** Only the intersection of the originating request and the validated range is readable. */
export function buildInlineScope(
  blocks: ReadonlyMap<string, VisibleContextBlock> | undefined,
  slots: readonly TimelineSlot[],
): ReadonlyMap<string, string> {
  const scope = new Map<string, string>();
  if (!blocks) return scope;
  for (const slot of slots) {
    const visible = blocks.get(slot.alias);
    const id = slot.kind === "message" ? slot.entryId : slot.blockId;
    if (visible?.kind === slot.kind && visible.id === id) {
      scope.set(slot.alias, visible.text);
      if (visible.proseText !== undefined) {
        scope.set(`${slot.alias}.text`, visible.proseText);
      }
    }
  }
  return scope;
}

/**
 * Resolve `summary: "![[self]]"` to the immediately preceding visible assistant text
 * block in the active turn (after echo stripping), requiring a unique matching toolCall.
 */
function resolveSelfSummaryText(
  state: DcpRuntimeState,
  activeTurnStartSlotIdx: number,
  toolCallId: string,
): string | undefined {
  const slot = state.timelineSlots[activeTurnStartSlotIdx];
  const msg = slot?.kind === "message" ? state.orderedMessages[slot.msgIdx]?.message : undefined;
  if (!msg || msg.role !== "assistant") return undefined;
  const parts = stripAssistantMessageEcho(msg).content;
  if (!Array.isArray(parts)) return undefined;
  const callIndices: number[] = [];
  for (let idx = 0; idx < parts.length; idx++) {
    const block = parts[idx];
    if (block?.type === "toolCall" && block.id === toolCallId) {
      callIndices.push(idx);
    }
  }
  if (callIndices.length !== 1) return undefined;
  const callIdx = callIndices[0];
  const prev = callIdx > 0 ? parts[callIdx - 1] : undefined;
  if (prev?.type !== "text" || !prev.text.trim()) return undefined;
  return prev.text;
}

function sameRange(a: readonly TimelineSlot[], b: readonly TimelineSlot[]): boolean {
  return (
    a.length === b.length &&
    a.every((slot, i) => {
      const other = b[i];
      return slot.kind === "message"
        ? other.kind === "message" && slot.entryId === other.entryId
        : other.kind === "block" && slot.blockId === other.blockId;
    })
  );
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

function updateStatusBar(ctx: ExtensionContext, state: DcpRuntimeState, config: PiDcpConfig): void {
  if (!ctx.hasUI) return;
  if (!config.ui.showStatusBar) {
    ctx.ui.setStatus("pi-dcp", undefined);
    return;
  }
  ctx.ui.setStatus("pi-dcp", formatStatusBar(state));
}

function getModelKey(ctx: ExtensionContext): string | undefined {
  const provider = ctx.model?.provider;
  const id = ctx.model?.id;
  return provider && id ? `${provider}/${id}` : undefined;
}

function extractUserMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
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
  });
  const stateCache = new DcpStateCache();
  const nudgeTracker = new DcpNudgeTracker();
  let config: PiDcpConfig = loadPiDcpConfig();
  let lastModelKey: string | undefined;
  let visibleSnapshot: VisibleSnapshot | undefined;
  let branchEpoch = 0;
  const clearSnapshot = () => {
    visibleSnapshot = undefined;
    branchEpoch++;
  };
  const pendingExtensionInputs: Array<{ text: string }> = [];
  const pendingExtensionUserMessages: Array<{ timestamp: number; text: string }> = [];
  const clearPendingExtensionUsers = () => {
    pendingExtensionInputs.length = 0;
    pendingExtensionUserMessages.length = 0;
  };
  const flushPendingExtensionUserMarks = (ctx: ExtensionContext): void => {
    if (!isEnabledForCtx(ctx)) {
      clearPendingExtensionUsers();
      return;
    }
    if (pendingExtensionUserMessages.length === 0 || typeof pi.appendEntry !== "function") {
      return;
    }
    const branch = ctx.sessionManager.getBranch();
    const alreadyMarked = new Set<string>();
    for (const entry of branch) {
      if (entry.type === "custom" && entry.customType === DCP_USER_ORIGIN_CUSTOM_TYPE) {
        const data = entry.data as Partial<DcpUserOriginRecord> | undefined;
        if (typeof data?.entryId === "string" && data.entryId.length > 0) {
          alreadyMarked.add(data.entryId);
        }
      }
    }

    let didAppend = false;
    for (let i = pendingExtensionUserMessages.length - 1; i >= 0; i--) {
      const pending = pendingExtensionUserMessages[i];
      let matchedEntryId: string | undefined;
      for (let j = branch.length - 1; j >= 0; j--) {
        const entry = branch[j];
        if (entry.type !== "message" || alreadyMarked.has(entry.id)) continue;
        const msg = entry.message as { role?: string; timestamp?: number; content?: unknown };
        if (
          msg.role === "user" &&
          msg.timestamp === pending.timestamp &&
          extractUserMessageText(msg.content) === pending.text
        ) {
          matchedEntryId = entry.id;
          break;
        }
      }
      if (matchedEntryId) {
        pendingExtensionUserMessages.splice(i, 1);
        alreadyMarked.add(matchedEntryId);
        const originRecord: DcpUserOriginRecord = {
          version: DCP_SCHEMA_VERSION,
          entryId: matchedEntryId,
          origin: "extension",
        };
        try {
          pi.appendEntry(DCP_USER_ORIGIN_CUSTOM_TYPE, originRecord);
          didAppend = true;
        } catch {
          // Non-fatal: fallback treats the entry as a standard user message.
        }
      }
    }
    if (didAppend) {
      stateCache.invalidate();
    }
  };
  pi.on("turn_start", (_event, ctx) => {
    flushPendingExtensionUserMarks(ctx);
  });
  pi.on("turn_end", () => {
    visibleSnapshot = undefined;
  });
  pi.on("agent_end", (_event, ctx) => {
    flushPendingExtensionUserMarks(ctx);
  });
  pi.on("input", (event, ctx) => {
    if (!isEnabledForCtx(ctx)) return;
    if (event.source === "extension") {
      pendingExtensionInputs.push({ text: event.text });
      if (pendingExtensionInputs.length > 64) pendingExtensionInputs.shift();
    } else {
      // An earlier extension input may have been handled by another hook. On
      // identical text, prefer not to misclassify an explicit human/RPC input.
      for (let i = pendingExtensionInputs.length - 1; i >= 0; i--) {
        if (pendingExtensionInputs[i].text === event.text) pendingExtensionInputs.splice(i, 1);
      }
    }
    return undefined;
  });

  const rebuildAndRefresh = (ctx: ExtensionContext): DcpRuntimeState => {
    stateCache.invalidate();
    const state = stateCache.getOrRebuild(ctx.sessionManager);
    updateStatusBar(ctx, state, config);
    return state;
  };

  const isEnabledForCtx = (ctx: ExtensionContext): boolean =>
    isDcpEnabledForModel(config, ctx.model?.provider, ctx.model?.id);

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

  // Lifecycle 1: session_start (handles startup, reload, new, resume, and fork)
  pi.on("session_start", async (_event, ctx) => {
    const loaded = loadPiDcpConfigWithWarnings({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted?.() ?? true,
    });
    config = loaded.config;
    clearSnapshot();
    clearPendingExtensionUsers();
    lastModelKey = getModelKey(ctx);
    nudgeTracker.clear();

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

  // Lifecycle 2: session_tree (/tree navigation and /undo)
  pi.on("session_tree", async (_event, ctx) => {
    // Switching branch invalidates the previous branch's incremental watermark
    clearSnapshot();
    clearPendingExtensionUsers();
    nudgeTracker.clear();
    rebuildAndRefresh(ctx);
  });

  // Lifecycle 3: session_shutdown (clear in-memory cache and status indicator)
  pi.on("session_shutdown", async (_event, ctx) => {
    stateCache.invalidate();
    clearSnapshot();
    clearPendingExtensionUsers();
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
      sections.dcp = config.inlineReferences.enabled
        ? `${DCP_SYSTEM_PROMPT}\n\n${DCP_INLINE_REFERENCE_PROMPT}`
        : DCP_SYSTEM_PROMPT;
    } else {
      delete sections.dcp;
    }
    return undefined;
  });

  // Lifecycle 5: message_end — record extension user-message origin and strip assistant echo
  pi.on("message_end", async (event, ctx) => {
    if (!isEnabledForCtx(ctx)) return undefined;
    if (event.message.role === "user" && pendingExtensionInputs.length > 0) {
      const text = extractUserMessageText(event.message.content);
      const idx = pendingExtensionInputs.findIndex((item) => item.text === text);
      if (idx >= 0) {
        pendingExtensionInputs.splice(idx, 1);
        pendingExtensionUserMessages.push({
          timestamp: event.message.timestamp,
          text,
        });
        if (pendingExtensionUserMessages.length > 64) {
          pendingExtensionUserMessages.shift();
        }
      }
      return undefined;
    }

    if (event.message.role !== "assistant") return undefined;

    const stripped = stripAssistantMessageEcho(event.message);
    if (stripped !== event.message) {
      return { message: stripped };
    }
    return undefined;
  });

  // Run after legacy context transforms and pi-lens; keep system/tool patches in place.
  pi.on("context_with_system", (event, ctx) => {
    // Never reuse a prior request's snapshot if projection fails or DCP is disabled.
    visibleSnapshot = undefined;
    flushPendingExtensionUserMarks(ctx);
    const modelKey = getModelKey(ctx);
    if (modelKey !== lastModelKey) {
      nudgeTracker.clear();
      lastModelKey = modelKey;
    }
    if (!isEnabledForCtx(ctx)) return undefined;

    const state = stateCache.getOrRebuild(ctx.sessionManager);
    const usage = ctx.getContextUsage?.();
    // In-memory Pi sessions (`SessionManager.inMemory()`) still retain appended entries
    // in the active branch for the session lifetime; only require an appendEntry sink.
    const canAppend = typeof pi.appendEntry === "function";
    const compat = ctx.model?.compat;
    const activeTools = pi.getActiveTools?.();
    const codemodeActive = activeTools ? activeTools.includes("codemode") : undefined;
    const plan = planContextProjection(event.messages, state, config, {
      contextUsage: usage,
      modelKey,
      nudgeTracker,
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
      commitNudgePressure(nudgeTracker, usage, plan.pressure, true);
      return { messages: deliverNudge(plan.messages, plan.messages.length - 1, plan.pendingNudge) };
    }
    commitNudgePressure(nudgeTracker, usage, plan.pressure, false);
    return { messages: plan.messages };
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
      flushPendingExtensionUserMarks(ctx);
      const { contextLimits: idSpaceOptions } = resolveModelPolicy(config, getModelKey(ctx));
      let state = stateCache.getOrRebuild(ctx.sessionManager);
      let activeTurnStartSlotIdx = findActiveTurnStartSlotIdx(state, toolCallId);

      let validation = validateCompressRange(state, params.startId, params.endId, {
        currentToolCallId: toolCallId,
        activeTurnStartSlotIdx,
        autoCloseToolPairs: true,
      });

      if (!validation.ok) {
        const errorText = formatCompressErrorResponse(
          state,
          validation.errors,
          { currentToolCallId: toolCallId, activeTurnStartSlotIdx, ...idSpaceOptions },
          validation.alignedSuggestion,
        );
        return {
          content: [{ type: "text", text: errorText }],
          details: { ok: false, errors: validation.errors },
          isError: true,
        };
      }

      const trimmedTitle = params.title.trim().slice(0, 80);
      let trimmedSummary = params.summary.trim();
      let inlineDiagnostics: InlineDiagnostic[] = [];
      let marginalSavedChars: number | undefined;

      const sessionId = ctx.sessionManager.getSessionId();
      const epoch = branchEpoch;
      const selected = validation.slots;
      let didAwait = false;
      let rangeScope: ReadonlyMap<string, string> | undefined;

      // Detect active (non-code, non-escaped) `![[self]]` or `![[match(self, ...)]]` embeds.
      let hasActiveSelfRef = false;
      let resolvedSelf: string | undefined;
      if (params.summary.includes("![[") && params.summary.includes("self")) {
        didAwait = true;
        const { parseInline, exprReferencesId } = await import("./inline-parser.ts");
        if (epoch !== branchEpoch || sessionId !== ctx.sessionManager.getSessionId()) {
          return {
            content: [
              {
                type: "text",
                text: "[DCP] Session or branch changed during compression; no block was written.",
              },
            ],
            details: { ok: false },
            isError: true,
          };
        }
        hasActiveSelfRef = parseInline(params.summary).some((t) =>
          exprReferencesId(t.expr, "self"),
        );
        if (hasActiveSelfRef) {
          if (!config.inlineReferences.enabled || !isEnabledForCtx(ctx)) {
            return {
              content: [
                {
                  type: "text",
                  text: "[DCP] `![[self]]` requires `inlineReferences.enabled`. Pass a literal summary instead.",
                },
              ],
              details: { ok: false },
              isError: true,
            };
          }
          resolvedSelf = resolveSelfSummaryText(state, activeTurnStartSlotIdx, toolCallId);
          if (resolvedSelf === undefined) {
            return {
              content: [
                {
                  type: "text",
                  text: "[DCP] Missing visible assistant text immediately before this tool call for `![[self]]`. Write the full summary right before calling compress, or pass a literal summary.",
                },
              ],
              details: { ok: false },
              isError: true,
            };
          }
        }
      }

      if (
        config.inlineReferences.enabled &&
        isEnabledForCtx(ctx) &&
        params.summary.includes("![[")
      ) {
        const snapshot = visibleSnapshot;
        const inBranch =
          snapshot?.leafId === null ||
          ctx.sessionManager.getBranch().some((e) => e.id === snapshot?.leafId);
        rangeScope = buildInlineScope(
          snapshot?.sessionId === sessionId && snapshot.modelKey === getModelKey(ctx) && inBranch
            ? snapshot.blocks
            : undefined,
          selected,
        );
        const isPureSelfRef = params.summary.trim() === "![[self]]";
        didAwait = true;
        try {
          // Lazy-load Markdown only when the feature is used. Parse before trimming so
          // indented code and the exact replacement text keep their original semantics.
          const { materializeSummary } = await import("./inline.ts");
          let evalScope: ReadonlyMap<string, string> = rangeScope;
          if (hasActiveSelfRef && resolvedSelf !== undefined) {
            let selfText = resolvedSelf.trim();
            if (resolvedSelf.includes("![[")) {
              // Single non-recursive pass over newly authored assistant text; `self` is absent from rangeScope.
              const selfResult = await materializeSummary(resolvedSelf, rangeScope, _signal);
              selfText = selfResult.text.trim();
              inlineDiagnostics.push(...selfResult.diagnostics);
            }
            const nextScope = new Map(rangeScope);
            nextScope.set("self", selfText);
            evalScope = nextScope;
          }
          const result = await materializeSummary(params.summary, evalScope, _signal);
          trimmedSummary = isPureSelfRef ? result.text.trim() : result.text;
          inlineDiagnostics = [...inlineDiagnostics, ...result.diagnostics].slice(0, 64);
        } catch {
          // An enhancement failure never rejects an otherwise valid compression.
          inlineDiagnostics = [{ code: "evaluation_failed" }];
          trimmedSummary =
            isPureSelfRef && resolvedSelf !== undefined ? resolvedSelf.trim() : params.summary;
        }
      }

      if (didAwait) {
        // Dynamic imports / worker evaluation introduced awaits into the previously synchronous
        // transaction. Never append to a different branch or a changed range.
        if (epoch !== branchEpoch || sessionId !== ctx.sessionManager.getSessionId()) {
          return {
            content: [
              {
                type: "text",
                text: "[DCP] Session or branch changed during compression; no block was written.",
              },
            ],
            details: { ok: false },
            isError: true,
          };
        }
        state = stateCache.getOrRebuild(ctx.sessionManager);
        activeTurnStartSlotIdx = findActiveTurnStartSlotIdx(state, toolCallId);
        validation = validateCompressRange(state, params.startId, params.endId, {
          currentToolCallId: toolCallId,
          activeTurnStartSlotIdx,
          autoCloseToolPairs: true,
        });
        if (!validation.ok) {
          return {
            content: [
              {
                type: "text",
                text: formatCompressErrorResponse(
                  state,
                  validation.errors,
                  { currentToolCallId: toolCallId, activeTurnStartSlotIdx, ...idSpaceOptions },
                  validation.alignedSuggestion,
                ),
              },
            ],
            details: { ok: false, errors: validation.errors },
            isError: true,
          };
        }
        if (!sameRange(selected, validation.slots)) {
          return {
            content: [
              {
                type: "text",
                text: "[DCP] Compression range changed during evaluation; no block was written.",
              },
            ],
            details: { ok: false },
            isError: true,
          };
        }
        if (rangeScope && selected.every((slot) => rangeScope!.has(slot.alias))) {
          marginalSavedChars =
            selected.reduce((sum, slot) => sum + rangeScope!.get(slot.alias)!.length, 0) -
            trimmedTitle.length -
            trimmedSummary.length;
        }
      }
      const priority = Math.min(5, Math.max(1, Math.round(params.priority ?? 3)));

      const children: DcpChildRef[] = validation.slots.map((slot) =>
        slot.kind === "block"
          ? { kind: "block", id: slot.blockId }
          : { kind: "message", id: slot.entryId },
      );

      const depth = validation.maxChildDepth >= 0 ? validation.maxChildDepth + 1 : 0;
      const estimatedSavedChars = Math.max(
        0,
        validation.estimatedOriginalChars - (trimmedTitle.length + trimmedSummary.length),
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
      // Re-arm even when replacing one top-level block leaves the count unchanged.
      nudgeTracker.clear();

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
            {
              currentToolCallId: toolCallId,
              activeTurnStartSlotIdx: nextActiveTurnStartSlotIdx,
              ...idSpaceOptions,
              autoExpandedEnd: validation.autoExpandedEnd,
            },
          )
        : `[DCP] Compressed (${validation.startAlias}..${validation.endAlias}) -> ${record.blockId}.`;

      const notes = inlineDiagnostics
        .slice(0, 8)
        .map(({ code, id }) => (id ? `${code} (${id})` : code));
      const more = inlineDiagnostics.length > 8 ? ` (+${inlineDiagnostics.length - 8} more)` : "";
      const change =
        marginalSavedChars === undefined
          ? ""
          : `\nEstimated visible-body change: ${-marginalSavedChars} chars (negative means smaller).`;
      const inlineNotes = notes.length ? `\nInline notes: ${notes.join(", ")}${more}` : "";
      return {
        content: [{ type: "text", text: `${successText}${inlineNotes}${change}` }],
        details: {
          ok: true,
          blockId: record.blockId,
          alias: hydrated?.alias,
          depth: record.depth,
          coveredMessageCount: record.coveredMessageCount,
          estimatedSavedChars: record.estimatedSavedChars,
          estimatedSavedTokens: estimateTokensFromChars(record.estimatedSavedChars),
          ...(validation.autoExpandedEnd ? { autoExpandedEnd: validation.autoExpandedEnd } : {}),
          ...(inlineDiagnostics.length ? { inlineDiagnostics } : {}),
          ...(marginalSavedChars === undefined ? {} : { marginalSavedChars }),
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
