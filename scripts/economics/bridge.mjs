// Compile the proof source in a private temporary directory. No production build writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const dir = mkdtempSync(join(import.meta.dirname, ".bridge-"));
function compile() {
  try {
    const out = join(dir, "game.js");
    execFileSync(
      process.env.DAFNY || "dafny",
      [
        "build",
        join(import.meta.dirname, "../../kernel/EconomicsProofs.dfy"),
        "-t",
        "js",
        "-o",
        out,
        "--spill-translation",
      ],
      { stdio: "inherit" },
    );
    const src = readFileSync(out, "utf8");
    assert(src.includes("require('bignumber.js')"));
    const target = join(dir, "game.cjs");
    writeFileSync(
      target,
      src.replace("require('bignumber.js')", "require('bignumber.js').clone()") +
        "\nmodule.exports={..._module,D:_module.__default,BigNumber};\n",
    );
    return createRequire(import.meta.url)(target);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const { D, BigNumber, Game, Weights } = compile();
const b = (n) => new BigNumber(String(n));
const int = (v) => BigInt(v.toFixed());
const end = (n) => Game.create_End(b(n));
const weights = (y, n) => Weights.create_Weights(b(y), b(n));
const fork = (enabled, x, y = x) => Game.create_Fork(enabled, ...x, ...y);
const bad = fork(true, [weights(1, 0), end(10), end(0)], [weights(2, 0), end(5), end(0)]);
assert(!D.Balanced(bad));
// H is never a decision input. Reveal termination only after the current
// response. Forced nodes either price an already accepted fold, or mix
// immediate termination with the next observable decision opportunity.
export function test(w, ref) {
  const { lengths, x, debt, K, p0, p1, gap, openMask } = w,
    n = x.length;
  function tree(t, c, paid) {
    const room = !(openMask & (1 << t));
    const unit = 100n ** BigInt(n - t - 1);
    function arm(send) {
      const k = paid + (send ? K : 0),
        p = room ? (send ? p1 : p0) : 0;
      let folded = end(0);
      for (let j = n - 1; j >= t; j--) {
        const value = end(k + debt[t] - x[t] * (j + 1 - t));
        folded = fork(false, [
          weights(BigInt(lengths[j]) * unit, j === n - 1 ? 0 : 1),
          value,
          folded,
        ]);
      }
      const last = t === n - 1;
      const later = last ? end(0) : tree(t + 1, send ? gap : Math.max(0, c - 1), k);
      const no = fork(false, [weights(BigInt(lengths[t]) * unit, last ? 0 : 1), end(k), later]);
      return [weights(p, 100 - p), folded, no];
    }
    return fork(room && c === 0, arm(false), arm(true));
  }
  const g = tree(0, 0, 0),
    r = D.BestRule(g);
  assert(D.Balanced(g));
  assert.equal(int(D.Mass(g)), ref.scale);
  assert.equal(int(D.Play(D.Ones(g), r)), ref.scale);
  assert.equal(int(D.Best(g)), ref.cost);
  assert.equal(int(D.Play(g, r)), ref.cost);
  assert.equal(r.dtor_send, ref.send);
}
