// Deterministic cooldown anchor, integer evidence verification, and gate predicates.
// No floats, clocks, or host I/O; compiled into build/core.cjs via Kernel.dfy.

// Durably committed branch events only. Sample = a qualifying assistant reply.
datatype Mark = Ready | Waiting | Base(tokens: nat, age: nat)
datatype Fact = Folded | Sample(tokens: nat) | Sent(raw: nat)

function Advance(s: Mark, e: Fact): Mark {
  match e
  case Folded => Waiting
  case Sent(t) => Base(t, 0)
  case Sample(t) =>
    if s.Waiting? then Base(t, 0)
    else if s.Base? then Base(s.tokens, s.age + 1)
    else Ready
}

function RunFacts(s: Mark, xs: seq<Fact>): Mark
  decreases |xs|
{
  if |xs| == 0 then s else RunFacts(Advance(s, xs[0]), xs[1..])
}

// Conservative integer-only evidence certificate in a common unit.
datatype Cert = Cert(
  valid: bool,
  quality: bool,
  waitLo: int,
  waitHi: int,
  nowLo: int,
  nowHi: int,
  margin: nat
)

datatype Verdict = Positive | NonPositive | Unknown

function Compare(c: Cert): Verdict {
  if !c.valid || !c.quality || c.waitLo > c.waitHi || c.nowLo > c.nowHi then Unknown
  else if c.waitLo > c.nowHi + c.margin then Positive
  else if c.waitHi <= c.nowLo + c.margin then NonPositive
  else Unknown
}

// Exact integer inner product for conservative finite-scenario mixtures.
function Dot(w: seq<nat>, x: seq<int>): int
  requires |w| == |x|
  decreases |w|
{
  if |w| == 0 then 0 else w[0] * x[0] + Dot(w[1..], x[1..])
}

predicate PositiveBundle(w: seq<nat>, lo: seq<int>, margin: nat) {
  |w| == |lo| && Dot(w, lo) > margin
}

predicate Cool(s: Mark, raw: nat, step: nat, ticks: nat) {
  s.Ready? || (s.Base? && s.age > 0 && (raw >= s.tokens + step || s.age >= ticks))
}

datatype GateReason =
  | NoOffer
  | Incompatible
  | CriticalPass
  | Cooldown
  | NoClosure
  | CertPositive
  | CertNonPositive
  | CertUnknown
