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
| Persistence | One Pi custom entry (`pi-dcp:block`, schema v1) per block, appended to the **current branch** |
| Projection | Pure `context` hook: fold covered messages out, inject block headers, tag the rest with `@mN@` |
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

IDs are validated before anything is written. On a bad range, an ID that points at a torn
tool-call/tool-result pair, or a range that would swallow the active turn, the tool returns an
error that contains:

* the **Valid ID Space (SSOT)** — a compact snapshot of what currently exists on this branch, and
* **ready-to-use valid presets** — ranges that are guaranteed to pass validation, so a retry is a
  copy-paste rather than a guess.

Fault-tolerant parsing means `@m0012@`, `#b01`, `m12:3`, and ` M5 ` all normalize to the same IDs.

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

Every LLM request passes through a pure function (no disk writes, inputs never mutated):

1. **Fold** — messages covered by a top-level block are replaced by that block's header + summary;
   blocks are emitted where their covered range started.
2. **Role normalization** — adjacent block placeholders, and a block that lands right before an
   active user message, are merged so the message stream stays role-alternating.
3. **Passive pruning** (optional) — see below; only touches active, uncompressed messages.
4. **Tagging** — every remaining active message gets a trailing `\n@mN@` marker so the model can
   reference it in the next `compress` call.

Marker injection is stable: adding a new turn never rewrites earlier markers, which keeps prompt
caching intact for the untouched prefix.

## Passive pruning (opt-in)

Useful when raw capacity matters more than cache reuse — local models, big tool outputs. All three
rules are stateless and skip the most recent `protectedRecentTurns` user turns.

| Rule | Effect |
| --- | --- |
| `deduplicateTools` | Identical `(tool, canonical args)` calls keep only the latest result; earlier ones become `[DCP deduped: …]` |
| `supersedeWrites` | An earlier `write` to a file that was written again keeps its args but loses `content` (`[DCP superseded: …]`) |
| `purgeErrors` | `isError` tool results older than `purgeErrorAfterTurns` keep their error text, but large (>500 chars) input arguments of the failed call are purged |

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
2. `<workspace>/.pi/pi-dcp.json`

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

Values that fail validation fall back to the default, and the resolved config reports warnings in
the UI at `session_start` (unparseable file, invalid type, or `maxContextPercent <=
minContextPercent`).

Two starting points:

* **Cloud API / prompt cache matters** — keep `passivePruning.enabled: false` (the default). The
  projected prefix stays byte-stable, so cache hits keep coming.
* **Local model / capacity matters** — enable `passivePruning`. Expect lower cache hit rates.

Set `ui.showStatusBar: false` to silence the `DCP: 2 blks (~3.1k tokens saved)` status entry.

### Global switches

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. `false` makes every hook a no-op: no projection, no nudges, no system prompt section, no echo stripping. |
| `disabledModels` | `[]` | `"provider/modelId"` keys that behave as if `enabled` were `false` on that model. |

### Passive pruning

| Key | Default | Meaning |
| --- | --- | --- |
| `passivePruning.enabled` | `false` | Master switch for turn pruning (see above). |
| `deduplicateTools` | `true` | Replace a tool result superseded by a later identical call with a one-line pointer. |
| `supersedeWrites` | `true` | Drop file contents from earlier reads once a later write or re-edit supersedes them. |
| `purgeErrors` | `true` | Drop tool errors once they stopped being actionable. |
| `purgeErrorAfterTurns` | `4` | Turns an error stays visible before it becomes a candidate. |
| `protectedRecentTurns` | `4` | Trailing turns that are never pruned. |
| `protectedTools` | `["compress"]` | Tools whose results are never pruned. `compress` is always protected, so a range can never be built on pruned history. |

### Context limits and nudges

`compress` is also advertised proactively. There are exactly two tiers: **soft** (fold now, if it
is convenient) and **critical** (stop and compress). Once usage crosses the soft threshold and
compressing would actually save something, pi-dcp renders a `<dcp-system-reminder>` onto the
**current tail message**. That reminder always embeds the full authoritative ID space, so the model
reads the legal `mN`/`bK` boundaries up front instead of guessing and retrying after an error:

```
<dcp-system-reminder>
Context budget: 112.0k / 200.0k tokens (past 100.0k soft target).
Consider folding completed ranges with `compress` using the IDs below.

--- Current ID Space ---
Timeline: [b1] -> [b2] -> [m5..m10]
Top-level blocks:
- b1 (depth:0, 2 msgs, p:3): Inspect projector pipeline
- b2 (depth:0, 2 msgs, p:3): Fix recall enricher overflow
Active uncompressed ranges: m5..m10 (6 msgs, ~10.0k tokens)
- Latest user message: m10
- Compressible before latest user msg: m5..m9
</dcp-system-reminder>
```

Both sides of that fraction are **configured budgets**, never the model's hard window. Quoting the
window as a denominator is what made a 230k usage on a 1M-token model read as "MAX LIMIT REACHED
(23%)". The three variants differ only in the reason clause — `past <N> soft target`, `<N>
assistant turns since the last user message`, or `exceeded: … (configured ceiling)` — and the
ceiling variant is the only place the model window is ever mentioned.

Only the tail is ever touched: no snapshot is written into history, so every earlier prefix stays
byte-identical and prompt caching keeps working. Echoed reminders are stripped again on
`message_end`.

All volumes are reported in **tokens**, estimated at 4 characters per token
(`src/tokens.ts`). Persisted values — `DcpBlockRecord.estimatedSavedChars` and
`BranchMessageNode.textLength` — keep storing characters, so existing session files stay
100% compatible and no schema migration is needed; conversion happens only at display and
gating time, once per total rather than per message.

Thresholds resolve in three tiers: per-model map → **the tighter of** the global absolute limit and
`*ContextPercent` of the window. Taking the smaller value keeps the percentage knobs effective on
small windows (a 128k model gets min = 64k / max = 102.4k, not the 100k / 200k absolute defaults).
A limit is either a token count or a percentage string (`"60%"`).

Inside the soft band, a reminder re-fires only when usage has actually grown since the last one:
**either** `nudgeStepPercent` of the window **or** `nudgeStepTokens` more tokens (OR). A single
large tool output therefore triggers immediately, while a chat that barely grows stays quiet.
Executing `compress`, or usage dropping back below the soft floor, resets that watermark.

| Key | Default | Meaning |
| --- | --- | --- |
| `contextLimits.enabled` | `true` | Master switch for nudging. |
| `minContextLimit` | `100000` | Global floor; below it no nudge fires. |
| `maxContextLimit` | `200000` | Global ceiling; at or above it the "max limit reached" nudge fires. |
| `minContextPercent` | `50` | Percentage fallback for the floor. |
| `maxContextPercent` | `80` | Percentage fallback for the ceiling; must be greater than `minContextPercent`. |
| `modelMinLimits` | `{}` | Per-model floor overrides, e.g. `{"anthropic/claude-sonnet-4": 120000}`. |
| `modelMaxLimits` | `{}` | Per-model ceiling overrides. |
| `nudgeStepPercent` | `10` | OR condition 1: percentage points of the window usage must grow by since the last nudge. `null` or `0` disables this branch. |
| `nudgeStepTokens` | `25000` | OR condition 2: tokens usage must grow by since the last nudge. `null` or `0` disables this branch. |
| `minCompressibleTokens` | `1000` | Net-yield gate: a nudge needs at least this many compressible tokens (estimated at 4 chars/token) in the safe prefix, or 2+ top-level blocks to merge. Prevents busywork nudges. The legacy `minCompressibleChars` is still accepted and converted on load. |
| `iterationNudgeThreshold` | `12` | Assistant steps without user input before an iteration nudge may fire inside the soft band. |
| `nudgeFrequency` | `5` | **Deprecated**, ignored. Kept only so older config files still load. |
| `nudgeForce` | `"soft"` | `"soft"` attaches the turn nudge to the preceding assistant message; `"strong"` attaches it to a user message. |
| `summaryBuffer` | `true` | Subtract the estimated size of active summaries from measured usage before the max check, so summaries do not trigger cascading emergency nudges. |
| `prompts.injectSystemPrompt` | `true` | Inject the DCP system prompt section (only while `compress` is an active tool). It states the anti-echo rule and when compressing is worth it. |

If both `nudgeStepPercent` and `nudgeStepTokens` are disabled, config loading warns and falls back
to the defaults — otherwise the soft tier would fire once and never again.

### Static model roles

Assign exact `provider/modelId` keys to named roles. A role only customizes the existing lower and upper context thresholds and pressure action text. All other configuration and trigger behavior remain global.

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
| `message_end` | Strip echoed `@mN@` marker lines and `<dcp-system-reminder>` tags from assistant output |
| `context` | The pure projection described above, plus the tail-anchored pressure nudge |
| `tool_result` | Enrich `session_search` results (no-op when that extension is absent) |

## Validation rules in brief

A range must: reference existing IDs, stay in timeline order, avoid tearing a tool call from its
result, avoid covering only part of a block, avoid including the active turn, and stay inside the
current branch. Blocks may nest freely; `depth` is derived, never supplied.

## Development

```bash
npm install
npm run typecheck
npm test
npm run check
```

Layout:

```text
src/
  index.ts            # extension entry: hooks + compress tool
  types.ts            # block records, runtime state, config shape, message narrowing
  config.ts           # two-level config loading, merging, validation warnings
  tree-store.ts       # rebuild the block tree from getBranch(), assign mN/bK aliases
  validator.ts        # ID normalization and range validation
  tokens.ts           # chars<->tokens estimate + `X.Xk` formatting (zero-dependency leaf)
  id-space.ts         # SSOT snapshot + guaranteed-valid retry presets
  projector.ts        # pure context projection (fold, prune, tag, nudge)
  nudges.ts           # threshold resolution, pressure evaluation, tail nudge injection
  prompts.ts          # system prompt section and the pressure nudge formatter
  strip.ts            # remove echoed @mN@ markers and reminder tags
  recall-enricher.ts  # tool_result enrichment for session_search
test/
  tokens.test.ts                 # token estimation and formatting
  tree-store.test.ts             # alias assignment, branch rebuilds
  validator-and-id-space.test.ts # validation and preset generation
  projector.test.ts              # folding, purity, all three pruning rules
  nudges-and-config.test.ts      # limit resolution, step gates, config merging
  strip.test.ts                  # echo stripping, idempotence, false positives
  recall-enricher.test.ts        # ancestor path, dedupe, overflow, cleanup
  interop.test.ts                # pi-dcp standalone + cross-extension lifecycle
```

The interop test runs only when a sibling `pi-session-search` checkout exists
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
