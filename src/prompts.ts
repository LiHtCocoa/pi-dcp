import { formatTokenCount } from "./tokens.ts";
import type { PressurePromptPolicy } from "./types.ts";

/**
 * System prompt section injected via `before_agent_start` (`event.systemPromptOptions.sections.dcp`).
 *
 * Mechanics, summary expectations and the anti-echo rule only. "When to compress" is left to the
 * dynamic `<dcp-system-reminder>`, which carries the real numbers; a static checklist here would
 * duplicate it and drift from the configured budgets.
 */
export const DCP_SYSTEM_PROMPT = `This session uses \`compress\` to keep working context high-signal and within the configured token budget.

- Mechanics: \`compress\` folds a chronological range of messages (\`mN\`) and/or top-level blocks (\`bK\`) into one summary block in active context. Raw history remains lossless in the session log. Ranges cannot overlap the current turn or split a \`toolCall\`/\`toolResult\` pair.
- Summaries: A summary replaces its range in active context, so keep exact file paths, symbol names, decisions, open constraints, and user intent (quoting short directives verbatim).
- Markers: \`@mN@\`, \`[DCP Block #bK ...]\`, and \`<dcp-system-reminder>\` are environment-injected metadata—never output, repeat, or invent them.
- Pressure reminders are snapshots from the time they were sent. Always follow the latest visible ID space and compression results over older reminders.`;

/** Optional enhancement, advertised only when enabled. */
export const DCP_INLINE_REFERENCE_PROMPT = [
  "In `compress.summary`, embed visible text from the selected range with ![[m12]] (message), ![[m12.text]] (prose only, excluding tool calls), or ![[b3]] (block summary).",
  "When the user’s exact wording matters, prefer User: ![[m12]] over retyping instructions or paraphrasing them across summaries.",
  "For details that need to stay exact and follow a predictable pattern, use JavaScript RegExp: ![[match(m18, /^FAIL.*$/gm)]] keeps only lines starting with FAIL.",
  "When calling `compress` from codemode with Markdown or backticks, write the full summary (not just a preamble) as visible assistant text immediately before the call and pass `summary: \"![[self]]\"`.",
].join("\n");

/** Two-tier pressure level: a soft fold-now hint, or a ceiling stop-and-compress warning. */
export type PressureLevel = "none" | "soft" | "critical";

/** What caused a nudge to be emitted (`none` means no nudge this turn). */
export type PressureTriggerKind = "none" | "soft" | "iteration" | "critical";

export interface PressurePromptContext {
  /** Trigger that produced this nudge (`"none"` is never formatted). */
  triggerKind: Exclude<PressureTriggerKind, "none">;
  /** Raw token count reported by the host. */
  rawTokens: number;
  /** Configured soft threshold for this session, after min/max resolution. */
  softTarget: number;
  /** Configured ceiling for this session, after min/max resolution. */
  ceiling: number;
  /** Assistant steps since the last user message (iteration trigger only). */
  assistantSteps?: number;
  /** Full snapshot including its heading line, rendered with the advisory heading. */
  idSpaceSnapshot: string;
  pressure?: PressurePromptPolicy;
  /** When true, append a concise just-in-time hint for `![[self]]` in codemode. */
  inlineReferencesEnabled?: boolean;
  /** When false, suppresses the codemode-specific `![[self]]` hint (defaults to true when omitted). */
  codemodeActive?: boolean;
}

const SOFT_ACTION = "Consider folding completed ranges with `compress` using the IDs below.";

const CEILING_ACTION =
  "Call `compress` to bring context back under budget before starting new work (finish an in-progress atomic step first if needed).";

export const DEFAULT_PRESSURE_PROMPTS: PressurePromptPolicy = {
  softAction: SOFT_ACTION,
  iterationAction: SOFT_ACTION,
  ceilingAction: CEILING_ACTION,
};

/**
 * Formats the `<dcp-system-reminder>` payload for a pressure nudge.
 *
 * The fraction shows reported usage over the configured ceiling. The model's
 * hard context window is never quoted, because mixing it with the budgets is what produced
 * contradictions like "MAX CONTEXT LIMIT REACHED (23%)" on a 1M-token model whose budget is 200k.
 */
export function formatPressureNudge(ctx: PressurePromptContext): string {
  const budget = `${formatTokenCount(ctx.rawTokens)} / ${formatTokenCount(ctx.ceiling)} tokens`;
  const pressure = ctx.pressure ?? DEFAULT_PRESSURE_PROMPTS;
  let header: string;
  let action: string;

  if (ctx.triggerKind === "critical") {
    header = `Context budget exceeded: ${budget} (configured ceiling).`;
    action = pressure.ceilingAction;
  } else if (ctx.triggerKind === "iteration") {
    header = `Context budget: ${budget} (${Math.max(
      0,
      Math.round(ctx.assistantSteps ?? 0)
    )} assistant turns since the last user message).`;
    action = pressure.iterationAction;
  } else {
    header = `Context budget: ${budget} (past ${formatTokenCount(
      ctx.softTarget
    )} soft target).`;
    action = pressure.softAction;
  }

  const selfHint =
    ctx.inlineReferencesEnabled && ctx.codemodeActive !== false
      ? '\nTip: In codemode, write your full summary as visible text right before calling `compress` and pass `summary: "![[self]]"`.'
      : "";

  // The snapshot carries its own heading, supplied by the caller via
  // `renderIdSpaceSnapshot(..., { heading: "--- Current ID Space ---" })`.
  return `<dcp-system-reminder>
${header}
${action}${selfHint}

${ctx.idSpaceSnapshot}
</dcp-system-reminder>`;
}
