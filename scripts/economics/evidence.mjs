// Fixed-size paired experiment, one pre-registered opportunity per independent
// task. No session parsing, policy learning, optional stopping or imputation.
import assert from "node:assert/strict";
import { compare } from "./shadow.mjs";
import { pathToFileURL } from "node:url";
const nat = (x) => typeof x === "bigint" && x >= 0n;
// Least nonnegative integer r such that n*r^2 >= target.
function radius(n, target) {
  let lo = 0n,
    hi = 1n;
  while (n * hi * hi < target) hi *= 2n;
  while (lo < hi) {
    const m = (hi + lo) / 2n;
    if (n * m * m >= target) hi = m;
    else lo = m + 1n;
  }
  return lo;
}
function floor(a, b) {
  return a / b - (a % b < 0n ? 1n : 0n);
}
export function paired(design, rows) {
  const { id, count, cap, margin, bits, quality } = design;
  if (
    !id ||
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    rows.length !== count ||
    !nat(cap) ||
    !nat(margin) ||
    !nat(bits) ||
    bits < 1n
  )
    return null;
  let sum = 0n;
  const seen = new Set();
  for (const { profile, task, wait, now } of rows) {
    if (
      profile !== id ||
      typeof task !== "string" ||
      !task ||
      seen.has(task) ||
      !nat(wait) ||
      !nat(now) ||
      wait > cap ||
      now > cap
    )
      return null;
    seen.add(task);
    sum += wait - now;
  }
  // X = wait - now lies in [-cap,cap]. Two-sided Hoeffding failure <=
  // 2 exp(-(bits+1)) <= 2^-bits. Return prices relative to E[now].
  const n = BigInt(count),
    r = radius(n, 2n * cap * cap * (bits + 1n));
  return {
    valid: true,
    quality,
    waitLo: floor(sum, n) - r,
    waitHi: -floor(-sum, n) + r,
    nowLo: 0n,
    nowHi: 0n,
    margin,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const design = { id: "fixture", count: 1600, cap: 100n, margin: 1n, bits: 7n, quality: true };
  const rows = Array.from({ length: design.count }, (_, i) => ({
    profile: design.id,
    task: String(i),
    wait: 80n,
    now: 68n,
  }));
  const evalRows = (data, d = design) => compare(paired(d, data));
  const cert = paired(design, rows);
  assert.equal(cert.waitLo, 2n);
  assert.equal(cert.waitHi, 22n);
  assert.equal(evalRows(rows), "positive");
  assert.equal(evalRows(rows, { ...design, quality: false }), "unknown");
  assert.equal(evalRows(rows, { ...design, margin: 2n }), "unknown");
  assert.equal(evalRows(rows.slice(1)), "unknown");
  for (const patch of [
    { profile: "other" },
    { task: "1" },
    { wait: null },
    { now: 101n },
    { now: -1n },
  ])
    assert.equal(evalRows([{ ...rows[0], ...patch }, ...rows.slice(1)]), "unknown");
  const rev = rows.map((r) => ({ ...r, wait: r.now, now: r.wait }));
  assert.equal(evalRows(rev), "nonpositive");
  rev[0].wait -= 1n;
  assert.equal(paired(design, rev).waitLo, -23n);
  for (let n = 1n; n <= 64n; n++)
    for (let t = 0n; t <= 256n; t++) {
      const r = radius(n, t);
      assert(n * r * r >= t && (r === 0n || n * (r - 1n) * (r - 1n) < t));
    }
  console.log({ syntheticPairs: rows.length, cert, decision: compare(cert) });
}
