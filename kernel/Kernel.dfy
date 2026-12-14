include "Core.dfy"
include "Economics.dfy"

// A plan is a list of pointers into the immutable aligned request, not a copy of the text.
datatype Span = Span(lo: nat, hi: nat)

predicate Aligned(s: State, pos: seq<nat>, size: nat)
  requires Valid(s)
{
  |pos| == Count(s) &&
  forall i: nat | i < |pos| :: pos[i] < size && (i == 0 || pos[i-1] < pos[i])
}

function Lift(s: State, pos: seq<nat>, i: nat): Span
  requires Valid(s) && |pos| == Count(s) && i < |s.roots|
  requires Cut(s, i+1) <= Count(s)
{
  Span(pos[Cut(s, i)], pos[Cut(s, i+1)-1]+1)
}

// Compile disjoint intervals into a request-sized action vector in one linear pass.
// Index zero of each interval is a durable (non-system) message by alignment.
datatype Action = Pass | Hide | Show(slot: nat)

ghost predicate Windows(ws: seq<Span>, n: nat) {
  forall i: nat | i < |ws| :: ws[i].lo < ws[i].hi <= n && (i == 0 || ws[i-1].hi <= ws[i].lo)
}

method Plan(ws: seq<Span>, system: seq<bool>) returns (actions: array<Action>)
  requires Windows(ws, |system|)
  ensures actions.Length == |system|
  ensures forall i: nat, x: nat | i < |ws| && ws[i].lo <= x < ws[i].hi ::
            actions[x] == (if x == ws[i].lo then Show(i) else if system[x] then Pass else Hide)
  ensures forall x: nat | x < |system| && actions[x] != Pass ::
            exists i: nat | i < |ws| :: ws[i].lo <= x < ws[i].hi
{
  actions := new Action[|system|](_ => Pass);
  for i := 0 to |ws|
    invariant forall j: nat, x: nat | j < i && ws[j].lo <= x < ws[j].hi ::
        actions[x] == (if x == ws[j].lo then Show(j) else if system[x] then Pass else Hide)
    invariant forall x: nat | x < |system| && actions[x] != Pass ::
        exists j: nat | j < i :: ws[j].lo <= x < ws[j].hi
    invariant forall j: nat | j < i :: ws[j].hi <= ws[i-1].hi
  {
    var w := ws[i];
    for k := w.lo to w.hi
      invariant forall j: nat, x: nat | j < i && ws[j].lo <= x < ws[j].hi ::
          actions[x] == (if x == ws[j].lo then Show(j) else if system[x] then Pass else Hide)
      invariant forall x: nat | w.lo <= x < k :: actions[x] == (if x == w.lo then Show(i) else if system[x] then Pass else Hide)
      invariant forall x: nat | x < |system| && actions[x] != Pass ::
          exists j: nat | j <= i :: ws[j].lo <= x < ws[j].hi
    {
      actions[k] := if k == w.lo then Show(i) else if system[k] then Pass else Hide;
      assert exists j: nat | j <= i :: ws[j].lo <= k < ws[j].hi;
    }
  }
}

lemma Ordered(s: State, i: nat, j: nat)
  requires Valid(s) && i <= j <= |s.roots|
  ensures Cut(s, i) <= Cut(s, j)
  ensures i < j ==> Cut(s, i) < Cut(s, j)
  decreases j - i
{
  if i < j {
    Ordered(s, i, j - 1);
    assert Cut(s, j - 1) < Cut(s, j);
  }
}

// The only path from a retained position vector to the rendering actions.
method Project(s: State, pos: seq<nat>, system: seq<bool>) returns (actions: array<Action>)
  requires Valid(s) && Aligned(s,pos,|system|)
  ensures actions.Length == |system|
  ensures forall i: nat | i < |s.roots| :: Cut(s,i+1) <= Count(s) &&
                                           (var w := Lift(s,pos,i); forall x: nat | w.lo <= x < w.hi ::
                                              actions[x] == (if x == w.lo then Show(i) else if system[x] then Pass else Hide))
  ensures forall x: nat | x < |system| && actions[x] != Pass ::
            exists i: nat | i < |s.roots| && Cut(s,i+1) <= Count(s) ::
              Lift(s,pos,i).lo <= x < Lift(s,pos,i).hi
{
  forall i: nat | i <= |s.roots| ensures Cut(s,i) <= Count(s) { Ordered(s,i,|s.roots|); }
  var ws := seq(|s.roots|, i requires 0 <= i < |s.roots| => Lift(s,pos,i));
  forall i: nat | i < |ws|
    ensures ws[i].lo < ws[i].hi <= |system| && (i == 0 || ws[i-1].hi <= ws[i].lo)
  {
    var a,b := Cut(s,i),Cut(s,i+1)-1;
    assert a <= b < |pos|;
    for j := a to b invariant pos[a] <= pos[j] {}
    if i > 0 { assert ws[i-1].hi == pos[a-1]+1; }
  }
  actions := Plan(ws,system);
  forall i: nat | i < |s.roots|
    ensures Cut(s,i+1) <= Count(s) &&
            (var w := Lift(s,pos,i); forall x: nat | w.lo <= x < w.hi ::
               actions[x] == (if x == w.lo then Show(i) else if system[x] then Pass else Hide))
  {
    assert ws[i] == Lift(s,pos,i);
  }
  forall x: nat | x < |system| && actions[x] != Pass
    ensures exists i: nat | i < |s.roots| && Cut(s,i+1) <= Count(s) ::
              Lift(s,pos,i).lo <= x < Lift(s,pos,i).hi
  {
    var i :| 0 <= i < |ws| && ws[i].lo <= x < ws[i].hi;
    assert ws[i] == Lift(s,pos,i);
  }
}

function Slice<T>(xs: seq<T>, a: nat, b: nat): seq<T> {
  if a <= b <= |xs| then xs[a..b] else []
}

// The alias is the lookup key; these are the immutable identity components.
datatype View<T> = Hidden | Visible(body: T)
function Resolve<T>(block: bool, id: string, edit: string, wasBlock: bool, oldId: string, oldEdit: string, snapshot: T): View<T> {
  if block == wasBlock && id == oldId && (block || edit == oldEdit) then Visible(snapshot) else Hidden
}

datatype Trigger = Quiet | Soft | Iteration | Critical

function Decide(yielding: bool, critical: bool, soft: bool, armed: bool, grew: bool, due: bool): Trigger {
  if !yielding then Quiet else if critical then Critical else if !soft then Quiet
  else if !armed && grew then Soft else if due then Iteration else if armed then Soft else Quiet
}

// One durable key per anchor. A failed append neither delivers nor consumes the key.
datatype Delivery = Delivery(seen: bool, emit: bool)
predicate Offer(seen: bool, safe: bool, trigger: Trigger) { !seen && safe && !trigger.Quiet? }
function Finish(seen: bool, safe: bool, trigger: Trigger, written: bool): Delivery {
  var emit := Offer(seen, safe, trigger) && written;
  Delivery(seen || emit, emit)
}

// Filter-only economic gate composed over the base trigger and delivery functions.
function Screen(s: Mark, raw: nat, floor: nat, step: nat, ticks: nat,
                open: bool, critical: bool, worthwhile: bool, p: Trigger): Trigger {
  if !open || s.Waiting? then Quiet
  else if critical then Critical
  else if raw < floor || !Cool(s, raw, step, ticks) || !worthwhile || p.Critical? then Quiet
  else p
}

function Assess(m: Mark, compatible: bool, t: Trigger, raw: nat, step: nat, ticks: nat,
                closed: bool, cert: Cert): GateReason {
  if t.Quiet? then NoOffer
  else if !compatible || m.Waiting? then Incompatible
  else if t.Critical? then CriticalPass
  else if step == 0 || ticks == 0 then CertUnknown
  else if !Cool(m, raw, step, ticks) then Cooldown
  else if !closed then NoClosure
  else
    match Compare(cert)
    case Positive => CertPositive
    case NonPositive => CertNonPositive
    case Unknown => CertUnknown
}

function GateTrigger(t: Trigger, reason: GateReason, economic: bool): Trigger {
  if !economic then t
  else if reason.Incompatible? || reason.CriticalPass? || reason.CertPositive? then t
  else Quiet
}

predicate GateOffer(seen: bool, safe: bool, t: Trigger, reason: GateReason, economic: bool) {
  Offer(seen, safe, GateTrigger(t, reason, economic))
}

function GateFinish(seen: bool, safe: bool, t: Trigger, reason: GateReason, economic: bool,
                    written: bool): Delivery {
  Finish(seen, safe, GateTrigger(t, reason, economic), written)
}
// Import validates the host checkpoint once; no assumptions about how it was produced.
predicate Checkpoint(s: State, owners: seq<nat>) {
  Valid(s) && Count(s) == |owners| &&
  forall x: nat | x < |owners| :: var i := owners[x];
                                  i < |s.roots| && Cut(s,i) <= x < Cut(s,i+1)
}

// This is the sole authorization path: avoid allocating Step's new state.
datatype Decision = Reject | Permit(span: Span)
function Authorize(s: State, e: Event): Decision {
  if e.Fold? && Accept(s,e) then Permit(Span(Cut(s,e.l),Cut(s,e.r))) else Reject
}

// Return the actual host objects, not a second set of bounds for the caller to interpret.
datatype Ticket<T> = Denied | Granted(coverage: Span, children: seq<T>)
function Select<T>(s: State, e: Event, slots: seq<T>): Ticket<T>
  requires |slots| == |s.roots|
  ensures Select(s,e,slots).Granted? == Authorize(s,e).Permit?
  ensures Select(s,e,slots).Granted? ==>
            e.Fold? && Select(s,e,slots) == Granted(Authorize(s,e).span, slots[e.l..e.r])
{
  var d := Authorize(s,e);
  if d.Permit? then Granted(d.span, slots[e.l..e.r]) else Denied
}

// An untrusted record may be sparse. Use a dense range only when its cardinality matches.
predicate Dense(a: nat, b: nat, count: nat) { a <= b && count == b-a }

predicate Due(steps: nat, last: nat, threshold: nat) { steps >= last + threshold }

predicate Prunable(later: nat, recent: nat, protectedTool: bool) {
  !protectedTool && later >= recent
}
// Each extra root needs a witness edge from the original selection to that result.
predicate Absorb(s: State, e: Event, requested: nat, witnesses: seq<nat>) {
  e.Fold? && Accept(s,e) && e.l < requested < e.r && |witnesses| == e.r - requested &&
  forall i: nat | requested <= i < e.r ::
    var k := witnesses[i-requested];
    s.roots[i].tag == 0 && k < |e.pairs| &&
    Cut(s,e.l) <= e.pairs[k].0 < Cut(s,requested) && e.pairs[k].1 == Cut(s,i)
}