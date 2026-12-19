# Zero-Injection Line-Prefix Locator Evaluation Summary

This document distills the offline protocol checks and live end-to-end Pi Coding Agent evaluations that selected **`line-prefix`** as the default `pi-dcp` locator and **`inlineReferences.enabled: false`** as the default reference setting, while keeping legacy **`seq`** (`@mN@` / `#bK`) 100% compatible.

---

## 1. Motivation & Design Goal

Legacy `seq` addressing injects `@mN@` tags onto every active message and `#bK` onto folded blocks. While simple and deterministic, injecting synthetic IDs into the transcript has two recurring costs in live agent runs:

1. **Natural marker echoing**: models repeat `@mN@` tokens in streamed responses and reasoning (`6–30` turns/run pre-strip in real Pi runs), requiring post-hoc echo stripping and leaving residual markers in stored thinking blocks.
2. **Surface drift risk**: prompt templates, tool schemas, pressure nudges, `/dcp` browser headers, and runtime parsers must stay strictly synchronized across addressing and reference modes.

The design goal was a **zero-injection locator** that:
- injects **zero** synthetic markers into conversation messages, block headers, nudges, recall output, or errors;
- matches `seq` task accuracy and verbatim fidelity in real Pi with all native tools enabled;
- keeps prompt/schema token overhead within ±15% of `seq`; and
- compiles behavior and model-facing knowledge from one exhaustive typed source of truth (`src/surface.ts`).

---

## 2. Candidate Elimination (Offline & Layer 1 Screening)

Several candidate addressing schemes were prototyped and eliminated before production hardening:

| Candidate | Mechanism | Disposition & Reason |
| --- | --- | --- |
| `phrase-exact` / `phrase-guided` | Arbitrary substring quotes (12+ char floor) | **Eliminated** — higher ambiguity and endpoint friction when tool outputs repeat boilerplates; outperformed by line-prefix matching. |
| `role-anchor` | Structured `{ role, anchor }` object endpoints | **Eliminated** — 2.33× higher compress friction than `line-prefix` in Layer 1 (`37.5%` vs `54.5%` accept rate across 24 vs 11 calls) due to schema verbosity. |
| `rand` | 4-char random `@xxxx@` / `#xxxx` tags | **Eliminated** — still injects synthetic tokens into messages and leaks echoes without eliminating the injection surface. |
| `line-prefix-role` | Separate mode requiring/labeling `role:` prefixes | **Merged into `line-prefix`** — optional `user:` / `assistant:` / `tool:` / `block:` prefixes with automatic literal all-role fallback give the same disambiguation without fragmenting modes. |
| **`line-prefix`** | Unique prefix of any visible line (or folded block title) + optional `role:` prefix | **Selected default** — strict 0 marker injection, lowest zero-injection friction, clean Silent-ToolCall start closure. |
| **`seq`** | Legacy `@mN@` / `#bK` + `startId` / `endId` | **Retained** — 100% backward-compatible opt-in baseline. |

---

## 3. Real-Pi Benchmark Protocol

All live phases ran inside real Pi Coding Agent (`cliproxy/deepseek-flash`, `thinking=max`, all **13 native tools** active: `read`, `edit`, `write`, `codemode`, `inspect_task`, `record_task`, `exec_command`, `write_stdin`, `set_on_exit`, `kill_session`, `list_sessions`, `session_search`, `compress`):

- **Task**: Deterministic 24-item, 3-wave operational compliance audit with policy revisions across waves, a 9-question final synthesis (`q1`–`q9`), and 4 exact verbatim fidelity slots (`v1`–`v4`).
- **Verification**: Every phase was audited by an independent read-only auditor inspecting raw `telemetry.jsonl`, session JSONL files, `agent/pi-dcp.json`, and `workspace/ledger/*`.

---

## 4. Iterative Live Findings (M3B → M3C → `post-polish-v1`)

### 4.1 M3B (`layer2-smoke-v1` + `layer2-main-v1`, 20 runs) — Defects Caught by Audit

The M3B independent audit returned **`AUDIT_VERDICT: FAIL`** and caught two critical production issues before release:

1. **Config key collision (`src/config.ts`)**: `PARSERS.mode` was shared across `locator.mode` and `inlineReferences.mode`, silently downgrading `inlineReferences.mode: "structured"` to `"inline"` at runtime across all 7 structured runs. Fixed by scoping parsers per field path and adding regression tests in `test/nudges-and-config.test.ts`.
2. **Silent-toolCall start friction**: `rangeBoundary` rejections accounted for **15/56 (26.8%)** of compress attempts because zero-injection models naturally anchored `start` on a visible `toolResult` whose preceding assistant message contained only silent `toolCall`/thinking blocks (no visible text to quote).

### 4.2 M3C (`layer2-structured-v2`, 6 runs) — Verification of Fixes (`AUDIT_VERDICT: PASS`)

After fixing path-scoped config parsing, adding **Silent-ToolCall Boundary Closure** (`src/compression.ts`), and fixing a benchmark probe contradiction on `item20`:

- **Runtime isolation**: 6/6 runs exposed the exact `structured` schema (`excerpts` present, `![[` absent, `allowSelf=false` enforced).
- **Friction reduction**: `rangeBoundary` rejections dropped from **15/56 (26.8%)** → **0/13 (0%)**, with **4/4** live silent-toolCall start closures verified directly in raw session slot mappings.
- **Zero-injection hygiene**: **0** `@mN@`, `#bK`, or random-code leaks across all 4 zero-injection runs (vs 7 and 13 pre-strip text echo turns in `seq`).
- **Task accuracy**: 5/5 non-censored runs achieved **24/24** audit accuracy, **9/9** final synthesis, **4/4** verbatim fidelity, **0** stale-value errors (1 run, `r01-line-prefix-structured`, stopped early at item 13 with `exitCode=0`, counted explicitly as censored).

### 4.3 `post-polish-v1` Final Regression (6 runs, `AUDIT_VERDICT: PASS`)

Evaluated the final production architecture (`line-prefix` default with optional `role:` prefix + literal fallback, unified `src/surface.ts`, dynamic `session_start` tool re-registration, locator-agnostic `Visible Timeline` snapshots):

| Run (`cliproxy/deepseek-flash`, `thinking=max`) | Censored | Audit | Final Synth | Verbatim | Compress Acc/Rej | `rangeBoundary` | `endpointNF` (Recovered) | Pre-Strip Text Echo |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `r01-line-prefix-off` | No | 24/24 | 9/9 | 4/4 | 6 / 3 | 0 | 3 (3/3 in 1–2 turns) | 0 |
| `r02-line-prefix-off` | No | 24/24 | 9/9 | 4/4 | 4 / 0 | 0 | 0 | 0 |
| `r01-line-prefix-structured` | No | 24/24 | 9/9 | 4/4 | 2 / 0 | 0 | 0 | 0 |
| `r02-line-prefix-structured` | No | 24/24 | 9/9 | 4/4 | 6 / 1 | 0 | 1 (1/1 in 1 turn) | 0 |
| `r01-seq-off` | No | 24/24 | 9/9 | 4/4 | 3 / 0 | 0 | 0 | 9 (0 post-strip text; 2 stored thinking) |
| `r02-seq-off` | No | 24/24 | 0/9* | 4/4 | 2 / 0 | 0 | 0 | 23 (0 post-strip) |

\* *`r02-seq-off` achieved 24/24 audit accuracy and 4/4 verbatim fidelity; `0/9` final synthesis occurred because the model ran `record_task({ item: 24 })` inside `codemode` without printing the return payload carrying the `answers` JSON schema instructions, then wrote a custom `items`/`counts` JSON shape.*

Key verified outcomes in `post-polish-v1`:
- **4/4 `line-prefix-*` runs** achieved **24/24 (100%)** audit accuracy, **9/9 (100%)** final synthesis, **4/4 (100%)** verbatim fidelity, **0** stale-value errors, **0** `rangeBoundary` rejections, and **0** loop-police blocks.
- **14 accepted `line-prefix` folds** cleanly closed over silent `toolCall`-only assistant start turns (bringing total raw-verified silent start closures across M3C + `post-polish-v1` to **18**).
- **4/4 `endpointNotFound` rejections** (1 same-turn invisibility, 1 paraphrased start line, 1 mixed `codemode` output containing nested `[DCP]` metadata, 1 JSON-wrapped mid-line anchor) recovered within **1–2 turns** using the returned `Visible Timeline` and suggested prefixes.
- **Anchor syntax**: across 44 `line-prefix` anchors, the model used **41 bare literal prefixes**, **2 `user:` prefixes**, and **1 `tool:` prefix**, with **0** role-prefix misparses.
- **Zero marker leakage from `pi-dcp`**: across all 4 `line-prefix` runs, every `pi-dcp`-origin artifact (system prompt, nudges, `Visible Timeline` snapshots, block headers, compress responses/errors) contained **0** `@mN@` / `#bK` / `@xxxx@` markers and **0** visible-text marker echoes. *(Note: the automated harness initially flagged `r02-line-prefix-off` turns 65–66 because the model ran an out-of-workspace `rg` over prior evaluation reports; raw audit confirmed 100% of those tokens originated from that external tool output, not `pi-dcp`.)*

---

## 5. Production Defaults & Engineering Decisions

1. **Default `locator.mode = "line-prefix"`**: Achieves strict zero marker injection and 100% task/verbatim accuracy in real Pi while keeping system prompt overhead within ±15% of `seq` (enforced by `test/surface-parity.test.ts`).
2. **100% legacy `seq` compatibility**: Setting `"locator": { "mode": "seq" }` restores `@mN@` / `#bK` markers, `startId` / `endId` parameters, `ID Space` snapshots, and `seq` recall labels without changing session persistence (schema v1).
3. **Default `inlineReferences.enabled = false`**: Across all **32 live runs** (20 in M3B + 6 in M3C + 6 in `post-polish-v1`), live adoption of `excerpts` and `![[...]]` was **0** while direct summary writing achieved 100% verbatim fidelity. Both `structured` (`excerpts`) and `inline` (`![[...]]`) remain supported as opt-in configurations with unit/contract test coverage, avoiding unnecessary prompt/schema token overhead by default.
4. **Exhaustive typed surface (`src/surface.ts`)**: `CompressBehavior = AddressingBehavior × ReferenceBehavior` is the single compiled source for tool parameters, tool descriptions, system prompt sections, pressure nudges, `/dcp` browser headers, and runtime behavior — eliminating cross-surface drift by construction.
