// Standalone numerical witnesses. Prices are integer micro-units, not provider quotes.
import assert from "node:assert/strict";
const bill = ([i, r, w, o, f], [pi, pr, pw, po]) => i * pi + r * pr + w * pw + o * po + f;
const total = ([i, r, w]) => i + r + w;
function difference(a, b, [pi, pr, pw, po]) {
  return (
    -pr * (total(a) - total(b)) +
    (pi - pr) * (b[0] - a[0]) +
    (pw - pr) * (b[2] - a[2]) +
    po * (b[3] - a[3]) +
    b[4] -
    a[4]
  );
}
const points = Array.from({ length: 3 ** 5 }, (_, x) =>
  Array.from({ length: 5 }, (_, i) => Math.floor(x / 3 ** i) % 3),
);
let bills = 0;
for (const p of [
  [5, 1, 6, 20],
  [5, 0, 10, 20],
  [3, 3, 3, 3],
  [2, 4, 1, 0],
])
  for (const a of points)
    for (const b of points) {
      assert.equal(difference(a, b, p), bill(b, p) - bill(a, p));
      bills++;
    }
function first(debt, saving, strict) {
  if (strict ? debt < 0 : debt <= 0) return 0;
  if (saving <= 0) return Infinity;
  return strict ? Math.floor(debt / saving) + 1 : Math.ceil(debt / saving);
}
let boundaries = 0;
for (let b = -5; b <= 100; b++)
  for (let d = -2; d <= 30; d++)
    for (const strict of [false, true]) {
      const h = Array.from({ length: 102 }, (_, i) => i).find((i) =>
        strict ? b - i * d < 0 : b - i * d <= 0,
      );
      assert.equal(first(b, d, strict), h ?? Infinity);
      boundaries++;
    }
// Synthetic all-warm work stream. Baseline: 120k; fold 30k into 3k.
// The additional summarizing call is warm in both scenarios; the first
// subsequent work request either keeps its prefix or both caches expire.
const p = [5, 1, 6, 20];
function delta(h, cold = false) {
  let cost = bill([0, 120000, 0, 3000, 0], p);
  for (let i = 0; i < h; i++) {
    const a = i > 0 || !cold ? [0, 120000, 0, 0, 0] : [120000, 0, 0, 0, 0];
    const firstInput = cold ? [93000, 0, 0, 0, 0] : [3000, 90000, 0, 0, 0];
    const b = i > 0 ? [0, 93000, 0, 0, 0] : firstInput;
    cost += bill(b, p) - bill(a, p);
  }
  return cost;
}
for (let h = 0; h <= 100; h++)
  for (const cold of [false, true]) {
    const refill = cold ? -108000 : 12000;
    assert.equal(delta(h, cold), 180000 + (h === 0 ? 0 : refill) - 27000 * h);
  }
assert.deepEqual(
  [first(192000, 27000, false), first(192000, 27000, true), first(72000, 27000, false)],
  [8, 8, 3],
);
const gain = (sent, silent, overhead) => (-delta(8) * (sent - silent)) / 100 - overhead;
assert.equal(gain(85, 80, 1500), -300);
assert.equal(gain(85, 20, 1500), 14100);
// The original ratio gate passes even for a one-read loss.
assert(1 * 30000 >= 4 * 3000 && delta(1) > 0);
// Same four quantile positions and top three masses. Index 0 is a whole slot.
const masses = [
  [7, 6, 6, 6, 25, 25, 25],
  [4, 7, 7, 7, 25, 25, 25],
];
function sketch(xs) {
  const prefix = xs.reduce((acc, x) => [...acc, acc.at(-1) + x], [0]);
  const q = [25, 50, 75, 90].map((t) => prefix.findIndex((x) => x >= t));
  return {
    q,
    heavy: xs
      .map((x, i) => [i + 1, x])
      .filter(([, x]) => x >= 8)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3),
  };
}
assert.deepEqual(sketch(masses[0]), sketch(masses[1]));
assert.notEqual(masses[0][0], masses[1][0]);
// Discrete stationary EOQ vs exhaustive integer search.
const eoq = [30000, 120000, 240000].map((f) => {
  const k = Math.sqrt((2 * f) / 3000);
  const g = (n) => f / n + (3000 * (n - 1)) / 2;
  const best = Array.from({ length: 100 }, (_, i) => i + 1).sort((x, y) => g(x) - g(y))[0];
  assert([Math.floor(k), Math.ceil(k)].includes(best));
  return { f, continuousTokens: Math.round(3000 * k), best };
});
// Finite batch toy: x is disposable mass before the next work read.
// Clear all for F before reading or retain x at 1 per token; growth follows.
// A clairvoyant bound only for this restricted world. No semantic claims.
function solve(xs, f) {
  const memo = new Map();
  function dp(t, x) {
    if (t === xs.length) return 0;
    const key = t + ":" + x;
    if (!memo.has(key)) memo.set(key, Math.min(x + dp(t + 1, x + xs[t]), f + dp(t + 1, xs[t])));
    return memo.get(key);
  }
  return dp(0, 0);
}
function enumerate(xs, f) {
  let best = Infinity;
  for (let mask = 0; mask < 2 ** xs.length; mask++) {
    let x = 0,
      c = 0;
    for (const [t, a] of xs.entries()) {
      if (mask & (1 << t)) {
        c += f;
        x = 0;
      }
      c += x;
      x += a;
    }
    best = Math.min(best, c);
  }
  return best;
}
let worlds = 0;
for (let n = 1; n <= 8; n++)
  for (let i = 0; i < 2 ** n; i++)
    for (const f of [3, 10, 30]) {
      const xs = Array.from({ length: n }, (_, t) => (i & (1 << t) ? 5 : 1));
      assert.equal(solve(xs, f), enumerate(xs, f));
      worlds++;
    }
process.stdout.write(
  JSON.stringify(
    {
      bills,
      boundaries,
      worlds,
      delta: [0, 1, 3, 7, 8].map((h) => ({ h, warm: delta(h), cold: delta(h, true) })),
      gain: [gain(85, 80, 1500), gain(85, 20, 1500)],
      sketch: sketch(masses[0]),
      eoq,
    },
    null,
    2,
  ) + "\n",
);
