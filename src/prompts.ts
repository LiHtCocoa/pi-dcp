/**
 * System prompt section injected via before_agent_start.
 */
export const DCP_SYSTEM_PROMPT = `You operate in a context-constrained environment managed by hierarchical context compression (` + "`compress`" + `).

Runtime metadata markers such as ` + "`@mN@`" + `, DCP block headers, and ` + "`<dcp-system-reminder>`" + ` tags are injected by the environment. Do not output, repeat, or invent them.

WHEN TO COMPRESS
Call ` + "`compress`" + ` to fold a completed chronological range of messages (` + "`mN`" + `) and/or existing top-level blocks (` + "`bK`" + `) into a concise, self-contained summary when a sub-task is complete and verified, exploratory work is finished, or earlier blocks can be elevated.

DO NOT COMPRESS active edits, exact diffs, error inspection, an in-progress task, or a range that overlaps the current turn or splits a toolCall/toolResult pair.

Raw history remains lossless in the session log and can be recalled via ` + "`session_search`" + ` when available. Preserve exact paths, symbols, decisions, and unresolved constraints.`;

export interface PressurePromptContext {
  triggerKind: "soft" | "iteration" | "critical";
  rawTokens: number;
  contextWindow: number;
  usagePercent: number;
  idSpaceSnapshot: string;
}

function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(Math.round(value));
}

export function formatPressureNudge(ctx: PressurePromptContext): string {
  const usage = `${Math.round(ctx.usagePercent)}%, ${formatTokens(ctx.rawTokens)} / ${formatTokens(ctx.contextWindow)} tokens`;
  const critical = ctx.triggerKind === "critical";
  const lead = critical
    ? `CRITICAL WARNING: MAX CONTEXT LIMIT REACHED (${usage}).\nCall \`compress\` now to fold older, resolved history (or merge existing top-level blocks) before continuing normal work. If you are in an atomic edit or verification step, finish that step first, then compress immediately.`
    : `Context usage: ${usage} (${ctx.triggerKind === "iteration" ? "iteration reminder" : "soft threshold reached"}).\nIf an earlier sub-task or exploration range is cleanly closed and no longer needed verbatim, fold it with \`compress\`. Keep active working context uncompressed.`;
  return `<dcp-system-reminder>\n${lead}\n\n${ctx.idSpaceSnapshot}\n</dcp-system-reminder>`;
}

/** Legacy constants retained for consumers importing the former static prompt values. */
export const CONTEXT_LIMIT_NUDGE = formatPressureNudge({ triggerKind: "critical", rawTokens: 0, contextWindow: 0, usagePercent: 0, idSpaceSnapshot: "" });
export const TURN_NUDGE = formatPressureNudge({ triggerKind: "soft", rawTokens: 0, contextWindow: 0, usagePercent: 0, idSpaceSnapshot: "" });
export const ITERATION_NUDGE = formatPressureNudge({ triggerKind: "iteration", rawTokens: 0, contextWindow: 0, usagePercent: 0, idSpaceSnapshot: "" });
