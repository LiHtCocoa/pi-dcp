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

Because blocks are branch-bound custom entries, `/undo`, `/tree`, and forking behave correctly for
free: a rewind to before a compression simply means those blocks are not on the branch anymore.

## Install

Requires Pi **1.4.0** or newer.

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
  "passivePruning": {
    "enabled": false,
    "deduplicateTools": true,
    "supersedeWrites": true,
    "purgeErrors": true,
    "purgeErrorAfterTurns": 4,
    "protectedRecentTurns": 4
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

Two starting points:

* **Cloud API / prompt cache matters** — keep `passivePruning.enabled: false` (the default). The
  projected prefix stays byte-stable, so cache hits keep coming.
* **Local model / capacity matters** — enable `passivePruning`. Expect lower cache hit rates.

Set `ui.showStatusBar: false` to silence the `DCP: 2 blks (~12.4k chars saved)` status entry.

## Hooks used

| Hook | Purpose |
| --- | --- |
| `session_start` | Load config, rebuild the block tree, refresh the status bar, clean expired temp files |
| `session_tree` | Rebuild after `/tree` navigation or `/undo` |
| `session_shutdown` | Drop cached state and the status entry |
| `context` | The pure projection described above |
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
  config.ts           # two-level config loading and merging
  tree-store.ts       # rebuild the block tree from getBranch(), assign mN/bK aliases
  validator.ts        # ID normalization and range validation
  id-space.ts         # SSOT snapshot + guaranteed-valid retry presets
  projector.ts        # pure context projection (fold, prune, tag)
  recall-enricher.ts  # tool_result enrichment for session_search
test/
  tree-store.test.ts             # alias assignment, branch rebuilds
  validator-and-id-space.test.ts # validation and preset generation
  projector.test.ts              # folding, purity, all three pruning rules
  recall-enricher.test.ts        # ancestor path, dedupe, overflow, cleanup
  interop.test.ts                # pi-dcp standalone + cross-extension lifecycle
```

The interop test runs only when a sibling `pi-session-search` checkout exists
(`../pi-session-search`, or set `PI_SESSION_SEARCH_PATH`); otherwise it is skipped, so this
repository stays independently cloneable.

Host-provided packages (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`,
`typebox`) are declared as `peerDependencies` — Pi injects them at runtime — and mirrored in
`devDependencies` so local typechecks run against the real API.

## Limitations

* Blocks are summaries; they are lossy by construction. That is the point — use `session_search` to
  recover exact text.
* The ID space is branch-local. After `/undo` or `/tree`, markers from the abandoned branch are gone;
  the SSOT in the next error message tells you what is valid now.
* Passive pruning is heuristic and irreversible for the current request (raw history on disk is not
  modified).

## License

[MIT](LICENSE)
