# Changelog

## 2.0.0

### Added

- **Dafny-verified fold kernel** (`kernel/Core.dfy`, `kernel/Kernel.dfy`, `kernel/Proofs.dfy`,
  `kernel/Demo.dfy`, `docs/SPEC.md`, `docs/CONTRACTS.md`). Core invariants for range authorization,
  tool-pair atomicity, monotonic
  revisions, contiguous partition ownership, projection alignment, recall slicing, inline-scope
  identity checks, passive pruning eligibility, and at-most-once nudge delivery are formally
  verified with Dafny 4.11.0 (`dafny audit` 0 findings, 99 verified proof obligations).
- **Pre-built deterministic kernel artifact (`build/core.cjs`)** committed to the repository and
  included in the published npm package with normalized LF line endings, so end users install
  `pi-dcp` with zero build step and without installing Dafny. CI enforces
  `git diff --exit-code build/core.cjs` against `.dfy` sources.
- **Refinement, black-box contract, and Pi host smoke suites**:
  - `test/refinement.test.ts`: finite-model refinement over legal compression sequences,
    `context_edit` omissions, and interleaved tool exchanges against an explicit leaf-set oracle.
  - `test/contracts.test.ts`: black-box product contracts for durable fold/reload, stale-version
    rejection, branch switching & compaction, inline reference failure/timeout/abort isolation,
    nudge delivery/retry, config trust gating, passive pruning, recall overflow, and `/dcp`.
  - `scripts/host.mjs` (`npm run host`): real Pi 1.7 extension loader smoke test.
- `npm run check:js` for TypeScript-only iteration without Dafny, alongside full `npm run check`
  (Dafny format/audit/verify/demo/build + Prettier + TypeScript + Vitest + host smoke + size).

### Changed

- **Architectural consolidation around the verified kernel.** Reduced the TypeScript adapter from
  22 modules to 14 flat modules (2,791 physical lines in `src/` plus 227 lines of Dafny kernel =
  3,018 handwritten runtime lines), keeping Pi hook wiring and I/O at the boundary while delegating
  all stateful partition, projection, and delivery decisions to `src/kernel.ts` / `build/core.cjs`.
- Updated TypeScript library target to `ES2024` (`target: ESNext`, requires Node 22+, matching CI).

### Breaking

- **Minimal package root export.** `src/index.ts` now exports only the default `piDcpExtension`
  instead of re-exporting internal submodules. Consumers importing internal helpers should treat
  them as private implementation details.
- **Legacy `contextLimits.nudgeForce` dropped from resolved policy.** Existing `pi-dcp.json` files
  containing `nudgeForce` continue to load without error, as the field was already a no-op.
- **Runtime dependency added:** `bignumber.js` (`9.3.1`) is now a direct dependency required by
  Dafny's compiled JavaScript kernel (`build/core.cjs`).

### Unchanged (backwards-compatible)

- All persisted session records (`pi-dcp:block`, `pi-dcp:nudge`, `pi-dcp:user-origin`, schema v1),
  `pi-dcp.json` user configuration schema, `compress` tool parameters and responses, `/dcp`
  read-only browser, passive pruning rules, and `session_search` recall enrichment remain fully
  compatible with existing sessions.

## 1.1.0

### Added

- **Context pressure prompts now carry the full authoritative ID space.** Every soft and critical
  `<dcp-system-reminder>` embeds `--- Valid ID Space (SSOT) ---`, so legal `mN` / `bK` boundaries are
  visible up front instead of being discovered by failing a `compress` call and retrying. Overhead
  stays at roughly `50 + 28k` tokens (k = top-level blocks), i.e. 0.2–0.6% of a 100k context.
- `Active uncompressed ranges` also reports the size of the active region in tokens
  (`m5..m10 (6 msgs, ~10.0k tokens)`), via the new `computeIdSpaceMetrics()` and
  `ActiveRange.totalChars`. `IdSpaceMetrics` gains `activeEstimatedTokens` and
  `compressibleActiveTokens` (the value the gate compares).
- `contextLimits.nudgeStepPercent` (default `10`) and `nudgeStepTokens` (default `25000`): a soft
  nudge re-fires only when usage actually grew since the last one, by either step (OR semantics).
- `contextLimits.minCompressibleTokens` (default `1000`): net-yield gate. A nudge requires at least
  this many compressible tokens in the safe prefix, or 2+ top-level blocks to merge, so empty
  prompts are no longer emitted. The legacy `minCompressibleChars` is still accepted and converted
  on load via `estimateTokensFromChars()`, so existing config files keep their intent
  (`4000` chars -> `1000` tokens) without edits.
- `src/tokens.ts` (new, zero-dependency leaf module): `CHARS_PER_TOKEN_ESTIMATE`,
  `estimateTokensFromChars()` and `formatTokenCount()`. Re-exported from the package root.
- `formatPressureNudge()` and the `PressureLevel` / `PressureTriggerKind` / `PressurePromptContext`
  types.

### Changed

- **Reminders report configured budgets, never the model window as a denominator.** The old
  wording divided live usage by the hard context window, so a 230k-token session on a 1M-token
  model printed `MAX CONTEXT LIMIT REACHED (23%)` — a contradiction between "exceeded" and a low
  percentage. Each variant now reads `Context budget: <usage> / <ceiling> tokens` plus one reason
  clause (`past <N> soft target` / `<N> assistant turns since the last user message` /
  `exceeded: … (configured ceiling)`), and only the ceiling variant mentions the model window at
  all.
- The reminder's snapshot heading is now `--- Current ID Space ---`, supplied once by
  `renderIdSpaceSnapshot({ heading })`; the `compress` tool keeps `--- Valid ID Space (SSOT) ---`
  for its authoritative contract replies.
- `DCP_SYSTEM_PROMPT` is rewritten to state mechanics, summary expectations and the anti-echo rule
  only. The static "WHEN TO COMPRESS / DO NOT COMPRESS IF" checklist is gone — that judgement now
  comes solely from the live reminders, so the two can no longer drift apart.
- The `compress` tool description is reduced to the interface contract and `promptGuidelines` is
  removed (it duplicated the system prompt).
- `PressurePromptContext` now carries `softTarget` / `ceiling` / `assistantSteps`; `usagePercent`
  and `contextWindow` were dropped from the reminder payload.

- **Threshold resolution takes the tighter of the global absolute limit and the percentage.**
  `minContextPercent` / `maxContextPercent` were previously shadowed by the absolute defaults, so a
  128k model could never reach `maxContextLimit: 200000`. A 128k window now resolves to
  `64000` / `102400`; a 1M window still gets `100000` / `200000`. Explicit `modelMinLimits` /
  `modelMaxLimits` still win outright, with a monotonicity guard for hand-written overrides.
- **Nudges are injected on the current tail message only.** No snapshot is written back into
  history, so earlier prefixes stay byte-identical and prompt caching keeps working.
  `passivePruning` no longer changes nudge rendering semantics.
- `iterationNudgeThreshold` default lowered from `15` to `12`.
- `session_tree` now clears the pressure tracker, so a branch switch cannot reuse a stale watermark.
- **All reported volumes are now tokens, not characters.** The `compress` success header reads
  `saved ~3.1k tokens`, the status bar reads `DCP: 2 blks (~3.1k tokens saved)`, and the pressure
  snapshot reads `~10.0k tokens`. `compress` tool `details` keeps `estimatedSavedChars` and adds
  `estimatedSavedTokens`. Conversions are done once per total, never summed per message, so
  `Math.ceil` rounding cannot accumulate.
- `DcpNudgeTracker` is now an incremental watermark (`tokens` / `percent` / `topBlockCount`) plus
  the last iteration step count. `evaluateContextPressure()` replaces
  `evaluateContextThresholds()` as the decision function; the latter is still exported.

### Deprecated

- `contextLimits.minCompressibleChars` is superseded by `minCompressibleTokens`. It is still read
  and converted on load, but only when `minCompressibleTokens` is absent.
- `contextLimits.nudgeFrequency` is parsed but ignored. Cooldown is now token/per­centage-delta
  driven rather than measured in array distance, which had counted `toolResult` and synthetic block
  entries alike.

### Removed (breaking)

- The static nudge constants `CONTEXT_LIMIT_NUDGE`, `TURN_NUDGE` and `ITERATION_NUDGE` are gone from
  `src/prompts.ts`, which is re-exported from the package root. Consumers importing them directly
  should switch to `formatPressureNudge({ triggerKind, rawTokens, contextWindow, usagePercent,
  idSpaceSnapshot })`. The `compress` tool contract and the persisted block schema are unchanged.

### Unchanged (deliberately)

- Persistence is untouched: `DcpBlockRecord.estimatedSavedChars` and
  `BranchMessageNode.textLength` still store characters, so existing session JSONL files load
  without any migration. Only display and gating convert.

### Fixed

- `recordTrigger()` stored `percent: 0` when the host reported `percent: null`, which made
  `deltaPercent` always exceed the step and re-triggered the soft nudge on every turn. The baseline
  now derives the percentage from `tokens / contextWindow`.
- `lastIterationSteps` was not reset across user turns, delaying the iteration nudge to 2x the
  threshold on every turn after the first. It is now re-armed when the step counter shrinks.
- `gatedByLowYield` was reported as `true` even below the soft threshold. It is now only set when a
  threshold was actually crossed.
