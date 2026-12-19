// Formal proofs for the economic/timing kernel, offline DP reference model,
// billing identities, and abstract compression preservation bounds.
// Verified by `npm run verify` and `dafny audit`; not compiled into build/core.cjs.
include "Kernel.dfy"

// --- 1. Exact signed invoice decomposition and breakeven horizon ---

function Bill(i: nat, r: nat, w: nat, o: nat, f: nat,
              pi: nat, pr: nat, pw: nat, po: nat): nat {
  i * pi + r * pr + w * pw + o * po + f
}

lemma Difference(i: nat, r: nat, w: nat, o: nat, f: nat,
                 j: nat, s: nat, v: nat, u: nat, g: nat,
                 pi: nat, pr: nat, pw: nat, po: nat)
  ensures Bill(j, s, v, u, g, pi, pr, pw, po) - Bill(i, r, w, o, f, pi, pr, pw, po) ==
          (0 - pr) * ((i + r + w) - (j + s + v)) + (pi - pr) * (j - i) + (pw - pr) * (v - w) + po * (u - o) + g - f
{}

lemma FirstNonLoss(debt: nat, saving: nat, h: nat)
  requires saving > 0
  ensures debt <= h * saving <==> (debt + saving - 1) / saving <= h
{
  var x := debt + saving - 1;
  var k := x / saving;
  assert x == k * saving + x % saving;
  assert 0 <= x % saving < saving;
  if k <= h {
    assert k * saving <= h * saving;
  } else {
    assert (h + 1) * saving <= k * saving;
  }
}

// --- 2. Conservative evidence certificates and finite-scenario lower bounds ---

lemma LowerBound(w: seq<nat>, lo: seq<int>, actual: seq<int>)
  requires |w| == |lo| == |actual|
  requires forall i :: 0 <= i < |w| ==> lo[i] <= actual[i]
  ensures Dot(w, lo) <= Dot(w, actual)
{
  if |w| > 0 {
    assert lo[0] <= actual[0];
    assert w[0] * lo[0] <= w[0] * actual[0];
    forall j | 0 <= j < |w[1..]|
      ensures lo[1..][j] <= actual[1..][j]
    {
      assert lo[j + 1] <= actual[j + 1];
    }
    LowerBound(w[1..], lo[1..], actual[1..]);
  }
}

lemma PositiveGain(w: seq<nat>, lo: seq<int>, actual: seq<int>, margin: nat)
  requires |w| == |lo| == |actual|
  requires forall i :: 0 <= i < |w| ==> lo[i] <= actual[i]
  requires PositiveBundle(w, lo, margin)
  ensures Dot(w, actual) > margin
{
  LowerBound(w, lo, actual);
}

lemma CompareSound(c: Cert, waitCost: int, nowCost: int)
  requires c.valid ==> c.waitLo <= waitCost <= c.waitHi && c.nowLo <= nowCost <= c.nowHi
  ensures Compare(c).Positive? ==> c.valid && c.quality && waitCost - nowCost > c.margin
  ensures Compare(c).NonPositive? ==> c.valid && c.quality && waitCost - nowCost <= c.margin
{}

// --- 3. Cooldown anchor replay and Screen / Gate composition ---

lemma ReplayFacts(s: Mark, xs: seq<Fact>, ys: seq<Fact>)
  decreases |xs|
  ensures RunFacts(s, xs + ys) == RunFacts(RunFacts(s, xs), ys)
{
  if |xs| > 0 {
    assert (xs + ys)[0] == xs[0];
    assert (xs + ys)[1..] == xs[1..] + ys;
    ReplayFacts(Advance(s, xs[0]), xs[1..], ys);
  } else {
    assert xs + ys == ys;
  }
}

lemma Envelope(s: Mark, raw: nat, floor: nat, step: nat, ticks: nat,
               open: bool, critical: bool, worthwhile: bool, p: Trigger)
  ensures var t := Screen(s, raw, floor, step, ticks, open, critical, worthwhile, p);
          (t.Critical? <==> open && !s.Waiting? && critical) &&
          ((t.Soft? || t.Iteration?) ==> (open && !critical && worthwhile &&
                                          raw >= floor && Cool(s, raw, step, ticks) && t == p))
{}

lemma AfterFold(s: Mark, n: nat, raw: nat, floor: nat, step: nat, ticks: nat, p: Trigger)
  ensures Screen(Advance(Advance(s, Folded), Sample(n)), raw, floor, step, ticks, true, false, true, p) == Quiet
  ensures Screen(Advance(s, Sent(n)), raw, floor, step, ticks, true, false, true, p) == Quiet
{}

lemma FixedProposal(s: Mark, a: nat, b: nat, floor: nat, step: nat, ticks: nat, p: Trigger)
  requires a <= b
  requires !Screen(s, a, floor, step, ticks, true, false, true, p).Quiet?
  ensures Screen(s, b, floor, step, ticks, true, false, true, p) == p
{}

// Runtime filter-only gate invariants:
// E1: Legacy and shadow modes are bit-for-bit equivalent to baseline triggers/delivery.
lemma GateLegacyEquiv(seen: bool, safe: bool, t: Trigger, m: Mark, compatible: bool,
                      raw: nat, step: nat, ticks: nat, closed: bool, cert: Cert, written: bool)
  ensures var r := Assess(m, compatible, t, raw, step, ticks, closed, cert);
          GateTrigger(t, r, false) == t &&
          GateOffer(seen, safe, t, r, false) == Offer(seen, safe, t) &&
          GateFinish(seen, safe, t, r, false, written) == Finish(seen, safe, t, written)
{}

// E2: Filter-only — the economic gate never manufactures an offer from Quiet,
// never changes a non-Quiet trigger into a different non-Quiet kind,
// and never suppresses Critical (even under incompatible fallback).
lemma GateFilterOnly(t: Trigger, m: Mark, compatible: bool, raw: nat, step: nat, ticks: nat,
                     closed: bool, cert: Cert, economic: bool)
  ensures var r := Assess(m, compatible, t, raw, step, ticks, closed, cert);
          var g := GateTrigger(t, r, economic);
          (g == t || g.Quiet?) &&
          (t.Quiet? ==> g.Quiet?) &&
          (t.Critical? ==> g.Critical?) &&
          (!compatible || m.Waiting? ==> g == t)
{}

// E3: Under economic mode and compatible history, a non-critical delivery emits
// only if cooldown elapsed, closure holds, certificate passes quality & interval bounds,
// and true cost difference strictly exceeds margin.
lemma GateDeliverySound(seen: bool, safe: bool, t: Trigger, m: Mark, compatible: bool,
                        raw: nat, step: nat, ticks: nat, closed: bool, cert: Cert,
                        waitCost: int, nowCost: int, written: bool)
  requires cert.valid ==> cert.waitLo <= waitCost <= cert.waitHi && cert.nowLo <= nowCost <= cert.nowHi
  ensures var r := Assess(m, compatible, t, raw, step, ticks, closed, cert);
          var d := GateFinish(seen, safe, t, r, true, written);
          (!written ==> !d.emit && d.seen == seen) &&
          (d.emit ==> !seen && safe && written && !t.Quiet?) &&
          (t.Critical? ==> (d.emit <==> !seen && safe && written)) &&
          (d.emit && compatible && !m.Waiting? && !t.Critical? ==>
             step > 0 && ticks > 0 && Cool(m, raw, step, ticks) && closed &&
             cert.valid && cert.quality && waitCost - nowCost > cert.margin)
{
  CompareSound(cert, waitCost, nowCost);
}

// E4: Immediately after a fold+first-sample or a sent nudge, compatible economic mode
// suppresses non-critical offers.
lemma GateAfterFold(s: Mark, n: nat, raw: nat, step: nat, ticks: nat,
                    closed: bool, cert: Cert, t: Trigger)
  requires t.Soft? || t.Iteration?
  ensures var m1 := Advance(Advance(s, Folded), Sample(n));
          GateTrigger(t, Assess(m1, true, t, raw, step, ticks, closed, cert), true).Quiet?
  ensures var m2 := Advance(s, Sent(n));
          GateTrigger(t, Assess(m2, true, t, raw, step, ticks, closed, cert), true).Quiet?
{}

// Compose conservative comparison with Screen and Finish (preserved from Timing.dfy).
lemma PaidDelivery(m: Mark, raw: nat, floor: nat, step: nat, ticks: nat,
                   host: bool, seen: bool, safe: bool, written: bool, urgent: bool,
                   closed: bool, quality: bool, valid: bool, p: Trigger,
                   waitLo: int, nowHi: int, waitCost: int, nowCost: int, margin: nat)
  requires valid ==> waitLo <= waitCost && nowCost <= nowHi
  ensures var pos := closed && quality && valid && waitLo > nowHi + margin;
          var t := Screen(m, raw, floor, step, ticks, host && safe && !seen, urgent, pos, p);
          var f := Finish(seen, safe, t, written);
          (f.emit ==> host && safe && !seen && written && !m.Waiting?) &&
          (!written ==> !f.emit && f.seen == seen) &&
          (f.emit && !urgent ==> (closed && quality && valid && waitCost - nowCost > margin && Cool(m, raw, step, ticks) && raw >= floor)) &&
          (urgent ==> (f.emit <==> host && safe && !seen && written && !m.Waiting?))
{
  Envelope(m, raw, floor, step, ticks, host && safe && !seen, urgent,
           closed && quality && valid && waitLo > nowHi + margin, p);
}

// --- 4. Finite-horizon decision tree optimality & monotone policy improvement ---
// Every Fork is an observed history; every End holds a full integer bill.
// Exact integer weights; for expected costs require Balanced.

datatype Weights = Weights(y: nat, n: nat)
datatype Game = End(bill: int)
              | Fork(eligible: bool, p0: Weights, a0: Game, b0: Game,
                     p1: Weights, a1: Game, b1: Game)
datatype Rule = Stop | Choose(send: bool, yes: Rule, no: Rule)

function Mix(p: Weights, a: int, b: int): int {
  p.y * a + p.n * b
}

lemma Isotone(p: Weights, a: int, b: int, c: int, d: int)
  requires a <= c && b <= d
  ensures Mix(p, a, b) <= Mix(p, c, d)
{
  assert p.y * a <= p.y * c;
  assert p.n * b <= p.n * d;
}

function Best(g: Game): int
  decreases g
{
  if g.End? then g.bill else
  var q := Mix(g.p0, Best(g.a0), Best(g.b0));
  var n := Mix(g.p1, Best(g.a1), Best(g.b1));
  if g.eligible && n < q then n else q
}

function BestRule(g: Game): Rule
  decreases g
{
  if g.End? then Stop else
  var q := Mix(g.p0, Best(g.a0), Best(g.b0));
  var n := Mix(g.p1, Best(g.a1), Best(g.b1));
  if g.eligible && n < q then Choose(true, BestRule(g.a1), BestRule(g.b1))
  else Choose(false, BestRule(g.a0), BestRule(g.b0))
}

function Play(g: Game, r: Rule): int
  decreases g
{
  if g.End? then g.bill else
  var y := if r.Stop? then Stop else r.yes;
  var z := if r.Stop? then Stop else r.no;
  if g.eligible && r.Choose? && r.send then Mix(g.p1, Play(g.a1, y), Play(g.b1, z))
  else Mix(g.p0, Play(g.a0, y), Play(g.b0, z))
}

lemma Attained(g: Game)
  decreases g
  ensures Play(g, BestRule(g)) == Best(g)
{
  if g.Fork? {
    if g.eligible && Mix(g.p1, Best(g.a1), Best(g.b1)) < Mix(g.p0, Best(g.a0), Best(g.b0)) {
      Attained(g.a1);
      Attained(g.b1);
    } else {
      Attained(g.a0);
      Attained(g.b0);
    }
  }
}

lemma Optimal(g: Game, r: Rule)
  decreases g
  ensures Best(g) <= Play(g, r)
{
  if g.Fork? {
    var y := if r.Stop? then Stop else r.yes;
    var z := if r.Stop? then Stop else r.no;
    if g.eligible && r.Choose? && r.send {
      Optimal(g.a1, y);
      Optimal(g.b1, z);
      Isotone(g.p1, Best(g.a1), Best(g.b1), Play(g.a1, y), Play(g.b1, z));
    } else {
      Optimal(g.a0, y);
      Optimal(g.b0, z);
      Isotone(g.p0, Best(g.a0), Best(g.b0), Play(g.a0, y), Play(g.b0, z));
    }
  }
}

function Mass(g: Game): nat
  decreases g
{
  if g.End? then 1 else g.p0.y * Mass(g.a0) + g.p0.n * Mass(g.b0)
}

predicate Balanced(g: Game)
  decreases g
{
  g.End? || (Mass(g) > 0 && Mass(g) == g.p1.y * Mass(g.a1) + g.p1.n * Mass(g.b1) &&
             Balanced(g.a0) && Balanced(g.b0) && Balanced(g.a1) && Balanced(g.b1))
}

function Ones(g: Game): Game
  decreases g
{
  if g.End? then End(1) else Fork(g.eligible, g.p0, Ones(g.a0), Ones(g.b0),
                                  g.p1, Ones(g.a1), Ones(g.b1))
}

lemma SameMass(g: Game, r: Rule)
  requires Balanced(g)
  ensures 0 < Mass(g) == Play(Ones(g), r)
  decreases g
{
  if g.Fork? {
    var y := if r.Stop? then Stop else r.yes;
    var z := if r.Stop? then Stop else r.no;
    if g.eligible && r.Choose? && r.send {
      SameMass(g.a1, y);
      SameMass(g.b1, z);
    } else {
      SameMass(g.a0, y);
      SameMass(g.b0, z);
    }
  }
}

lemma DivideOrdered(x: real, y: real, d: real)
  requires x <= y && d > 0.0
  ensures x / d <= y / d
{
  assert (x / d) * d == x && (y / d) * d == y;
  if x / d > y / d {
    assert (x / d) * d > (y / d) * d;
  }
}

lemma ExpectedOptimal(g: Game, r: Rule)
  requires Balanced(g)
  ensures Play(Ones(g), r) == Play(Ones(g), BestRule(g)) == Mass(g) > 0
  ensures Play(g, BestRule(g)) == Best(g) <= Play(g, r)
  ensures Play(g, BestRule(g)) as real / (Mass(g) as real) <= Play(g, r) as real / (Mass(g) as real)
{
  SameMass(g, r);
  SameMass(g, BestRule(g));
  Attained(g);
  Optimal(g, r);
  DivideOrdered(Play(g, BestRule(g)) as real, Play(g, r) as real, Mass(g) as real);
}

datatype PolicyTree = Default
                    | At(send: bool, a0: PolicyTree, b0: PolicyTree,
                         a1: PolicyTree, b1: PolicyTree)

function Child(p: PolicyTree, send: bool, yes: bool): PolicyTree {
  if p.Default? then Default
  else if send then (if yes then p.a1 else p.b1)
  else if yes then p.a0 else p.b0
}

function Take(g: Game, p: PolicyTree): bool {
  g.Fork? && g.eligible && p.At? && p.send
}

function Q(g: Game, u: bool, p: PolicyTree): int
  decreases g
{
  if g.End? then g.bill else
  var a := if u then g.a1 else g.a0;
  var b := if u then g.b1 else g.b0;
  var y := Child(p, u, true);
  var z := Child(p, u, false);
  Mix(if u then g.p1 else g.p0, Q(a, Take(a, y), y), Q(b, Take(b, z), z))
}

predicate NoWorseStep(g: Game, oldPolicy: PolicyTree, newPolicy: PolicyTree)
  decreases g
{
  if g.End? then true else
  var u := Take(g, newPolicy);
  Q(g, u, oldPolicy) <= Q(g, Take(g, oldPolicy), oldPolicy) &&
  NoWorseStep(if u then g.a1 else g.a0, Child(oldPolicy, u, true), Child(newPolicy, u, true)) &&
  NoWorseStep(if u then g.b1 else g.b0, Child(oldPolicy, u, false), Child(newPolicy, u, false))
}

lemma Improve(g: Game, p: PolicyTree, r: PolicyTree)
  requires NoWorseStep(g, p, r)
  ensures Q(g, Take(g, r), r) <= Q(g, Take(g, p), p)
  decreases g
{
  if g.Fork? {
    var u := Take(g, r);
    var a := if u then g.a1 else g.a0;
    var b := if u then g.b1 else g.b0;
    var py := Child(p, u, true);
    var pz := Child(p, u, false);
    var ry := Child(r, u, true);
    var rz := Child(r, u, false);
    Improve(a, py, ry);
    Improve(b, pz, rz);
    Isotone(if u then g.p1 else g.p0, Q(a, Take(a, ry), ry), Q(b, Take(b, rz), rz),
            Q(a, Take(a, py), py), Q(b, Take(b, pz), pz));
    assert Q(g, u, r) <= Q(g, u, p);
  }
}

// --- 5. Abstract obligation preservation for compression quality ---

predicate Preserves(need: set<int>, before: map<int, int>, after: map<int, int>) {
  forall k :: k in need ==> k in before && k in after && before[k] == after[k]
}

lemma Compose(need: set<int>, a: map<int, int>, b: map<int, int>, c: map<int, int>)
  requires Preserves(need, a, b) && Preserves(need, b, c)
  ensures Preserves(need, a, c)
{}

lemma Collision(need: set<int>, a: map<int, int>, b: map<int, int>, same: map<int, int>, k: int)
  requires k in need && k in a && k in b && a[k] != b[k]
  ensures !Preserves(need, a, same) || !Preserves(need, b, same)
{}

// --- 6. Executable certificate constructors and good-compression runtime guarantees ---

// E5: Single-opportunity bill comparison rejects non-positive net gain or failed quality.
lemma BillCertRejectsNonPositive(
  m: Mark, t: Trigger, raw: nat, step: nat, ticks: nat, closed: bool,
  waitCost: int, nowCost: int, margin: nat, quality: bool
)
  requires !m.Waiting? && !t.Critical?
  requires !quality || waitCost <= nowCost + margin
  ensures Compare(BillCert(waitCost, nowCost, margin, quality)) != Positive
  ensures GateTrigger(
            t,
            Assess(m, true, t, raw, step, ticks, closed, BillCert(waitCost, nowCost, margin, quality)),
            true
          ) == Quiet
{}

// E6: Uplift-vs-nudge-cost certificate rejects insufficient expected uplift or failed quality.
lemma UpliftCertRejectsNonPositive(
  m: Mark, t: Trigger, raw: nat, step: nat, ticks: nat, closed: bool,
  deltaPNum: int, foldValue: int, den: nat, nudgeCost: int, margin: nat, quality: bool
)
  requires !m.Waiting? && !t.Critical?
  requires den == 0 || !quality || deltaPNum * foldValue <= (den as int) * (nudgeCost + margin)
  ensures Compare(UpliftCert(deltaPNum, foldValue, den, nudgeCost, margin, quality)) != Positive
  ensures GateTrigger(
            t,
            Assess(
              m, true, t, raw, step, ticks, closed,
              UpliftCert(deltaPNum, foldValue, den, nudgeCost, margin, quality)
            ),
            true
          ) == Quiet
{}

// G1: Executable good-compression soundness.
lemma ValidateCompressionSound(
  title: string,
  summary: string,
  req: seq<Obligation>,
  decl: seq<Obligation>
)
  requires ValidateCompression(title, summary, req, decl) == CompressionAccepted
  ensures HasNonSpace(title) && HasNonSpace(summary)
  ensures ValidObligationList(req) && ValidObligationList(decl)
  ensures UniqueObligationKeys(req) && UniqueObligationKeys(decl)
  ensures PreservesObligations(req, decl)
  ensures SummaryMentionsAll(summary, decl)
{}

// G2: Transitive preservation of obligations across nested accepted folds.
lemma ValidateCompressionCompose(
  t1: string, s1: string, t2: string, s2: string,
  req: seq<Obligation>, mid: seq<Obligation>, final: seq<Obligation>
)
  requires ValidateCompression(t1, s1, req, mid) == CompressionAccepted
  requires ValidateCompression(t2, s2, mid, final) == CompressionAccepted
  ensures PreservesObligations(req, final)
  ensures SummaryMentionsAll(s2, req)
{
  forall i: nat | i < |req|
    ensures HasEntry(final, req[i].key, req[i].value)
    ensures ContainsSubstr(s2, req[i].value)
  {
    assert HasEntry(mid, req[i].key, req[i].value);
    var j: nat :| j < |mid| && mid[j].key == req[i].key && mid[j].value == req[i].value;
    assert HasEntry(final, mid[j].key, mid[j].value);
    var k: nat :| k < |final| && final[k].key == req[i].key && final[k].value == req[i].value;
    assert ContainsSubstr(s2, final[k].value);
  }
}

// G3: Anti-collision on the executable compression checker.
lemma ValidateCompressionCollision(
  title: string,
  summary: string,
  reqA: seq<Obligation>,
  reqB: seq<Obligation>,
  decl: seq<Obligation>,
  k: string,
  vA: string,
  vB: string
)
  requires HasEntry(reqA, k, vA) && HasEntry(reqB, k, vB) && vA != vB
  ensures ValidateCompression(title, summary, reqA, decl) != CompressionAccepted ||
          ValidateCompression(title, summary, reqB, decl) != CompressionAccepted
{
  if ValidateCompression(title, summary, reqA, decl) == CompressionAccepted &&
     ValidateCompression(title, summary, reqB, decl) == CompressionAccepted {
    var iA: nat :| iA < |reqA| && reqA[iA].key == k && reqA[iA].value == vA;
    var iB: nat :| iB < |reqB| && reqB[iB].key == k && reqB[iB].value == vB;
    assert HasEntry(decl, k, vA);
    assert HasEntry(decl, k, vB);
    var dA: nat :| dA < |decl| && decl[dA].key == k && decl[dA].value == vA;
    var dB: nat :| dB < |decl| && decl[dB].key == k && decl[dB].value == vB;
    assert dA != dB;
    if dA < dB {
      assert decl[dA].key != decl[dB].key;
    } else {
      assert decl[dB].key != decl[dA].key;
    }
  }
}
