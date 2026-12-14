# Code and review conventions

- Use the pinned Prettier in `package.json` (100 columns, two spaces, LF, double quotes,
  semicolons, trailing commas) and `dafny format` for `.dfy` files. Run `npm run format`, then
  `npm run check` (Dafny format/audit/verify/demo/build, Prettier, strict TypeScript, Vitest, Pi
  host smoke, and `size`). When editing only TypeScript/tests/docs without changing `.dfy` files
  and without Dafny installed, `npm run check:js` runs the full JS/TS/host check suite.
- Keep the formal kernel in `kernel/` (`kernel/Core.dfy`, `kernel/Kernel.dfy`, `kernel/Proofs.dfy`,
  `kernel/Demo.dfy`), formal specification and contract docs in `docs/`, TypeScript adapter code in
  `src/`, tests and fixtures in `test/`, and development automation in `scripts/`.
- Whenever `kernel/Core.dfy` or `kernel/Kernel.dfy` changes, run `npm run build` and commit the
  updated LF-normalized `build/core.cjs`. CI runs `git diff --exit-code build/core.cjs` to ensure
  the checked-in runtime matches the verified Dafny sources.
- Keep Pi hooks and side effects at the boundary; separate persisted IDs from branch-local
  projections. Prefer domain names and small typed functions over generic helpers or parallel
  state caches.
- One statement per line. Separate logical steps with blank lines. Use short guard clauses; avoid
  nested ternaries, side effects in expressions, cryptic abbreviations, and dense pipelines.
  Explain invariants, recovery paths, and ordering, not what a line already says. Never trade type
  safety, failure handling, branch compatibility, or tests for brevity.
- Compare `npm run size` after formatting both revisions with the same settings. It reports
  physical line counts across `src`, `kernel` (`kernel/Core.dfy` + `kernel/Kernel.dfy`),
  `handwrittenRuntime` (`src + kernel`), `proof` (`kernel/Proofs.dfy`), `demo`, `tests`, `scripts`,
  and `generatedRuntime`
  (`build/core.cjs`). No formatter escapes, packing statements, moving logic outside the count, or
  dropping useful comments to hit a number. Size is a review signal, not a gate; report actual
  counts honestly.
- Preserve the public extension contract, wire records, and user-visible output. For changes to
  replay, range validation, or async work, add regression coverage for failure and stale state, not
  just the happy path. Keep `README.md` and `README.zh-CN.md` in sync.
