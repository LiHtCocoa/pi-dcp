# 1. Filter-only economic reminder gate in the verified kernel

Date: 2026-12-15

## Status

Accepted

## Context

`pi-dcp` v2.0.0 established a Dafny-verified functional core (`kernel/Core.dfy`, `kernel/Kernel.dfy`) compiled into a checked-in `build/core.cjs` artifact, guaranteeing fold partition safety, alignment-checked projection, and at-most-once nudge delivery. However, legacy soft/iteration reminder triggers (`Decide`) rely purely on static token thresholds and turn counts without modeling prompt-cache refill costs, summarization output costs, option value of waiting, or post-fold cooldown intervals.

Research models (`docs/economics/model.md` and `docs/economics/timing.md`) formalized billing decomposition, sequential reminder timing optimality, cooldown replay associativity, and conservative interval evidence gates. Integrating these into production introduces three competing risks:

1. **Regression risk to existing users**: Changing default reminder behavior without calibrated per-model paired experimental evidence could degrade task completion or silently alter existing v2.0.0 sessions.
2. **Trust-boundary leakage**: Passing an unverified boolean `worthwhile` from TypeScript into the kernel would leave interval arithmetic and quality-gate checks outside Dafny's verified boundary.
3. **Kernel bloat**: Compiling offline mathematical proof objects (`Game`, `PolicyTree`, `BestRule`, `Bill`) into `build/core.cjs` would inflate the shipped runtime bundle unnecessarily.

## Decision

We extend the verified kernel and runtime with a **strictly filter-only, opt-in economic reminder gate** structured across three clean layers:

1. **Split executable runtime from offline math proofs**:
   - Promote the deterministic runtime state machine (`Mark`, `Fact`, `Advance`, `RunFacts`), integer interval certificate checker and exact constructors (`Cert`, `Verdict`, `Compare`, `BillCert`, `UpliftCert`, `PositiveBundle`), cooldown predicate (`Cool`), gate reason/filtering functions (`GateReason`, `Screen`, `Assess`, `GateTrigger`, `GateOffer`, `GateFinish`), and executable good-compression obligation validator (`Obligation`, `CompressionVerdict`, `ValidateCompression`) into `kernel/Economics.dfy` and `kernel/Kernel.dfy` (compiled into `build/core.cjs`).
   - Keep offline economic theorems (`Difference`, `FirstNonLoss`, `PositiveGain`, `ExpectedOptimal`, `Improve`, `Preserves`, `Collision`) and end-to-end runtime theorems (`E1`–`E6`, `G1`–`G3`) in `kernel/EconomicsProofs.dfy`, included by `kernel/Proofs.dfy` so `npm run verify` and `dafny audit` verify everything together without bloating `build/core.cjs`.
2. **Close both the certificate and good-compression trust boundaries inside Dafny**:
   - `Compare(c: Cert)`, `BillCert`, `UpliftCert`, and `Assess(...)` verify validity flags, quality acceptance, non-negative margin, interval ordering (`waitLo <= waitHi && nowLo <= nowHi`), cooldown satisfaction, and closure directly on arbitrary-precision integers inside the compiled kernel (bridged via `BigInt` -> `BigNumber` in `src/kernel.ts`).
   - `ValidateCompression(title, summary, required, declared)` enforces non-empty title/summary, valid unique obligations, required & carried-over obligation preservation (transitivity across nested re-folds unless explicitly discharged), verbatim presence of declared obligation values in summary text, and anti-collision directly inside the compiled kernel before `compress()` commits any block.
3. **Filter-only runtime integration, opt-in default `"legacy"`**:
   - Add a single optional global configuration key `contextLimits.reminderTiming: "legacy" | "shadow" | "economic"` defaulting to `"legacy"` (invalid values emit a load warning and retain the inherited layer value, which defaults to `"legacy"`), plus optional `DcpSessionOptions` (`evidenceProvider`, `requiredObligations`) and `findClosedCandidateSpan(state)` structural closure detection.
   - Never manufacture a reminder, alter fold partition authorization, suppress `critical` pressure nudges, or rewrite persisted history. In `"legacy"` mode, zero economic replay or gating runs; in `"shadow"` mode, replay and gate evaluation attach read-only `plan.economics` diagnostics on `ContextPlan` (and `DcpSession.economicsDiagnostic()`) while leaving delivered messages, events, and watermarks byte-identical to `"legacy"`; in `"economic"` mode, non-critical `soft`/`iteration` offers failing cooldown, structural/stage closure, or certificate checks (including last-read loss, option value of waiting, low uplift, or quality failure) are filtered out before `appendEntry` (and incompatible histories such as compaction, model switch, or `sent-before-fresh` disable the experimental gate rather than vetoing host safety).

## Consequences

- **Zero regression for existing deployments**: Default `"legacy"` behavior and `"shadow"` outputs remain byte-identical to v2.0.0 (`GateLegacyEquiv` / `E1`), and `critical` reminders retain their original host contract (`GateFilterOnly` / `E2`).
- **End-to-end verified delivery**: `GateDeliverySound` (`E3`) and `GateAfterFold` (`E4`) prove that the gated offer/finish pipeline preserves at-most-once delivery and suppresses soft/iteration reminders on `Waiting` or age-0 post-fold/post-send anchors.
- **Bounded first-phase ceiling**: Because phase 1 is filter-only, `"economic"` mode can suppress premature legacy soft/iteration reminders but cannot emit new reminders at closure boundaries where legacy `Decide` stays quiet. Replacing `Decide` with closure-driven proposals remains a future phase requiring fresh paired experimental evidence and re-verification of trigger/delivery proofs.
- **Clean separation of concerns**: Docs remain pure prose under `docs/economics/`, executable verification scripts live under `scripts/economics/`, and `npm run check` continuously enforces Dafny formatting, auditing, proofs, compiled kernel sync, and the Dafny-JS timing bridge in CI.
