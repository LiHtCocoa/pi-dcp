# Code and review conventions

- Use the pinned Prettier in package.json: 100 columns, two spaces, LF, double quotes,
  semicolons and trailing commas. Run `npm run format`, then `npm run check` (format, strict
  TypeScript and Vitest). Apply the same style to production and tests.
- Keep production code in `src/`, tests and fixtures in `test/`, development automation in
  `scripts/`. Use flat kebab-case modules named for their responsibility. Keep Pi hooks and
  side effects at the boundary; separate persisted IDs from branch-local projections. Prefer
  domain names and small typed functions over generic helpers or parallel state caches.
- One statement per line. Separate logical steps with blank lines. Use short guard clauses;
  avoid nested ternaries, side effects in expressions, cryptic abbreviations and dense pipelines.
  Explain invariants, recovery paths and ordering, not what a line already says. Never trade
  type safety, failure handling, branch compatibility or tests for brevity.
- Compare `npm run size` after formatting both revisions with the same settings. Count every
  physical line in every file under `src/`, including comments, blanks, prompts and workers.
  A final newline does not create an extra line. No formatter escapes, packing statements,
  moving logic outside the count or dropping useful comments to hit a number. Size is a review
  signal, not a gate. Report the actual count even when above target.
- Preserve the public extension contract, wire records and user-visible output. For changes to
  replay, range validation or async work, add regression coverage for failure and stale state,
  not just the happy path. Keep the README layout in both languages current.
