# Changelog

## 1.1.0

### Added

- **Context pressure prompts now carry the full authoritative ID space.** Every soft and critical
  `<dcp-system-reminder>` embeds `--- Valid ID Space (SSOT) ---`, so legal `mN` / `bK` boundaries are
  visible up front instead of being discovered by failing a `compress` call and retrying. Overhead
  stays at roughly `50 + 28k` tokens (k = top-level blocks), i.e. 0.2–0.6% of a 100k context.
- `Active uncompressed ranges` also reports the character volume of the active region
  (`m5..m10 (6 msgs, ~40.0k chars)`), via the new `computeIdSpaceMetrics()` and
  `ActiveRange.totalChars`.
- `contextLimits.nudgeStepPercent` (default `10`) and `nudgeStepTokens` (default `25000`): a soft
  nudge re-fires only when usage actually grew since the last one, by either step (OR semantics).
- `contextLimits.minCompressibleChars` (default `4000`): net-yield gate. A nudge requires at least
  this many compressible characters in the safe prefix, or 2+ top-level blocks to merge, so empty
  prompts are no longer emitted.
- `formatPressureNudge()` and the `PressureLevel` / `PressureTriggerKind` / `PressurePromptContext`
  types.

### Changed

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
- `DcpNudgeTracker` is now an incremental watermark (`tokens` / `percent` / `topBlockCount`) plus
  the last iteration step count. `evaluateContextPressure()` replaces
  `evaluateContextThresholds()` as the decision function; the latter is still exported.

### Deprecated

- `contextLimits.nudgeFrequency` is parsed but ignored. Cooldown is now token/per­centage-delta
  driven rather than measured in array distance, which had counted `toolResult` and synthetic block
  entries alike.

### Removed (breaking)

- The static nudge constants `CONTEXT_LIMIT_NUDGE`, `TURN_NUDGE` and `ITERATION_NUDGE` are gone from
  `src/prompts.ts`, which is re-exported from the package root. Consumers importing them directly
  should switch to `formatPressureNudge({ triggerKind, rawTokens, contextWindow, usagePercent,
  idSpaceSnapshot })`. The `compress` tool contract and the persisted block schema are unchanged.

### Fixed

- `recordTrigger()` stored `percent: 0` when the host reported `percent: null`, which made
  `deltaPercent` always exceed the step and re-triggered the soft nudge on every turn. The baseline
  now derives the percentage from `tokens / contextWindow`.
- `lastIterationSteps` was not reset across user turns, delaying the iteration nudge to 2x the
  threshold on every turn after the first. It is now re-armed when the step counter shrinks.
- `gatedByLowYield` was reported as `true` even below the soft threshold. It is now only set when a
  threshold was actually crossed.
