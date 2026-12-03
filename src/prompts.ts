/**
 * System prompt section injected via `before_agent_start` (`event.systemPromptOptions.sections.dcp`).
 * Establishes anti-echo rules and clear criteria for when to call `compress`.
 */
export const DCP_SYSTEM_PROMPT = `You operate in a context-constrained environment managed by hierarchical context compression (\`compress\`).

Runtime metadata markers such as \`@mN@\`, \`[DCP Block #bK ...]\` headers, and \`<dcp-system-reminder>\` tags are injected by the environment for context management. Do not output, repeat, or invent them in your responses.

WHEN TO COMPRESS
Call \`compress\` to fold a completed chronological range of messages (\`mN\`) and/or existing top-level blocks (\`bK\`) into a concise, self-contained summary block when:
- A self-contained sub-task, investigation, or debugging loop is finished and verified
- Exploratory reads or dead-end attempts have served their purpose and only conclusions matter
- Earlier blocks can be elevated into a higher-level milestone block

DO NOT COMPRESS IF
- The messages are still actively needed for immediate edits, exact diffs, or error inspection
- The current sub-task is still in progress
- The range would overlap the currently executing turn or split a toolCall/toolResult pair

Raw history remains lossless in the session log (and can be recalled via \`session_search\` when available), so write dense, accurate summaries preserving exact file paths, symbol names, decisions, and unresolved constraints.`;

/** Two-tier pressure level: a soft fold-now hint, or a critical stop-and-compress warning. */
export type PressureLevel = "none" | "soft" | "critical";

/** What caused a nudge to be emitted (`none` means no nudge this turn). */
export type PressureTriggerKind = "none" | "soft" | "iteration" | "critical";

export interface PressurePromptContext {
  /** Trigger that produced this nudge (`"none"` is never formatted). */
  triggerKind: Exclude<PressureTriggerKind, "none">;
  /** Raw token count reported by the host. */
  rawTokens: number;
  /** Model context window in tokens. */
  contextWindow: number;
  /** Usage as a percentage of the window (0-100+, may exceed 100). */
  usagePercent: number;
  /** Full `renderIdSpaceSnapshot(state, { includePriority: true })` output. */
  idSpaceSnapshot: string;
}

/** `79_400` -> `"79.4k"`, `128_000` -> `"128.0k"`, `640` -> `"640"`. */
function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  return safe >= 1000 ? `${(safe / 1000).toFixed(1)}k` : `${safe}`;
}

function formatUsageLine(ctx: PressurePromptContext, suffix: string): string {
  const percent = Math.max(0, Math.round(ctx.usagePercent));
  return `Context usage: ${percent}% (${formatTokenCount(ctx.rawTokens)} / ${formatTokenCount(
    ctx.contextWindow
  )} tokens, ${suffix}).`;
}

const CRITICAL_ACTIONS = [
  "Call `compress` now to fold older, resolved history (or merge existing top-level blocks) before continuing normal work.",
  "If you are in the middle of an atomic edit or verification step, finish that step first, then compress immediately.",
];

const SOFT_ACTIONS = [
  "If an earlier sub-task or exploration range is cleanly closed and no longer needed verbatim, fold it with `compress` using the authoritative IDs below. Keep active working context uncompressed.",
];

const ITERATION_ACTIONS = [
  "You have been iterating for several assistant turns since the last user message. If an earlier exploration or completed phase is closed and no longer needed verbatim, fold it with `compress` using the authoritative IDs below.",
];

/**
 * Formats the `<dcp-system-reminder>` payload for a pressure nudge.
 *
 * Always wraps the water-level line plus the complete authoritative ID space, so the model reads
 * legal `mN`/`bK` boundaries up front instead of guessing and retrying after an error. The output
 * stays inside a single `<dcp-system-reminder>...</dcp-system-reminder>` pair so
 * `stripAssistantMessageEcho()` strips echoed copies unchanged.
 */
export function formatPressureNudge(ctx: PressurePromptContext): string {
  const header =
    ctx.triggerKind === "critical"
      ? `CRITICAL WARNING: MAX CONTEXT LIMIT REACHED (${Math.max(
          0,
          Math.round(ctx.usagePercent)
        )}%, ${formatTokenCount(ctx.rawTokens)} / ${formatTokenCount(ctx.contextWindow)} tokens).`
      : ctx.triggerKind === "iteration"
        ? formatUsageLine(ctx, "soft compression threshold reached, iteration guard")
        : formatUsageLine(ctx, "soft compression threshold reached");

  const actions =
    ctx.triggerKind === "critical"
      ? CRITICAL_ACTIONS
      : ctx.triggerKind === "iteration"
        ? ITERATION_ACTIONS
        : SOFT_ACTIONS;

  return `<dcp-system-reminder>
${header}
${actions.join("\n")}

${ctx.idSpaceSnapshot}
</dcp-system-reminder>`;
}
