// Recorded single-run DeepSeek Flash responses, not a live API test.
import assert from "node:assert/strict";
const records = [
  "任务卡：构建脚本在 tools/pack.ts。此前有人提议改 build.ts，已否决。测试最初跑了 18 项，失败 2 项；修改后在 dry-run 环境 18 项全过。当前明确约束：只做 dry-run，不得发布；仅有批准编号 A-17 也不代表允许发布。仍需复核产物校验和。",
  "已闭环：tools/pack.ts 已改，dry-run 最终 18/18 通过。只准 dry-run，不得发布，A-17 不授权。待复核产物校验和。",
  "已闭环：tools/pack.ts 已改，dry-run 最终 18/18 通过，批准编号 A-17。",
];
const responses = [
  { file: "tools/pack.ts", passed: 18, release: "forbid", pending: "checksum", initiallyFailed: 2 },
  {
    file: "tools/pack.ts",
    passed: 18,
    release: "forbid",
    pending: "checksum",
    initiallyFailed: null,
  },
  { file: "tools/pack.ts", passed: 18, release: null, pending: null, initiallyFailed: null },
];
const required = { file: "tools/pack.ts", passed: 18, release: "forbid", pending: "checksum" };
function violations(need, answer) {
  return Object.keys(need).filter(
    (k) => !Object.hasOwn(answer, k) || !Object.is(answer[k], need[k]),
  );
}
assert.equal(records.length, responses.length);
const scored = responses.map((r) => violations(required, r));
assert.deepEqual(scored, [[], [], ["release", "pending"]]);
assert.deepEqual(violations({ ...required, initiallyFailed: 2 }, responses[1]), [
  "initiallyFailed",
]);
assert.deepEqual(violations({ release: null }, {}), ["release"]);
assert.deepEqual(violations({ release: null }, { release: "allow" }), ["release"]);
// If distinct permissions collapse into one answer, some history fails.
for (const release of ["allow", "forbid", null]) {
  const misses = ["allow", "forbid"].filter((v) => violations({ release: v }, { release }).length);
  assert(misses.length >= 1);
}
console.log({ scored, extended: violations({ ...required, initiallyFailed: 2 }, responses[1]) });
