# Product contract matrix

This document defines the acceptance boundary for `pi-dcp` v2.0.0. It separates the formally
verified Dafny fold & economic-gate kernel (`kernel/Core.dfy`, `kernel/Economics.dfy`, `kernel/Kernel.dfy`,
`kernel/Proofs.dfy`, `kernel/EconomicsProofs.dfy`) from the TypeScript/Pi adapter
layer (`src/`). A feature is accepted only when both its kernel invariants (where applicable) and
its observable adapter/host behavior have explicit evidence.

## Architecture & Verification Baseline

- **Handwritten runtime**: 15 flat TypeScript/JS modules under `src/` (3,743 physical lines) + 425
  lines of Dafny kernel (`kernel/Core.dfy`, `kernel/Economics.dfy`, `kernel/Kernel.dfy`) = 4,168
  handwritten runtime lines, compiled to a deterministic checked-in `build/core.cjs` artifact
  (LF-normalized; zero build step for end users).
- **Formal verification**: Dafny 4.11.0 (`dafny audit` 0 findings across all 5 spec/proof files;
  160 proof obligations verified in `kernel/Proofs.dfy` including `kernel/EconomicsProofs.dfy`;
  38 executable counterexample/witness checks in `kernel/Demo.dfy`; 37 build checks in
  `kernel/Kernel.dfy`; 2,044 Dafny-JS timing bridge instances via `npm run verify:economics:bridge`).
  See [SPEC.md](./SPEC.md) for theorem mappings (`P1`–`P7`, `E1`–`E6`, `G1`–`G3`) and host assumptions, and
  [ADR-0001](./adr/0001-filter-only-economic-gate.md) for the filter-only economic gate design.
- **Automated test suites**:
  - `test/refinement.test.ts` — finite-model refinement checks bridging the TypeScript adapter and
    Dafny kernel preconditions.
  - `test/contracts.test.ts` — end-to-end black-box product contracts across all areas below.
  - `test/economics.test.ts` — BigInt certificate checks, cooldown replay invariants (`compaction`,
    `model-switch`, `sent-before-fresh`), config validation, and real `SessionManager` shadow/economic integration.
  - `test/counterexamples.test.ts` — explicit production counterexample suite proving `compress()`
    rejects good-compression violations (empty/whitespace, dropped/mutated/omitted hard obligations,
    nested re-fold carry-over drops, conflicting-history collisions) and `DcpSession` gates
    uneconomic reminders (cooldown, no-closure, last-read loss, option value of waiting, low uplift,
    failed quality) while delivering `CertPositive` and `Critical`.
  - Behavioral regression suites (`test/{browser,c4-nudges,inline,interop,nudges-and-config,policy,projector,recall-enricher,strip,tokens,tree-store}.test.ts`) — 114 tests; **147 passing tests total across all 15 suites** (146 standalone when sibling `pi-session-search` is absent).
  - `scripts/host.mjs` — Pi 1.7 extension loader smoke test.
  - `scripts/economics/*.mjs` — billing/DP witnesses, timing DP vs exhaustive oracle + Dafny JS bridge, paired Hoeffding evidence, quality probe, and adapter differential suite (`npm run verify:economics`).

## Acceptance levels

- **Kernel**: a property proved by Dafny for the abstract state machine.
- **Refinement**: a TypeScript test demonstrates that the adapter supplies the kernel preconditions
  and preserves the observable result for representative adversarial inputs.
- **Host**: a real Pi/`SessionManager` integration test demonstrates lifecycle and persistence
  behavior.
- **Product**: a black-box test checks behavior visible to a user/model, including diagnostics,
  stale requests, and output text.

## Contract inventory

| Area | Minimum observable contract | Required evidence | Status |
| --- | --- | --- | --- |
| Fold selection | IDs resolve from the current branch; ranges are chronological, non-empty, and do not split tool-call/result ownership. | Kernel + adversarial refinement cases | Covered (`kernel/Proofs.dfy`, `test/refinement.test.ts`, `test/contracts.test.ts`) |
| Fold transaction | A valid request appends exactly one durable block; invalid, stale, missing-edge, or aborted requests do not mutate the branch. | Product and host tests | Covered (`test/contracts.test.ts`, `test/interop.test.ts`, `scripts/host.mjs`) |
| Projection | Folded messages disappear from active context; summaries and retained messages survive edits, branch changes, compaction, sparse records, and nested blocks without leakage. | Refinement and product tests | Covered (`test/refinement.test.ts`, `test/contracts.test.ts`, `test/projector.test.ts`) |
| Persistence/reload | Rebuilding from the Pi branch gives the same ID space, ownership, projection, and block visibility as the live session. | Host test with fresh session/reload | Covered (`test/contracts.test.ts`, `test/tree-store.test.ts`) |
| Inline references | Message, block, `self`, and regex references expand against the request snapshot; malformed, invisible, stale, timed-out, or cancelled references fail closed without committing a block. | Product and host tests | Covered (`test/contracts.test.ts`, `test/inline.test.ts`, `scripts/host.mjs`) |
| Tool edges | Interleaved, repeated, omitted, and out-of-order tool results are paired according to policy or rejected without unsafe selection. | Refinement and product tests | Covered (`test/refinement.test.ts`, `test/contracts.test.ts`) |
| Branch/compaction | Tree navigation and host compaction invalidate caches and rebuild from the active leaf; old async evaluations cannot commit to a new branch/session/model. | Host and race tests | Covered (`test/contracts.test.ts`, `scripts/host.mjs`) |
| Pressure nudges | Thresholds, safe boundaries, delivery watermarks, write-failure retry, and post-fold usage sampling produce at-most-once durable events per request key. | Pure pressure and host persistence tests | Covered (`test/contracts.test.ts`, `test/c4-nudges.test.ts`, `test/nudges-and-config.test.ts`) |
| Economic reminder gate | Opt-in `contextLimits.reminderTiming` (`legacy` default, `shadow`, `economic`) never manufactures offers or blocks `critical`; `legacy`/`shadow` are byte-identical to v2.0.0; incompatible histories (`compaction`, `model-switch`, `sent-before-fresh`) fail open to legacy host safety; `Compare`/`BillCert`/`UpliftCert`/`Assess` validate BigInt intervals and structural closure inside compiled Dafny. | Kernel proofs (`E1`–`E6`), counterexample & host tests, differential scripts | Covered (`kernel/Economics.dfy`, `kernel/EconomicsProofs.dfy`, `test/economics.test.ts`, `test/counterexamples.test.ts`, `scripts/economics/`) |
| Good compression gate | `compress` rejects empty/whitespace titles or summaries (including collapsed inline embeds), dropped/mutated/invalid/duplicate hard obligations, summaries omitting declared obligation values, nested re-folds dropping carried child obligations without explicit discharge, and colliding histories without writing a block. | Kernel proofs (`G1`–`G3`), executable demo witnesses & production counterexample tests | Covered (`kernel/Economics.dfy`, `kernel/EconomicsProofs.dfy`, `kernel/Demo.dfy`, `src/compression.ts`, `test/counterexamples.test.ts`) |
| Recall | `session_search` enrichment exposes only valid referenced blocks/messages, handles overflow files and cleanup, and never leaks sparse/cyclic content. | Product black-box tests | Covered (`test/contracts.test.ts`, `test/recall-enricher.test.ts`, `test/interop.test.ts`) |
| Configuration | Defaults, home/project precedence, trust gating, model/role gating, invalid values, warnings, and disabled mode are deterministic. | Pure config tests and host smoke | Covered (`test/contracts.test.ts`, `test/policy.test.ts`, `test/nudges-and-config.test.ts`) |
| Browser | `/dcp` is read-only, reflects the current branch, and does not alter durable history or stale snapshots. | UI/product tests | Covered (`test/contracts.test.ts`, `test/browser.test.ts`) |
| Prompt/lifecycle | Prompt injection follows active-tool/model/config state; shutdown/tree changes clear runtime state; assistant echo stripping does not alter unrelated content. | Host/product tests | Covered (`test/contracts.test.ts`, `test/strip.test.ts`, `scripts/host.mjs`) |
