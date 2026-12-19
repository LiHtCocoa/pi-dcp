// One opportunity to fold a growing batch. No future observations except
// survival and the response to our own reminders. Amounts relative to no fold.
import assert from "node:assert/strict";
const bridge = process.argv.includes("--bridge") ? (await import("./bridge.mjs")).test : null;
let bridged = 0;
const base = 100n;
const pow = (n) => base ** BigInt(n);
const show = (x, d) => Number(x) / Number(d); // display only
function world(overrides = {}) {
  const w = {
    lengths: [0, 20, 80],
    x: [20, 40, 60],
    debt: [50, 50, 50],
    K: 11,
    p0: 0,
    p1: 100,
    gap: 0,
    openMask: 0,
    ...overrides,
  };
  const n = w.lengths.length;
  assert(n > 0 && n <= 8 && w.lengths.at(-1) > 0 && w.x.length === n && w.debt.length === n);
  for (const v of [...w.lengths, ...w.x, ...w.debt, w.K, w.p0, w.p1, w.gap, w.openMask])
    assert(Number.isSafeInteger(v) && Math.abs(v) <= 1e8);
  assert(
    w.lengths.every((k) => k >= 0) &&
      w.K >= 0 &&
      w.gap >= 0 &&
      [w.p0, w.p1].every((p) => p >= 0 && p <= 100),
  );
  return w;
}
function solve(w) {
  const { lengths, x, debt, K, p0, p1, gap, openMask } = w,
    n = x.length;
  let next = Array(gap + 1).fill(0n),
    alive = 0n,
    reads = 0n;
  const nodes = [];
  for (let t = n - 1; t >= 0; t--) {
    alive += BigInt(lengths[t]);
    reads += alive;
    const unit = pow(n - t - 1),
      scale = alive * unit * base;
    const fold = (alive * BigInt(debt[t]) - reads * BigInt(x[t])) * unit;
    const row = [];
    for (let c = 0; c <= gap; c++) {
      const closed = !(openMask & (1 << t));
      function q(u) {
        const p = BigInt(!closed ? 0 : u ? p1 : p0);
        return (
          (u ? BigInt(K) * scale : 0n) + p * fold + (base - p) * next[u ? gap : Math.max(0, c - 1)]
        );
      }
      const quiet = q(false),
        now = q(true),
        send = closed && !c && now < quiet;
      row.push({ scale, quiet, now, send, cost: send ? now : quiet });
    }
    nodes.unshift(row);
    next = row.map((r) => r.cost);
  }
  return nodes;
}
// Independent forward oracle: commit to a schedule BEFORE drawing the horizon.
// Price a baseline work read at L and the post-fold reads at L-x, plus invoices.
function brute(w) {
  const { lengths, x, debt, K, p0, p1, gap, openMask } = w,
    n = x.length,
    L = 100000000n;
  let best,
    first,
    policies = 0;
  masks: for (let mask = 0; mask < 2 ** n; mask++) {
    let last = -gap - 1;
    for (let t = 0; t < n; t++)
      if (mask & (1 << t)) {
        if (openMask & (1 << t) || t - last <= gap) continue masks;
        last = t;
      }
    policies++;
    let total = 0n;
    for (let h = 1; h <= n; h++) {
      if (!lengths[h - 1]) continue;
      let bill = 0n,
        live = BigInt(lengths[h - 1]);
      for (let t = 0; t < h; t++) {
        const u = mask & (1 << t),
          p = BigInt(openMask & (1 << t) ? 0 : u ? p1 : p0);
        if (u) bill += BigInt(K);
        let paid = bill + BigInt(debt[t]);
        for (let j = t; j < h; j++) paid += L - BigInt(x[t]);
        total += live * p * pow(n - t - 1) * (paid - L * BigInt(h));
        live *= 100n - p;
        bill += L;
      }
      total += live * pow(n - h) * (bill - L * BigInt(h));
    }
    if (best === undefined || total < best || (total === best && !(mask & 1))) {
      best = total;
      first = !!(mask & 1);
    }
  }
  return { best, first, policies };
}
let comparisons = 0,
  plans = 0;
function checked(w) {
  const nodes = solve(w);
  if (bridge && (w.x.length <= 3 || comparisons % 503 === 0)) {
    bridge(w, nodes[0][0]);
    bridged++;
  }
  for (let t = 0; t < w.x.length; t++) {
    const suffix = {
      ...w,
      lengths: w.lengths.slice(t),
      x: w.x.slice(t),
      debt: w.debt.slice(t),
      openMask: w.openMask >> t,
    };
    const ref = brute(suffix),
      r = nodes[t][0];
    assert.equal(r.cost, ref.best);
    assert.equal(r.send, ref.first);
    comparisons++;
    plans += ref.policies;
  }
  return nodes.map(([r]) => ({
    wait: show(r.quiet, r.scale),
    now: show(r.now, r.scale),
    send: r.send,
  }));
}
const example = checked(world()),
  cheap = checked(world({ K: 4 })),
  stochastic = checked(world({ p0: 20, p1: 80, K: 8 }));
assert.deepEqual(example, [
  { wait: -11, now: 5, send: false },
  { wait: 0, now: -11, send: true },
  { wait: 0, now: 1, send: false },
]);
assert.deepEqual(cheap[0], { wait: -18, now: -2, send: false });
assert.deepEqual(
  stochastic.map((r) => r.send),
  [false, true, false],
);
for (const q of [104, 105, 106])
  assert.equal(checked(world({ lengths: [0, 200 - q, q] }))[1].send, q > 105);
for (const K of [21, 22, 23]) assert.equal(checked(world({ K }))[1].send, K < 22);
for (const K of [9, 10, 11]) assert.equal(checked(world({ K }))[2].send, K < 10);
assert(!checked(world({ openMask: 2 }))[1].send);
// A flip at identical opportunity, depending on the chance of reaching later reads.
const short = checked(world({ x: [20], debt: [50], K: 4, lengths: [1] }));
const long = checked(world({ x: [20, 20, 20], debt: [50, 50, 50], K: 4, lengths: [0, 0, 1] }));
assert(!short[0].send && long[0].send);
for (let n = 1; n <= 5; n++)
  for (let shape = 0; shape < 2 ** n; shape++) {
    const vec = (fn) => Array.from({ length: n }, (_, i) => fn(i, !!(shape & (1 << i))));
    for (const [p0, p1] of [
      [0, 100],
      [20, 80],
      [50, 50],
      [80, 20],
      [0, 0],
      [100, 100],
    ])
      for (const gap of [0, 1, 2])
        for (const K of [0, 4, 11, 90])
          for (const openMask of [0, shape])
            checked(
              world({
                x: vec((i, b) => (b ? 20 * (i + 1) : -3)),
                lengths: vec((_i, b) => (b ? 4 : 1)),
                debt: vec((_i, b) => (b ? 50 : -8)),
                p0,
                p1,
                gap,
                K,
                openMask,
              }),
            );
  }
// Restricted last chance: 10% causal lift, no future option, exact common scale.
const lb = (h, d, k, repair = 0n) => h * d - 4000n - repair - 10n * k;
assert.deepEqual(
  [
    lb(5n, 4000n, 1500n),
    lb(4n, 4000n, 1500n),
    lb(5n, 4000n, 1600n),
    lb(3n, 6334n, 1500n),
    lb(3n, 6333n, 1500n),
    lb(5n, 4000n, 1500n, 17000n),
  ],
  [1000n, -3000n, 0n, 2n, -1n, -16000n],
);
console.log(
  JSON.stringify(
    { comparisons, plans, bridged, example, cheap, stochastic, short: short[0], long: long[0] },
    null,
    2,
  ),
);
