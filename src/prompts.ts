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

/** Injected when context usage reaches or exceeds the configured max limit. */
export const CONTEXT_LIMIT_NUDGE = `<dcp-system-reminder>
CRITICAL WARNING: MAX CONTEXT LIMIT REACHED

Context usage is at or above the configured maximum threshold.
Call \`compress\` now to fold older, resolved history into a summary block before continuing normal work.
If you are in the middle of an atomic edit or verification step, finish that step first, then compress immediately.

Start from older, closed ranges and capture as much stale context as safely possible while keeping active working messages uncompressed.
Preserve key decisions, exact file paths, symbol names, and user intent verbatim where critical.
</dcp-system-reminder>`;

/** Injected periodically on turns when context usage is between min and max limits. */
export const TURN_NUDGE = `<dcp-system-reminder>
Context usage has crossed the soft compression threshold.
Evaluate earlier conversation turns: if any sub-task or exploration range is cleanly closed and unlikely to be needed verbatim, fold it with \`compress\`.
Keep active working context uncompressed.
</dcp-system-reminder>`;

/** Injected after sustained assistant tool iterations without user input above the min limit. */
export const ITERATION_NUDGE = `<dcp-system-reminder>
You have been iterating for several assistant turns since the last user message while context usage is elevated.
If an earlier exploration or completed phase is closed and no longer needed verbatim, fold it with \`compress\` now.
</dcp-system-reminder>`;
