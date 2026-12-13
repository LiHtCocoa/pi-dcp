# Product contract matrix

This document defines the acceptance boundary for `pi-dcp` v2.0.0. It separates the formally
verified Dafny fold kernel (`kernel/Core.dfy`, `kernel/Kernel.dfy`, `kernel/Proofs.dfy`) from the TypeScript/Pi adapter
layer (`src/`). A feature is accepted only when both its kernel invariants (where applicable) and
its observable adapter/host behavior have explicit evidence.

## Architecture & Verification Baseline

- **Handwritten runtime**: 14 flat TypeScript modules under `src/` (2,791 physical lines) + 227
  lines of Dafny kernel (`kernel/Core.dfy`, `kernel/Kernel.dfy`) = 3,018 handwritten runtime lines, compiled to a
  deterministic checked-in `build/core.cjs` artifact (LF-normalized; zero build step for end users).
- **Formal verification**: Dafny 4.11.0 (`dafny audit` 0 findings; 99 proof obligations verified in
  `kernel/Proofs.dfy`; 9 executable counterexample/witness checks in `kernel/Demo.dfy`; 22 build checks in
  `kernel/Kernel.dfy`). See [SPEC.md](./SPEC.md) for theorem mappings (`P1`–`P7`) and host assumptions.
- **Automated test suites**:
  - `test/refinement.test.ts` — finite-model refinement checks bridging the TypeScript adapter and
    Dafny kernel preconditions.
  - `test/contracts.test.ts` — end-to-end black-box product contracts across all areas below.
  - Behavioral regression suites (`test/{browser,c4-nudges,inline,interop,nudges-and-config,policy,projector,recall-enricher,strip,tokens,tree-store}.test.ts`) — 123 passing tests total.
  - `scripts/host.mjs` — Pi 1.7 extension loader smoke test.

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
| Recall | `session_search` enrichment exposes only valid referenced blocks/messages, handles overflow files and cleanup, and never leaks sparse/cyclic content. | Product black-box tests | Covered (`test/contracts.test.ts`, `test/recall-enricher.test.ts`, `test/interop.test.ts`) |
| Configuration | Defaults, home/project precedence, trust gating, model/role gating, invalid values, warnings, and disabled mode are deterministic. | Pure config tests and host smoke | Covered (`test/contracts.test.ts`, `test/policy.test.ts`, `test/nudges-and-config.test.ts`) |
| Browser | `/dcp` is read-only, reflects the current branch, and does not alter durable history or stale snapshots. | UI/product tests | Covered (`test/contracts.test.ts`, `test/browser.test.ts`) |
| Prompt/lifecycle | Prompt injection follows active-tool/model/config state; shutdown/tree changes clear runtime state; assistant echo stripping does not alter unrelated content. | Host/product tests | Covered (`test/contracts.test.ts`, `test/strip.test.ts`, `scripts/host.mjs`) |
