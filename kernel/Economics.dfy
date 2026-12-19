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

// Exact integer certificate constructors for single-opportunity bill comparisons and uplift gates.
function BillCert(waitCost: int, nowCost: int, margin: nat, quality: bool): Cert {
  Cert(true, quality, waitCost, waitCost, nowCost, nowCost, margin)
}

function UpliftCert(
  deltaPNum: int,
  foldValue: int,
  den: nat,
  nudgeCost: int,
  margin: nat,
  quality: bool
): Cert {
  if den == 0 then Cert(false, false, 0, 0, 0, 0, 0)
  else
    var scaledGain := deltaPNum * foldValue;
    var scaledCost := (den as int) * nudgeCost;
    Cert(true, quality, scaledGain, scaledGain, scaledCost, scaledCost, den * margin)
}

// Executable good-compression invariant checker (decidable Preserves / Compose / anti-Collision).
datatype Obligation = Obligation(key: string, value: string)

datatype CompressionVerdict =
  | CompressionAccepted
  | EmptyTitle
  | EmptySummary
  | InvalidObligation
  | DuplicateObligation
  | MissingObligation
  | MutatedObligation
  | SummaryOmitsObligation

predicate HasNonSpace(s: string) {
  exists i: nat | i < |s| :: s[i] != ' ' && s[i] != '\t' && s[i] != '\n' && s[i] != '\r'
}

predicate MatchesAt(haystack: string, needle: string, i: nat) {
  i + |needle| <= |haystack| && haystack[i..i + |needle|] == needle
}

predicate ContainsSubstr(haystack: string, needle: string) {
  |needle| <= |haystack| &&
  exists i: nat | i <= |haystack| - |needle| :: MatchesAt(haystack, needle, i)
}

predicate ValidObligationList(xs: seq<Obligation>) {
  forall i: nat | i < |xs| :: HasNonSpace(xs[i].key) && HasNonSpace(xs[i].value)
}

predicate UniqueObligationKeys(xs: seq<Obligation>) {
  forall i: nat, j: nat | i < j < |xs| :: xs[i].key != xs[j].key
}

predicate HasKey(xs: seq<Obligation>, k: string) {
  exists i: nat | i < |xs| :: xs[i].key == k
}

predicate HasEntry(xs: seq<Obligation>, k: string, v: string) {
  exists i: nat | i < |xs| :: xs[i].key == k && xs[i].value == v
}

predicate MissingAnyKey(req: seq<Obligation>, decl: seq<Obligation>) {
  exists i: nat | i < |req| :: !HasKey(decl, req[i].key)
}

predicate PreservesObligations(req: seq<Obligation>, decl: seq<Obligation>) {
  forall i: nat | i < |req| :: HasEntry(decl, req[i].key, req[i].value)
}

predicate SummaryMentionsAll(summary: string, decl: seq<Obligation>) {
  forall i: nat | i < |decl| :: ContainsSubstr(summary, decl[i].value)
}

function ValidateCompression(
  title: string,
  summary: string,
  required: seq<Obligation>,
  declared: seq<Obligation>
): CompressionVerdict {
  if !HasNonSpace(title) then EmptyTitle
  else if !HasNonSpace(summary) then EmptySummary
  else if !ValidObligationList(required) || !ValidObligationList(declared) then InvalidObligation
  else if !UniqueObligationKeys(required) || !UniqueObligationKeys(declared) then DuplicateObligation
  else if MissingAnyKey(required, declared) then MissingObligation
  else if !PreservesObligations(required, declared) then MutatedObligation
  else if !SummaryMentionsAll(summary, declared) then SummaryOmitsObligation
  else CompressionAccepted
}
