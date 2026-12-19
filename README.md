# pi-dcp

[![CI](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Branch-aware hierarchical context compression** for [Pi Coding Agent](https://github.com/earendil-works/pi).
The model folds finished work into nestable summary blocks with one tool — `compress` — instead of
losing it to a single linear compaction pass.

*English · [中文](README.zh-CN.md)*

*Locator & real-Pi evaluation summary: [docs/locator-evaluation.md](docs/locator-evaluation.md).*

## Why

Pi's built-in compaction summarizes a whole prefix of the conversation. That is lossy in a
particular way: every detail becomes equally second-hand, the summary cannot be revisited as work
continues, and there is no way back to the original wording.

pi-dcp keeps the **hierarchy** instead:

```
m1..m20   ──compress──▶  #b1  "auth race condition root cause"
m21..m48  ──compress──▶  #b2  "patch + verification"
#b1,#b2   ──compress──▶  #b3  "auth module milestone"
```

Each block is a summary the model wrote itself, at the granularity it chose, and blocks nest. The
raw messages stay untouched in the session JSONL, so any block can be expanded back to raw text on
demand (see [Recall](#recall--expanding-blocks-back)).

## Design at a glance

| Piece | What it does |
| --- | --- |
| Verified kernel | Dafny 4.11.0 fold/projection/delivery core (`kernel/*.dfy`) compiled to checked-in `build/core.cjs` |
| Unified surface (`src/surface.ts`) | Compiles `(locator.mode, inlineReferences)` once into an exhaustive `AddressingBehavior × ReferenceBehavior` ADT so tool schema, system prompt, nudges, `/dcp` header, and runtime stay atomically aligned |
| `compress` tool | Folds a contiguous range of messages and/or top-level blocks into one block; defaults to zero-injection `line-prefix` (`start`/`end`), with 100% legacy `seq` (`startId`/`endId`) compatibility |
| Space topology (`src/ranges.ts`) | Locator-agnostic timeline topology rendering compact O(blocks+runs) `Visible Timeline` (zero-injection) or `ID Space` (`seq`) snapshots |
| Persistence | Branch-local custom entries: `pi-dcp:block`, `pi-dcp:nudge` and `pi-dcp:user-origin` |
| Projection | `context_with_system`: fold covered messages, emit block summaries, keep active messages clean in zero-injection mode (or tag `@mN@` in `seq`), and replay anchored nudges |
| Passive pruning | Optional, stateless, aggressive: dedupe tool results, supersede writes, purge old error arguments |
| Recall | `tool_result` hook expands folded blocks when `session_search` hits inside them (locator-aware labels) |
| Context limits | Optional anchored `<dcp-system-reminder>` nudges once usage crosses `minContextLimit`, escalating at `maxContextLimit` |
| System prompt | `before_agent_start` injects the mode-matched DCP prompt section while `compress` is active |
| Echo stripping | `message_end` removes echoed reminder tags (and `@mN@` markers in injected modes) from assistant output |

Because blocks are branch-bound custom entries, `/undo`, `/tree`, and forking behave correctly for
free: a rewind to before a compression simply means those blocks are not on the branch anymore.

## Install

Requires Pi **1.7.0** or newer (Node **22+**). End users do **not** need Dafny or a build step: the
compiled kernel (`build/core.cjs`) is pre-built and shipped with the package.

```bash
pi install git:github.com/LiHtCocoa/pi-dcp
# or: pi install npm:pi-dcp
# or: pi install ./pi-dcp
```

Manual install: copy or symlink into `~/.pi/agent/extensions/`, then `/reload`. The `compress` tool
and a `DCP: …` status entry should appear.

Pair it with [pi-session-search](https://github.com/LiHtCocoa/pi-session-search) for the full loop
(compress → search → expand). Neither extension requires the other.

## The `compress` tool

By default (`locator.mode: "line-prefix"`), pi-dcp uses **zero-injection line-prefix addressing**: no `@mN@` or `#bK` markers are injected into conversation messages. Ranges are addressed by copying a unique prefix of any visible line (or folded block title), with optional `user:` / `assistant:` / `tool:` / `block:` disambiguation prefixes (falling back to literal all-role matching when a line itself starts with e.g. `"user: ..."`).

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `start` | string, required (zero-injection) | — | Unique prefix of the first message line (or block title) to fold; optional `user:`/`assistant:`/`tool:`/`block:` prefix |
| `end` | string, required (zero-injection) | — | Unique prefix of the last message line (or block title) to fold, inclusive |
| `startOccurrence` / `endOccurrence` | `"earliest"` \| `"latest"` \| number | — | Optional tie-breaker when a line prefix repeats across multiple turns |
| `startId` / `endId` | string, required (legacy `seq`) | — | Injected-ID range bounds (`m5`, `@m5@`, `b1`) when `locator.mode` is `"seq"` |
| `title` | string, required | — | Short semantic title for the folded sub-task (truncated to 80 chars) |
| `summary` | string, required | — | Self-contained summary: decisions, exact paths, symbol names, verified facts, open constraints |
| `excerpts` | array, optional (`mode: "structured"`) | — | Structured verbatim excerpts (`{ ref, lineContains?, pattern?, flags? }`) scoped to a single message/block inside the range |
| `priority` | number, 1–5 | `3` | 1 = critical architectural decision, 5 = exploratory chatter |
| `obligations` | record<string, string>, optional | — | Hard key/value facts or constraints carried forward by this block and verified against `summary` |
| `resolvedObligations` | string[], optional | — | Keys of previously carried obligations explicitly discharged when re-folding child blocks |

Typical flow (default zero-injection `line-prefix`):

```text
1. … work on a self-contained sub-task …
2. compress start="Investigate auth race condition" end="All 14 auth tests passing"
            title="auth race condition root cause" summary="<summary>"
   → [DCP] Compressed range -> new summary block ("auth race condition root cause", depth: 0, …)
3. later: compress start="auth race condition root cause" end="patch + verification"
            title="auth module milestone" summary="<summary>"
   → new block ("auth module milestone", depth: 1)
```

Legacy `seq` mode (`"locator": { "mode": "seq" }`) preserves the original `@mN@` / `#bK` workflow and `startId` / `endId` schema with 100% compatibility, and `session_start` dynamically re-registers the `compress` tool schema whenever project configuration overrides `locator.mode` or `inlineReferences`.

### Addressing modes & unified behavior/knowledge surface

Tool behavior and model-facing knowledge are compiled together in `src/surface.ts` from a single typed ADT (`CompressBehavior = AddressingBehavior × ReferenceBehavior`). Changing `locator.mode` or `inlineReferences` atomically updates:

- `compress` tool parameters, description, and `promptSnippet`
- `before_agent_start` DCP system prompt section
- `<dcp-system-reminder>` action wording, `![[self]]` codemode tip, and snapshot heading
- `/dcp` browser header (`Visible Timeline` vs `ID Space`) and block rendering
- Runtime boundary validation, silent-toolCall auto-closure, and recall enrichment

| Config branch | Addressing family | Marker injection | Tool endpoints |
| --- | --- | --- | --- |
| `locator.mode: "line-prefix"` *(default)* | `zero-injection` | None (strict 0 marker leak) | `start`, `end` (+ optional `role:` prefix with literal fallback) |
| `locator.mode: "seq"` *(legacy compatible)* | `injected-id` | `@mN@` / `#bK` | `startId`, `endId` |

### When a call is invalid

IDs, line prefixes, and good-compression invariants are validated by the verified kernel before the block is
written. Calls with empty/whitespace titles or materialized summaries, invalid obligation keys or
values, dropped/mutated required obligations (including obligations inherited from folded child
blocks unless listed in `resolvedObligations`), or summaries that omit required obligation facts
are rejected (`isError: true`) without mutating session history. If only the end cuts a tool batch, `compress`
automatically extends it through the contiguous matching results in the safe prefix (`details.autoExpandedEnd`).
In zero-injection modes, if `start` lands on a `toolResult` whose paired assistant turn contains only silent `toolCall`/thinking blocks (no visible prose to anchor on), `compress` automatically closes the range start over those silent assistant turns while still failing closed on visible-prose splits or partial parallel tool batches.

For invalid ranges, including splits that cannot be closed safely, the error includes:

* the current **Visible Timeline** (zero-injection) or **Valid ID Space (SSOT)** (`seq`) — an O(blocks+runs) decision map of what currently exists on this branch, and
* **validated copyable ranges / presets**, when available, for retrying with the current branch state.

Snapshots show estimated sizes, any **Block merge candidate** (at least two safe top-level blocks whose combined share reaches `blockMergeDominancePercent`), and a **Safe tail** ending at a validated boundary when available. In legacy `seq` mode, tolerant ID parsing still normalizes `@m0012@`, `#b01`, `m12:3`, and ` M5 ` to `m12`, `b1`, `m12`, and `m5`.

### Context references (`inlineReferences`, opt-in)

Off by default (`inlineReferences: { enabled: false }`). Two opt-in modes are supported across both zero-injection and legacy `seq` locators:

- **`mode: "structured"`** — exposes an optional `excerpts` array on `compress` to copy exact lines or single-message-scoped RegExp matches from inside the folded range without inventing custom Markdown tags.
- **`mode: "inline"`** — legacy `![[...]]` Markdown embed syntax inside `compress.summary` (`![[m12]]` / `![[b3]]` / `![[m12.text]]` / `![[match(...)]]` in `seq`, or `![[quote:<prefix>]]` / `![[match(quote:<prefix>, /re/flags)]]` in zero-injection). `allowSelf` defaults to `false` when `inlineReferences` is off or structured, and can be set explicitly (`allowSelf: false | true`) in `inline` mode; `![[self]]` hints appear in prompts and nudges strictly if and only if `inline` + `allowSelf: true` is active.

Enable in `~/.pi/agent/pi-dcp.json` or a trusted workspace's `.pi/pi-dcp.json`:

```json
{
  "inlineReferences": { "enabled": true, "mode": "structured" }
}
```

Or legacy `seq` inline embeds:

```json
{
  "locator": { "mode": "seq" },
  "inlineReferences": { "enabled": true, "mode": "inline", "allowSelf": true }
}
```

In `mode: "inline"`, `compress.summary` Markdown can mix generated notes and verbatim excerpts:

```markdown
The parser's current implementation:
![[m12]]

Relevant failing tests:
![[match(m18, /^FAIL.*$/gm)]]

Prior decision: [[b2]]
```

- `![[mN]]` / `![[bK]]` (or `![[quote:<prefix>]]` in zero-injection) embeds a visible text body **within the selected compression range**. A block embeds its current summary, not its hidden descendants. Tool-call arguments are represented as inert text; images, private reasoning and DCP control metadata are not embedded.
- `![[mN.text]]` embeds only visible prose text blocks of message `mN`, excluding `[toolCall:...]` JSON blocks (tool-call-only messages report `unresolved`). Works inside `match(...)` as well, e.g. `![[match(m12.text, /^Error:.*$/gm)]]`.
- `![[self]]` (only when `mode: "inline"` and `allowSelf: true`) embeds the visible assistant text block written **immediately before** the `compress` call (or the enclosing `codemode` call), stripping echoed DCP markers and running a single non-recursive pass over any inline references inside that text. When `allowSelf` is `false` or inline mode is off/structured, active `![[self]]` embeds are rejected with an actionable error instead of storing literal `"![[self]]"`.
- `![[match(target, /pattern/flags)]]` selects full matches using native JavaScript RegExp scoped strictly to that single message/block. Without `g`, it takes the first match; with `g`, matches are joined with newlines. Nested `match` calls can refine the selection.
- Plain `[[mN]]`, embeds outside the range or not visible, and invalid or timed-out expressions remain literal. A valid regex with no match inserts no text. The success response reports bounded diagnostics; none of these cases rejects an otherwise valid compression.
- CommonMark code spans, fenced/indented code blocks and escaped openers are literal. Repeated embeds and arbitrary ordering are allowed. Only expressions in the newly authored Markdown are evaluated; inserted text is never evaluated again.
- Evaluation is a one-shot operation against the originating DCP projection. The final Markdown is stored as the existing schema-v1 summary. Later compression, undo, recall, and disabling the feature do not re-evaluate it. Use `session_search` to recover archived details.

Regular expressions run in a bounded worker with no dynamic code evaluation. Expansion is resource-limited; exceeding an enhancement budget retains the affected expression. The DCP prompt advertises only the active mode's syntax when `prompts.injectSystemPrompt` is enabled. No new tool or persistence migration is required.

### Browse context with `/dcp`

Run `/dcp` in interactive Pi to inspect a read-only snapshot of the current branch.
The header is locator-aware (`Visible Timeline` in zero-injection mode, `ID Space` in `seq`) and shares the exact same snapshot renderer and block formatter used by `compress`; press `i` to expand/collapse it, or `Tab` to switch focus between the expanded header and the topic index. The index lists compression topics newest first, marking blocks as currently active, folded into a parent, or inactive (e.g. after native compaction). Press `Enter` on a topic to read the stored summary with Pi's Markdown renderer. Use arrows, Page Up/Down, Home/End to navigate; Esc returns to the index or closes the browser. The command does not send any message to the model, expand hidden descendants, or modify the session.

## Projection: what the model actually sees

The hook plans the projection without mutating its inputs:

1. **Fold** — messages covered by a top-level block are replaced by that block's header + summary;
   blocks are emitted where their covered range started.
2. **Role normalization** — adjacent block placeholders, and a block that lands right before an
   active user message, are merged so the message stream stays role-alternating.
3. **Passive pruning** (optional) — see below; only touches active, uncompressed messages.
4. **Addressing / tagging** — in the default zero-injection `line-prefix` mode, active messages stay completely untouched (zero injected markers). In legacy `seq` mode, every remaining active message gets a trailing `\n@mN@` marker.

Existing reminders replay at surviving anchors. Unchanged prefixes keep their original bytes
and reminder text; a normal non-triggering request writes no nudge entry.

Pi extension inputs matched to user messages are marked with `pi-dcp:user-origin` on the branch.
They retain internal IDs but do not count as human turns for iteration pressure, pruning or the
snapshot user list. Matching is best-effort (input text, then message text and timestamp). Old
sessions, transformed inputs or missing metadata can fall back to ordinary user treatment.

## Real-Pi evaluation summary

Live end-to-end evaluations were run in real Pi (`cliproxy/deepseek-flash`, all 13 native tools enabled, 24-item multi-wave audit + 9-question synthesis + 4-slot verbatim fidelity benchmark) across M3B, M3C, and post-polish regression (`post-polish-v1`, 6/6 completed, 0 censored, `AUDIT_VERDICT: PASS`) with independent read-only audits — see [docs/locator-evaluation.md](docs/locator-evaluation.md) for full tables and audit verdicts:

| Finding | Measured Evidence (real Pi, `cliproxy/deepseek-flash`) |
| --- | --- |
| Zero marker leakage | Across M3B/M3C and `post-polish-v1`, all `pi-dcp` outputs in zero-injection arms leaked **0** `@mN@`/`#bK`/`@xxxx@` markers and produced **0** visible-text marker echoes, vs **6–30 turns/run** pre-strip `@mN@` echo in `seq` (9–23 turns/run in `post-polish-v1`) |
| Silent-toolCall boundary closure | After adding silent-toolCall start closure, `rangeBoundary` rejections dropped from **15/56 (26.8%)** in M3B to **0/13 (0%)** in M3C and **0/22 (0%)** in `post-polish-v1` (18 live silent-start closures verified across M3C + `post-polish-v1`; 4/4 `endpointNotFound` rejections in `post-polish-v1` recovered within 1–2 turns) |
| Unified `line-prefix` & task accuracy | In `post-polish-v1`, all 4 `line-prefix-*` runs (`line-prefix-off` & `line-prefix-structured`) completed with **24/24 (100%)** audit accuracy, **9/9 (100%)** final synthesis, **4/4 (100%)** verbatim fidelity, **0** stale-value errors, and clean resolution of both bare literal (41/44) and optional `user:`/`tool:` prefixed anchors (3/44) |
| Why `inlineReferences` defaults to `off` | Across 32 live runs (M3B + M3C + `post-polish-v1`), live adoption of `excerpts` and `![[...]]` was **0** while direct summary writing achieved 100% verbatim fidelity; keeping it opt-in avoids unused prompt/schema tokens |

## Passive pruning (opt-in)

Useful when raw capacity matters more than cache reuse — local models, big tool outputs. All three
rules are stateless and skip the most recent `protectedRecentTurns` user turns.

| Rule | Effect |
| --- | --- |
| `deduplicateTools` | Identical `(tool, canonical args)` calls keep only the latest result; earlier ones become `[DCP deduped: …]` |
| `supersedeWrites` | An earlier `write` to a file that was written again keeps its args but loses `content` (`[DCP superseded: …]`) |
| `purgeErrors` | `isError` tool results at least `purgeErrorAfterTurns` turns old keep their error text, but large (>500 chars) input arguments of the failed call are purged |

## Recall — expanding blocks back

`session_search` sees the raw log, so a hit can land inside a message that the model no longer sees.
pi-dcp rewrites those results before the model reads them:

* **Ancestor path** — e.g. `#b3 (top-level) -> #b1 (leaf)`, plus each block's title and depth.
* **Leaf expansion** — the raw messages of the leaf block around the hit are inlined once per block,
  even if several hits landed in it.
* **Overflow to disk** — when expansion exceeds `maxInlineChars`, only local windows around each hit
  stay inline and the full transcript is written to a temp file whose path is reported back.
  Files older than `tempFileRetentionDays` are cleaned up at session start.

## Configuration

Two levels, merged (project overrides global):

1. `~/.pi/agent/pi-dcp.json`
2. `<workspace>/.pi/pi-dcp.json` (trusted projects)

Defaults:

```json
{
  "enabled": true,
  "locator": { "mode": "line-prefix" },
  "inlineReferences": { "enabled": false, "allowSelf": false, "mode": "inline" },
  "disabledModels": [],
  "modelRoles": {},
  "roles": {},
  "passivePruning": {
    "enabled": false,
    "deduplicateTools": true,
    "supersedeWrites": true,
    "purgeErrors": true,
    "purgeErrorAfterTurns": 4,
    "protectedRecentTurns": 4,
    "protectedTools": ["compress"]
  },
  "contextLimits": {
    "enabled": true,
    "minContextLimit": 100000,
    "maxContextLimit": 200000,
    "minContextPercent": 50,
    "maxContextPercent": 80,
    "modelMinLimits": {},
    "modelMaxLimits": {},
    "nudgeStepPercent": 10,
    "nudgeStepTokens": 25000,
    "minCompressibleTokens": 1000,
    "blockMergeDominancePercent": 50,
    "iterationNudgeThreshold": 12,
    "nudgeForce": "soft",
    "summaryBuffer": true
  },
  "prompts": {
    "injectSystemPrompt": true
  },
  "recall": {
    "maxInlineChars": 20000,
    "overflowSnippetRadius": 1500,
    "tempFileRetentionDays": 7
  },
  "ui": {
    "showStatusBar": true
  }
}
```

Invalid values generally fall back to the inherited setting or default. Configuration warnings
(such as unreadable JSON or invalid percentage ordering) appear in the UI at `session_start`.

Two starting points:

* **Cloud API / prompt cache matters** — keep `passivePruning.enabled: false` (the default). The
  projected prefix stays byte-stable, so cache hits keep coming.
* **Local model / capacity matters** — enable `passivePruning`. Expect lower cache hit rates.

Set `ui.showStatusBar: false` to silence the `DCP: 2 blks (~3.1k tokens saved)` status entry.

### Global switches

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | `false` disables projection, nudges, origin tracking, the DCP system section and echo stripping. It does not unregister tools or disable recall. |
| `disabledModels` | `[]` | `"provider/modelId"` keys that behave as if `enabled` were `false` on that model. |

### Passive pruning

| Key | Default | Meaning |
| --- | --- | --- |
| `passivePruning.enabled` | `false` | Master switch for turn pruning (see above). |
| `deduplicateTools` | `true` | Replace a tool result superseded by a later identical call with a one-line pointer. |
| `supersedeWrites` | `true` | Replace the content argument of earlier writes to the same file. |
| `purgeErrors` | `true` | Purge large string arguments of old failed calls, retaining the error text. |
| `purgeErrorAfterTurns` | `4` | Turns an error stays visible before it becomes a candidate. |
| `protectedRecentTurns` | `4` | Trailing turns that are never pruned. |
| `protectedTools` | `["compress"]` | Tools whose results are never pruned. `compress` is always protected. |

### Context limits and nudges

At a safe boundary, sufficient compressible history and a fresh usage reading can trigger a
**soft** reminder (including an iteration reminder) or a **critical** warning. For example:

```
<dcp-system-reminder>
Context budget: 112.0k / 200.0k tokens (past 100.0k soft target).
Consider folding completed ranges with `compress` using the IDs below.

--- Current ID Space ---
Timeline: [b1] -> [b2] -> [m5..m10]
Top-level blocks (2, ~2.0k tokens, 17% of compressible):
- b1 (depth:0, 2 msgs, ~1.0k tok, p:3): Inspect projector pipeline
- b2 (depth:0, 2 msgs, ~1.0k tok, p:3): Fix recall enricher overflow
Active uncompressed ranges: m5..m10 (6 msgs, ~10.0k tokens)
- User messages: m10
- Compressible before latest user (m10): m5..m9 (~9.0k tokens)
- Safe compressible tail: m5..m10 (~10.0k tokens, closed at m10)
</dcp-system-reminder>
```

The fraction shows Pi's reported usage over the resolved ceiling, not percent of the model window.
ID-space sizes and savings are estimates (four characters per token). With inline references on,
reminders also suggest `![[self]]` when `codemode` is active or the active tool list is unavailable.

A new reminder is saved once as `pi-dcp:nudge` before delivery, normally as a projected user
message after the anchor. For models requiring an assistant after tool results it is appended
to the final result instead. A retry replays the same bytes; folding or dropping the anchor
removes its reminder from view. Echoed tags are stripped on `message_end`.

After compression, Pi can still report usage from **before** the fold. No new pressure reminder
is planned until a later retained assistant reply reports positive usage on this branch.
Tool results, new user input, failed or aborted replies and zero usage do not qualify. Each
new fold restarts the wait; resuming or switching branches reconstructs it from branch order.

Thresholds use a per-model override if present; otherwise, **the tighter of** the global limit and
`*ContextPercent` of the window. Taking the smaller value keeps the percentage knobs effective on
small windows (a 128k model gets min = 64k / max = 102.4k, not the 100k / 200k absolute defaults).
A limit is either a token count or a percentage string (`"60%"`).

Inside the soft band, growth by either `nudgeStepPercent` percentage points or `nudgeStepTokens`
can trigger another reminder. Long runs can also trigger at the iteration interval without that
growth. Successful compression, a change in top-level block count, a drop of more than 10% from
the baseline, or usage below the floor resets the watermark.

| Key | Default | Meaning |
| --- | --- | --- |
| `contextLimits.enabled` | `true` | Master switch for nudging. |
| `minContextLimit` | `100000` | Global soft target before threshold resolution. |
| `maxContextLimit` | `200000` | Global critical threshold before resolution and summary buffering. |
| `minContextPercent` | `50` | Window-based cap on the global floor. |
| `maxContextPercent` | `80` | Window-based cap on the global ceiling; must exceed `minContextPercent`. |
| `modelMinLimits` | `{}` | Per-model floor overrides, e.g. `{"anthropic/claude-sonnet-4": 120000}`. |
| `modelMaxLimits` | `{}` | Per-model ceiling overrides. |
| `nudgeStepPercent` | `10` | OR condition 1: percentage points of the window usage must grow by since the last nudge. `null` or `0` disables this branch. |
| `nudgeStepTokens` | `25000` | OR condition 2: tokens usage must grow by since the last nudge. `null` or `0` disables this branch. |
| `minCompressibleTokens` | `1000` | Net-yield gate: a nudge needs at least this many compressible tokens (estimated at 4 chars/token) in the safe prefix, or 2+ safe top-level blocks (independent of the merge suggestion threshold). Prevents busywork nudges. The legacy `minCompressibleChars` is still accepted and converted on load. |
| `blockMergeDominancePercent` | `50` | Minimum percentage (greater than 0, at most 100) of safe compressible context held by top-level `b` blocks before ID space snapshots and presets recommend merging blocks (requires at least 2 top-level blocks; also supports per-role overrides under `roles.<role>.contextLimits`). |
| `iterationNudgeThreshold` | `12` | Assistant steps without user input before an iteration nudge may fire inside the soft band. |
| `nudgeFrequency` | `5` | **Deprecated**, ignored. Kept only so older config files still load. |
| `nudgeForce` | `"soft"` | Legacy setting; still parsed but does not select delivery strategy. |
| `summaryBuffer` | `true` | Subtract the estimated size of active summaries from measured usage before the max check, so summaries do not trigger cascading emergency nudges. |
| `reminderTiming` | `"legacy"` | Optional economic reminder gate mode: `"legacy"` (default, unchanged behavior), `"shadow"` (compute cooldown/gate diagnostics without altering output), or `"economic"` (filter-only gate on non-critical soft/iteration reminders; never manufactures offers or blocks `critical`). See [docs/economics/README.md](./docs/economics/README.md). |
| `prompts.injectSystemPrompt` | `true` | Inject the DCP system prompt section (only while `compress` is an active tool). It states the anti-echo rule and when compressing is worth it. |

If both `nudgeStepPercent` and `nudgeStepTokens` are disabled, config loading warns and falls back
to the default growth steps.

### Static model roles

Assign `provider/modelId` keys to named roles. A role can override `contextLimits.enabled`,
`minContextLimit`, `maxContextLimit`, `iterationNudgeThreshold`, `blockMergeDominancePercent`
and the pressure action text. The legacy `nudgeForce` field is accepted but has no effect.

Alternatively, prefix a JavaScript pattern with `regex:` (no delimiters or flags). Exact keys win, then the first matching pattern in merged declaration order. Patterns test the entire `provider/modelId` string; use `^` and `$` to anchor both ends. Empty or invalid patterns warn and are skipped.

```json
{
  "modelRoles": {
    "openai/gpt-5": "planner",
    "regex:^openai/gpt-.*$": "worker",
    "anthropic/claude-sonnet-4": "worker"
  },
  "roles": {
    "planner": {
      "contextLimits": { "minContextLimit": 80000, "maxContextLimit": 150000 },
      "prompts": { "pressure": {
        "softAction": "Compress completed subtasks when convenient.",
        "iterationAction": "Consolidate completed planning steps.",
        "ceilingAction": "Compress completed work before continuing."
      } }
    },
    "worker": {
      "contextLimits": { "minContextLimit": 120000, "maxContextLimit": 180000 }
    }
  }
}
```

There is no default role, command, flag, or environment-based role selection. Unmapped models use the global configuration, including existing per-model limit overrides. Role limits take precedence over the corresponding legacy model limit for that mapped model and accept the same token counts or percentage strings. Missing role fields inherit the existing global policy, including the three pressure actions (optionally configured at top-level `prompts.pressure`). Unknown roles warn at configuration load and fall back to global.

Global and trusted project role definitions merge by field, and model assignments merge by key (project `null` removes an inherited assignment). The configuration is loaded at session start; selection is a static lookup by the current model.

## Hooks used

| Hook | Purpose |
| --- | --- |
| `session_start` | Load config, dynamically sync the `compress` tool schema/surface, report validation warnings, rebuild the block tree, refresh the status bar, clean expired temp files |
| `session_tree` | Rebuild after `/tree` navigation or `/undo`, and drop the stale nudge watermark |
| `session_shutdown` | Drop cached state, the nudge tracker, and the status entry |
| `before_agent_start` | Add or remove the DCP system prompt section (`prompts.injectSystemPrompt`) |
| `input`, `message_end` | Match extension input to user messages; strip DCP echoes from assistant output |
| `turn_start`, `agent_end` | Flush pending origin marks once user entries exist |
| `context_with_system` | Flush origins, project history, replay reminders and commit any new nudge |
| `tool_call`, `tool_execution_end`, `turn_end` | Track the calling assistant batch for inline references and expire request-local state |
| `tool_result` | Enrich `session_search` results (no-op when that extension is absent) |

## Validation rules in brief

A range must: reference existing IDs, stay in timeline order, avoid tearing a tool call from its
result, avoid covering only part of a block, avoid including the active turn, and stay inside the
current branch. Blocks may nest freely; `depth` is derived, never supplied.

## Formally verified kernel

Core state-machine invariants are specified and proved in Dafny 4.11.0 (`kernel/Core.dfy`,
`kernel/Economics.dfy`, `kernel/Kernel.dfy`, `kernel/Proofs.dfy`, `kernel/EconomicsProofs.dfy`,
`kernel/Demo.dfy`) and compiled into the deterministic checked-in runtime `build/core.cjs` via `src/kernel.ts`:

* Partition ownership & contiguity (`P1`), frame & protected-suffix preservation (`P2`), tool-call/result
  pair atomicity (`P3`), monotonic revision staleness (`P4`), deterministic prefix replay (`P5`),
  strict fold progress (`P6`), and exact authorization equivalence (`P7`).
* Alignment-checked projection plans, leak-free recall slicing, inline-scope identity resolution,
  passive pruning eligibility, at-most-once nudge delivery gating, and filter-only economic cooldown &
  BigInt interval certificate gating (`E1`–`E4`).

See [docs/SPEC.md](./docs/SPEC.md) for theorem mappings and host assumptions,
[docs/CONTRACTS.md](./docs/CONTRACTS.md) for the end-to-end acceptance matrix,
[docs/economics/README.md](./docs/economics/README.md) & [GLOSSARY.md](./GLOSSARY.md) for the
economic timing model, and [docs/adr/0001-filter-only-economic-gate.md](./docs/adr/0001-filter-only-economic-gate.md)
for the filter-only gate decision.

## Development

See [code conventions and size measurement](./CONTRIBUTING.md) before refactoring.

```bash
npm install
npm run check:js   # TypeScript/test/host checks (no Dafny required)
npm run check      # Full check: Dafny format/audit/verify/demo/build + check:js
npm run format     # Format .dfy (Dafny) and .ts/.mjs (Prettier)
npm run size       # Physical line counts across src, kernel, proof, tests, generatedRuntime
```

When editing `kernel/Core.dfy`, `kernel/Economics.dfy`, or `kernel/Kernel.dfy`, install Dafny 4.11.0,
run `npm run build`, and commit the updated LF-normalized `build/core.cjs` (verified by
`git diff --exit-code build/core.cjs` in CI).

Layout:

```text
kernel/
  Core.dfy            # pure fold state machine & partition semantics
  Economics.dfy       # pure cooldown replay, BigInt certificate comparison & filter gate types
  Kernel.dfy          # executable kernel API compiled to build/core.cjs
  Proofs.dfy          # Dafny proofs (P1–P7, projection, recall, pruning, delivery; includes EconomicsProofs)
  EconomicsProofs.dfy # billing decomposition, optimal timing tree, good compression & E1–E4 proofs
  Demo.dfy            # executable counterexample & economic gate witnesses
docs/
  SPEC.md             # formal specification & host assumptions
  CONTRACTS.md        # kernel / refinement / host / product contract matrix
  locator-evaluation.md # distilled zero-injection locator & real-Pi evaluation report
  adr/                # architecture decision records (ADR-0001)
  economics/          # economic timing model, sequential optimality & validation records
GLOSSARY.md           # domain vocabulary for folding & reminder economics
build/
  core.cjs            # pre-built LF-normalized JS kernel (checked in, zero-build install)
src/
  index.ts            # extension entry: hooks + dynamic compress tool + /dcp command
  surface.ts          # exhaustive AddressingBehavior x ReferenceBehavior -> tool/prompt/nudge/browser surface
  locators/           # locator strategy registry & production implementations (line-prefix, seq)
  locator.ts          # clean slot body extraction & shared locator utilities
  kernel.ts           # narrow ABI adapter over build/core.cjs
  economics.ts        # branch cooldown fact replay, candidate span addressability & filter-only economic gate
  history.ts          # branch recovery, intervals, aliases, tool edges & checkpoint import
  compression.ts      # range authorization, silent-toolCall closure, excerpts/inline & block commits
  ranges.ts           # locator-agnostic SpaceTopology, safe prefix metrics, snapshots & validated presets
  projection.ts       # alignment, folding, passive pruning, markers & reminder replay
  session.ts          # branch cache, pressure watermark, delivery & commit coordination
  config.ts           # configuration loading, validation, model roles & prompt templates
  inline.ts           # CommonMark inline parser, scope resolution & regex worker runner
  regex-worker.mjs    # isolated worker thread for bounded regex matching
  messages.ts         # standard message helpers, token estimation & echo stripping
  protocol.ts         # persisted v1 TypeBox schemas & cross-extension contracts
  browser.ts          # read-only /dcp interactive TUI browser
  recall-enricher.ts  # tool_result enrichment & overflow management for session_search
scripts/
  link.mjs            # wrap Dafny JS output into deterministic LF-normalized build/core.cjs
  host.mjs            # Pi 1.7 real extension loader smoke test
  size.mjs            # physical line count breakdown
  economics/          # numerical witnesses, timing DP/bridge, paired evidence & adapter checks
test/
  refinement.test.ts        # finite-model refinement against explicit leaf-set oracle
  contracts.test.ts         # end-to-end black-box product contracts
  economics.test.ts         # economic kernel ABI, replay invariants & host integration
  browser.test.ts           # read-only /dcp browsing and navigation
  inline.test.ts            # Markdown parsing, scope resolution and regex worker bounds
  c4-nudges.test.ts         # nudge persistence, replay and delivery boundaries
  tokens.test.ts            # token estimation and formatting
  tree-store.test.ts        # alias assignment, branch rebuilds and sparse records
  projector.test.ts         # folding, purity and all three pruning rules
  policy.test.ts            # policy resolution and role precedence
  nudges-and-config.test.ts # limit resolution, step gates, config merging and trust
  strip.test.ts             # echo stripping, idempotence and false positives
  recall-enricher.test.ts   # ancestor path, dedupe, overflow and cleanup
  interop.test.ts           # pi-dcp standalone + cross-extension lifecycle
```

Only the cross-extension case in `interop.test.ts` runs when a sibling `pi-session-search` checkout exists
(`../pi-session-search`, or set `PI_SESSION_SEARCH_PATH`); otherwise it is skipped, so this
repository stays independently cloneable.

Host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`,
`@earendil-works/pi-tui`, `typebox`) are declared as `peerDependencies` — Pi injects them at
runtime — and mirrored in `devDependencies` so local typechecks and host smoke run against the real
API.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md). Version 2.0.0 introduces the Dafny-verified kernel (with
100% backwards-compatible v1 session persistence) and narrows the package root export to the default
`piDcpExtension`.

## Limitations

* Blocks are summaries; they are lossy by construction. That is the point — use `session_search` to
  recover exact text.
* The ID space is branch-local. After `/undo` or `/tree`, markers from the abandoned branch are gone;
  the SSOT in the next error message tells you what is valid now.
* Passive pruning is heuristic and irreversible for the current request (raw history on disk is not
  modified).

## License

[MIT](LICENSE)
