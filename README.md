# pi-dcp

[![CI](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml/badge.svg)](https://github.com/LiHtCocoa/pi-dcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Branch-aware hierarchical context compression** for [Pi Coding Agent](https://github.com/earendil-works/pi).
The model folds finished work into nestable summary blocks with one tool — `compress` — instead of
losing it to a single linear compaction pass.

*English · [中文](README.zh-CN.md)*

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
| `compress` tool | Folds a contiguous range of messages (`@mN@`) and/or top-level blocks (`#bK`) into one block |
| ID space | `@mN@` for branch-local messages, `#bK` for top-level blocks; both assigned monotonically per branch |
| Persistence | Branch-local custom entries: `pi-dcp:block`, `pi-dcp:nudge` and `pi-dcp:user-origin` |
| Projection | `context_with_system`: fold covered messages, inject block headers, tag active messages and replay anchored nudges |
| Passive pruning | Optional, stateless, aggressive: dedupe tool results, supersede writes, purge old error arguments |
| Recall | `tool_result` hook expands folded blocks when `session_search` hits inside them |
| Context limits | Optional anchored `<dcp-system-reminder>` nudges once usage crosses `minContextLimit`, escalating at `maxContextLimit` |
| System prompt | `before_agent_start` adds a DCP section (anti-echo rule + when to compress) while `compress` is active |
| Echo stripping | `message_end` removes echoed `@mN@` marker lines and reminder tags from assistant output |

Because blocks are branch-bound custom entries, `/undo`, `/tree`, and forking behave correctly for
free: a rewind to before a compression simply means those blocks are not on the branch anymore.

## Install

Requires Pi **1.7.0** or newer.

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

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `startId` | string, required | — | Range start: message marker (`m5`, `@m5@`) or top-level block anchor (`b1`) |
| `endId` | string, required | — | Range end, inclusive; same syntax, at or after `startId` |
| `title` | string, required | — | Short semantic title for the folded sub-task (truncated to 80 chars) |
| `summary` | string, required | — | Self-contained summary: decisions, exact paths, symbol names, verified facts, open constraints |
| `priority` | number, 1–5 | `3` | 1 = critical architectural decision, 5 = exploratory chatter |

Typical flow:

```text
1. … work on a self-contained sub-task …
2. compress m3 m14 "auth race condition root cause" "<summary>"
   → [DCP] Compressed (m3..m14) -> new block #b1 …
3. later: compress b1 b2 "auth module milestone" "<summary>"
   → new block #b3, depth 1
```

### When a call is invalid

IDs are validated before the block is written. If only the end cuts a tool batch, `compress`
automatically extends it through the contiguous matching results in the safe prefix. The tool
reports the requested and actual ends and the added aliases (`details.autoExpandedEnd`). This
is built into the tool, not a config key. It never
moves the start, absorbs unrelated messages or crosses into the executing assistant batch.

For invalid ranges, including splits that cannot be closed safely, the error includes:

* the **Valid ID Space (SSOT)** — a compact snapshot of what currently exists on this branch, and
* **validated presets**, when available, for retrying with the current branch state.

Snapshots show estimated sizes and a `Safe compressible tail` ending at a validated boundary
(`closed at mN`) when available. This is the trailing uncompressed run, not a reason to refold
an earlier block. A block merge candidate requires at least two safe top-level blocks whose
combined share reaches `blockMergeDominancePercent`. Check for intervening messages: the
proposed range includes them too.

For example, `@m0012@`, `#b01`, `m12:3`, and ` M5 ` normalize to `m12`, `b1`, `m12`, and `m5`.

### Inline context references (opt-in)

Enable in `~/.pi/agent/pi-dcp.json` or a trusted workspace's `.pi/pi-dcp.json`:

```json
{
  "inlineReferences": { "enabled": true }
}
```

The existing `compress.summary` Markdown can then mix generated notes and verbatim excerpts:

```markdown
The parser's current implementation:
![[m12]]

Relevant failing tests:
![[match(m18, /^FAIL.*$/gm)]]

Prior decision: [[b2]]
```

- `![[mN]]` / `![[bK]]` embeds a visible text body **within the selected compression range**. Use the canonical IDs shown in the current context. A block embeds its current summary, not its hidden descendants. Tool-call arguments are represented as inert text; images, private reasoning and DCP control metadata are not embedded.
- `![[mN.text]]` embeds only visible prose text blocks of message `mN`, excluding `[toolCall:...]` JSON blocks (tool-call-only messages report `unresolved`). Works inside `match(...)` as well, e.g. `![[match(m12.text, /^Error:.*$/gm)]]`.
- `![[self]]` embeds the visible assistant text block written **immediately before** the `compress` call (or the enclosing `codemode` call), stripping echoed DCP markers and running a single non-recursive pass over any inline references inside that text. It works standalone (`summary: "![[self]]"`), mixed with other text/embeds (`User: ![[m1]]\n\n![[self]]`), or inside `match(...)` (`![[match(self, /^## Summary[\s\S]*$/m)]]`). Useful in `codemode` to avoid JS template-literal backtick escaping errors. Active `![[self]]` embeds require `inlineReferences.enabled: true` and an immediately preceding non-empty assistant text block; otherwise the call is rejected with an actionable error instead of storing literal `"![[self]]"`.
- `![[match(mN, /pattern/flags)]]` selects full matches using native JavaScript RegExp. Without `g`, it takes the first match; with `g`, matches are joined with newlines. Nested `match` calls can refine the selection.
- Plain `[[mN]]`, embeds outside the range or not visible, and invalid or timed-out expressions remain literal. A valid regex with no match inserts no text. The success response reports bounded diagnostics; none of these cases rejects an otherwise valid compression.
- CommonMark code spans, fenced/indented code blocks and escaped openers are literal. Repeated embeds and arbitrary ordering are allowed. Only expressions in the newly authored Markdown are evaluated; inserted text is never evaluated again.
- Evaluation is a one-shot operation against the originating DCP projection. The final Markdown is stored as the existing schema-v1 summary. Later compression, undo, recall, and disabling the feature do not re-evaluate it. Use `session_search` to recover archived details.

Regular expressions run in a bounded worker with no dynamic code evaluation. Expansion is resource-limited; exceeding an enhancement budget retains the affected expression. The DCP prompt advertises this syntax when enabled (and `prompts.injectSystemPrompt` is enabled). No new tool or persistence migration is required.

### Browse context with `/dcp`

Run `/dcp` in interactive Pi to inspect a read-only snapshot of the current branch.
The header shows the same ID-space renderer used by `compress` results; press `i` to expand/collapse it, or `Tab` to switch focus between the expanded header and the topic index. The index lists compression topics newest first, marking blocks as currently active, folded into a parent, or inactive (e.g. after native compaction). Press `Enter` on a topic to read the stored summary with Pi's Markdown renderer. Use arrows, Page Up/Down, Home/End to navigate; Esc returns to the index or closes the browser. The command does not send any message to the model, expand hidden descendants, or modify the session.

## Projection: what the model actually sees

The hook plans the projection without mutating its inputs:

1. **Fold** — messages covered by a top-level block are replaced by that block's header + summary;
   blocks are emitted where their covered range started.
2. **Role normalization** — adjacent block placeholders, and a block that lands right before an
   active user message, are merged so the message stream stays role-alternating.
3. **Passive pruning** (optional) — see below; only touches active, uncompressed messages.
4. **Tagging** — every remaining active message gets a trailing `\n@mN@` marker so the model can
   reference it in the next `compress` call.

Existing reminders replay at surviving anchors. Unchanged prefixes keep their original markers
and reminder text; a normal non-triggering request writes no nudge entry.

Pi extension inputs matched to user messages are marked with `pi-dcp:user-origin` on the branch.
They retain message IDs but do not count as human turns for iteration pressure, pruning or the
ID-space user list. Matching is best-effort (input text, then message text and timestamp). Old
sessions, transformed inputs or missing metadata can fall back to ordinary user treatment.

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
  "inlineReferences": { "enabled": false },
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
| `session_start` | Load config, report validation warnings, rebuild the block tree, refresh the status bar, clean expired temp files |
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

## Development

See [code conventions and size measurement](./CONTRIBUTING.md) before refactoring.

```bash
npm install
npm run format
npm run check
npm run size
```

Layout:

```text
src/
  index.ts            # extension entry: hooks + compress tool
  compression.ts      # range selection, summary resolution, wire records and responses
  inline-parser.ts    # inline reference syntax in Markdown
  inline.ts           # materialize references within the visible range
  regex-worker.mjs    # isolate regex evaluation
  user-origin.ts      # track extension-injected user messages
  browser.ts          # read-only /dcp browser
  protocol.ts         # persisted records and cross-extension contracts
  config-schema.ts    # user configuration shape
  config.ts           # configuration loading, validation and effective model policy
  history.ts          # branch recovery, intervals, aliases and tool exchanges
  messages.ts         # standard message and content operations
  ranges.ts           # boundaries, selection, metrics and candidates
  display.ts          # ID space snapshots and tool responses
  projection.ts       # alignment, folding, markers, reminder replay and visible text
  pruning.ts          # passive pruning of projection copies only
  session.ts          # branch cache, visibility, reminders and commits
  pressure.ts         # pressure decisions and watermarks
  tokens.ts           # token estimation and formatting
  prompts.ts          # system prompt section and the pressure nudge formatter
  strip.ts            # remove echoed @mN@ markers and reminder tags
  recall-enricher.ts  # tool_result enrichment for session_search
scripts/size.mjs      # count physical lines in every file under src
scripts/differential.mjs  # compare behavior against a baseline checkout
test/
  behavior.test.ts               # frozen range, projection, pressure and recall behavior
  browser.test.ts                # read-only browsing and navigation
  inline.test.ts                 # Markdown, scope and regex evaluation
  c4-nudges.test.ts              # nudge persistence and replay
  tokens.test.ts                 # token estimation and formatting
  tree-store.test.ts             # alias assignment, branch rebuilds
  validator-and-id-space.test.ts # validation and preset generation
  projector.test.ts              # folding, purity, all three pruning rules
  nudges-and-config.test.ts      # limit resolution, step gates, config merging
  strip.test.ts                  # echo stripping, idempotence, false positives
  recall-enricher.test.ts        # ancestor path, dedupe, overflow, cleanup
  interop.test.ts                # pi-dcp standalone + cross-extension lifecycle
```

Only the cross-extension case in `interop.test.ts` runs when a sibling `pi-session-search` checkout exists
(`../pi-session-search`, or set `PI_SESSION_SEARCH_PATH`); otherwise it is skipped, so this
repository stays independently cloneable.

Host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`,
`typebox`) are declared as `peerDependencies` — Pi injects them at runtime — and mirrored in
`devDependencies` so local typechecks run against the real API.

## Changelog

See [CHANGELOG.md](./CHANGELOG.md). Note that 1.1.0 removes the exported
`CONTEXT_LIMIT_NUDGE` / `TURN_NUDGE` / `ITERATION_NUDGE` constants in favour of
`formatPressureNudge()`.

## Limitations

* Blocks are summaries; they are lossy by construction. That is the point — use `session_search` to
  recover exact text.
* The ID space is branch-local. After `/undo` or `/tree`, markers from the abandoned branch are gone;
  the SSOT in the next error message tells you what is valid now.
* Passive pruning is heuristic and irreversible for the current request (raw history on disk is not
  modified).

## License

[MIT](LICENSE)
