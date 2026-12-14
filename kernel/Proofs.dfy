include "EconomicsProofs.dfy"

ghost predicate Owns(s: State, i: nat, x: nat) {
  i < |s.roots| && Cut(s, i) <= x < Cut(s, i + 1)
}

lemma Unique(s: State, x: nat, i: nat, j: nat)
  requires Valid(s) && Owns(s, i, x) && Owns(s, j, x)
  ensures i == j
{
  if i < j { Ordered(s, i + 1, j); }
  if j < i { Ordered(s, j + 1, i); }
}

ghost function Owner(s: State, x: nat, n: nat): nat
  requires n <= |s.roots| && x < Cut(s, n)
  ensures Owns(s, Owner(s, x, n), x)
  decreases n
{
  if Cut(s, n - 1) <= x then n - 1 else Owner(s, x, n - 1)
}

// The new boundaries are a subsequence of the old ones, not a reconstructed graph.
lemma Splice(s: State, e: Event)
  requires e.Fold? && Accept(s, e)
  ensures var t := Step(s, e);
          |t.roots| == |s.roots| - e.r + e.l + 1 &&
          t.roots[e.l] == Root(Cut(s, e.r), s.rev + 1) &&
          (forall i: nat | i <= e.l :: Cut(t, i) == Cut(s, i)) &&
          (forall i: nat | e.r <= i <= |s.roots| :: Cut(t, i - e.r + e.l + 1) == Cut(s, i))
{
  var t := Step(s, e);
  forall i: nat | e.r <= i <= |s.roots|
    ensures Cut(t, i - e.r + e.l + 1) == Cut(s, i)
  {
    if i > e.r { assert t.roots[i - e.r + e.l] == s.roots[i - 1]; }
  }
}

lemma Preserve(s: State, e: Event)
  requires Valid(s)
  ensures Valid(Step(s, e))
  ensures Count(Step(s, e)) == Count(s) + (if e.Push? then 1 else 0)
  ensures Step(s, e).rev == s.rev + (if Accept(s, e) then 1 else 0)
  ensures !Accept(s, e) ==> Step(s, e) == s
{
  var t := Step(s, e);
  if e.Fold? && Accept(s, e) {
    Splice(s, e);
    Ordered(s, e.l, e.r);
  }
  forall i: nat | i < |t.roots|
    ensures Cut(t, i) < Cut(t, i + 1) && t.roots[i].tag <= t.rev &&
            (t.roots[i].tag == 0 ==> Cut(t, i + 1) == Cut(t, i) + 1)
  {
    if e.Fold? && Accept(s, e) && i >= e.l {
      if i > e.l {
        var j := i - e.l - 1 + e.r;
        assert t.roots[i] == s.roots[j];
        assert Cut(t, i) == Cut(s, j);
        assert Cut(s, j) < Cut(s, j + 1);
        assert Cut(t, i + 1) == Cut(s, j + 1);
      }
    } else if i < |s.roots| {
      assert t.roots[i] == s.roots[i];
      assert Cut(t, i) == Cut(s, i);
      assert Cut(s, i) < Cut(s, i + 1);
      assert Cut(t, i + 1) == Cut(s, i + 1);
    } else {
      assert e.Push? && i == |s.roots|;
      assert Cut(t, i) == Count(s);
    }
  }
}

lemma Reachable(s: State, log: seq<Event>)
  requires Valid(s)
  ensures Valid(Replay(s, log)) && Replay(s, log).rev >= s.rev
  decreases |log|
{
  if |log| > 0 {
    Preserve(s, log[0]);
    Reachable(Step(s, log[0]), log[1..]);
  }
}

lemma Partition(log: seq<Event>, x: nat)
  ensures var t := Replay(Empty, log);
          Valid(t) && (x < Count(t) ==>
                         (exists i: nat :: Owns(t, i, x) && (forall j: nat :: Owns(t, j, x) ==> i == j)))
{
  Reachable(Empty, log);
  var t := Replay(Empty, log);
  if x < Count(t) {
    var i := Owner(t, x, |t.roots|);
    forall j: nat | Owns(t, j, x)
      ensures i == j
    { Unique(t, x, i, j); }
  }
}

lemma Resume(s: State, prefix: seq<Event>, tail: seq<Event>)
  ensures Replay(s, prefix + tail) == Replay(Replay(s, prefix), tail)
  decreases |prefix|
{
  if |prefix| > 0 {
    assert (prefix + tail)[0] == prefix[0];
    assert (prefix + tail)[1..] == prefix[1..] + tail;
    Resume(Step(s, prefix[0]), prefix[1..], tail);
  } else {
    assert prefix + tail == tail;
  }
}

// Observe the identity of the root covering a raw position, not its shifting index.
ghost function Tag(s: State, x: nat): nat
  requires x < Count(s)
{
  s.roots[Owner(s, x, |s.roots|)].tag
}

lemma AtRoot(s: State, x: nat, i: nat)
  requires Valid(s) && x < Count(s) && Owns(s, i, x)
  ensures Tag(s, x) == s.roots[i].tag
{
  Unique(s, x, i, Owner(s, x, |s.roots|));
}

lemma Frame(s: State, e: Event, x: nat)
  requires Valid(s) && x < Count(s)
  ensures var t := Step(s, e);
          x < Count(t) && Tag(t, x) ==
                          (if e.Fold? && Accept(s, e) && Cut(s, e.l) <= x < Cut(s, e.r)
                           then s.rev + 1 else Tag(s, x))
  ensures e.Fold? && e.limit <= x ==> Tag(Step(s, e), x) == Tag(s, x)
{
  Preserve(s, e);
  var t := Step(s, e);
  var i := Owner(s, x, |s.roots|);
  if e.Fold? && Accept(s, e) {
    Splice(s, e);
    if i < e.l {
      Ordered(s, i + 1, e.l);
      assert t.roots[i] == s.roots[i];
      AtRoot(t, x, i);
    } else if e.r <= i {
      Ordered(s, e.r, i);
      var j := i - e.r + e.l + 1;
      assert Cut(t, j) == Cut(s, i);
      assert t.roots[j] == s.roots[i];
      AtRoot(t, x, j);
    } else {
      Ordered(s, e.l, i);
      Ordered(s, i + 1, e.r);
      AtRoot(t, x, e.l);
    }
  } else {
    assert t.roots[i] == s.roots[i];
    assert Cut(t, i) == Cut(s, i);
    AtRoot(t, x, i);
  }
}

lemma PairSafety(s: State, e: Event, x: nat, y: nat)
  requires Valid(s) && x < Count(s) && y < Count(s)
  requires e.Fold? && (x, y) in e.pairs
  requires (Tag(s, x) == 0) == (Tag(s, y) == 0)
  ensures var t := Step(s, e);
          x < Count(t) && y < Count(t) && ((Tag(t, x) == 0) == (Tag(t, y) == 0))
{
  Frame(s, e, x);
  Frame(s, e, y);
  if Accept(s, e) {
    var a, b := Cut(s, e.l), Cut(s, e.r);
    var k :| 0 <= k < |e.pairs| && e.pairs[k] == (x, y);
    assert (a <= x < b) == (a <= y < b);
  }
}

lemma Stale(s: State, log: seq<Event>, e: Event)
  requires Valid(s) && e.Fold? && e.base < s.rev
  ensures var t := Replay(s, log); !Accept(t, e) && Step(t, e) == t
{
  Reachable(s, log);
}

// A useful fold strictly reduces (root count, visible raw count), lexicographically.
ghost function Raw(xs: seq<Root>): nat
  decreases |xs|
{
  if |xs| == 0 then 0 else (if xs[0].tag == 0 then 1 else 0) + Raw(xs[1..])
}

lemma RawConcat(xs: seq<Root>, ys: seq<Root>)
  ensures Raw(xs + ys) == Raw(xs) + Raw(ys)
  decreases |xs|
{
  if |xs| == 0 {
    assert xs + ys == ys;
  } else {
    assert (xs + ys)[0] == xs[0];
    assert (xs + ys)[1..] == xs[1..] + ys;
    RawConcat(xs[1..], ys);
  }
}

lemma Progress(s: State, e: Event)
  requires e.Fold? && Accept(s, e)
  ensures var ys := Step(s, e).roots;
          |ys| < |s.roots| || (|ys| == |s.roots| && Raw(ys) < Raw(s.roots))
{
  Splice(s, e);
  if e.l + 1 == e.r {
    var xs, ys := s.roots, Step(s, e).roots;
    assert xs == xs[..e.l] + ([xs[e.l]] + xs[e.r..]);
    assert ys == xs[..e.l] + ([ys[e.l]] + xs[e.r..]);
    RawConcat(xs[..e.l], [xs[e.l]] + xs[e.r..]);
    RawConcat(xs[..e.l], [ys[e.l]] + xs[e.r..]);
    assert ([xs[e.l]] + xs[e.r..])[1..] == xs[e.r..];
    assert ([ys[e.l]] + xs[e.r..])[1..] == xs[e.r..];
  }
}

// Guards sometimes added defensively to the range validator.
lemma RedundantChecks(s: State, l: nat, r: nat, i: nat)
  requires Valid(s) && l <= i < r <= |s.roots|
  ensures Cut(s, l) < Cut(s, r) <= Count(s)
  ensures Cut(s, l) <= Cut(s, i) < Cut(s, i + 1) <= Cut(s, r)
{
  Ordered(s, l, i);
  Ordered(s, i, i + 1);
  Ordered(s, i + 1, r);
  Ordered(s, r, |s.roots|);
}

// Adding an explicit nonempty/in-bounds check on the raw span cannot change a decision.
lemma SameDecision(s: State, e: Event)
  requires Valid(s) && e.Fold? && e.l < e.r <= |s.roots|
  ensures Accept(s, e) == (Accept(s, e) && Cut(s, e.l) < Cut(s, e.r) <= Count(s))
{
  RedundantChecks(s, e.l, e.r, e.l);
}

// Reference semantics: select messages by their owning root, not by endpoint arithmetic.
ghost predicate Selected(s: State, l: nat, r: nat, x: nat) {
  exists i: nat :: l <= i < r && Owns(s, i, x)
}

lemma Selection(s: State, l: nat, r: nat, x: nat)
  requires Valid(s) && l < r <= |s.roots|
  ensures Selected(s, l, r, x) == (Cut(s, l) <= x < Cut(s, r))
{
  if Selected(s, l, r, x) {
    var i :| l <= i < r && Owns(s, i, x);
    RedundantChecks(s, l, r, i);
  } else if Cut(s, l) <= x < Cut(s, r) {
    var i := Owner(s, x, r);
    if i < l { Ordered(s, i + 1, l); }
    if r <= i { Ordered(s, r, i); }
    assert Selected(s, l, r, x);
  }
}

ghost predicate Legal(s: State, e: Event) {
  !e.Fold? || (
    e.base == s.rev && e.l < e.r <= |s.roots| &&
    !(e.r == e.l + 1 && s.roots[e.l].tag != 0) &&
    (forall x: nat :: Selected(s, e.l, e.r, x) ==> x < e.limit) &&
    (forall p <- e.pairs :: Selected(s, e.l, e.r, p.0) == Selected(s, e.l, e.r, p.1))
  )
}

lemma ExactDecision(s: State, e: Event)
  requires Valid(s)
  ensures (Step(s, e) != s) == Legal(s, e)
{
  Preserve(s, e);
  if e.Fold? && e.l < e.r <= |s.roots| {
    var l, r := e.l, e.r;
    var a, b := Cut(s, l), Cut(s, r);
    Ordered(s, l, r);
    Selection(s, l, r, b - 1);
    if Accept(s, e) {
      forall x: nat | Selected(s, l, r, x)
        ensures x < e.limit
      { Selection(s, l, r, x); }
    }
    forall p | p in e.pairs
      ensures Selected(s, l, r, p.0) == (a <= p.0 < b)
      ensures Selected(s, l, r, p.1) == (a <= p.1 < b)
    {
      Selection(s, l, r, p.0);
      Selection(s, l, r, p.1);
    }
    if Legal(s, e) {
      forall k: nat | k < |e.pairs|
        ensures (a <= e.pairs[k].0 < b) == (a <= e.pairs[k].1 < b)
      { assert e.pairs[k] in e.pairs; }
    } else if Accept(s, e) {
      forall p | p in e.pairs
        ensures Selected(s, l, r, p.0) == Selected(s, l, r, p.1)
      { var k :| 0 <= k < |e.pairs| && e.pairs[k] == p; }
    }
    assert Accept(s, e) == Legal(s, e);
  }
}
// A lifted root hides exactly its retained members, not neighboring messages.
lemma Positions(pos: seq<nat>, i: nat, j: nat)
  requires i <= j < |pos|
  requires forall k: nat | 0 < k < |pos| :: pos[k-1] < pos[k]
  ensures pos[i] <= pos[j] && (i < j ==> pos[i] < pos[j])
  decreases j - i
{
  if i < j { Positions(pos, i, j-1); }
}

lemma ProjectedOwner(s: State, pos: seq<nat>, size: nat, i: nat, x: nat)
  requires Valid(s) && Aligned(s, pos, size) && i < |s.roots| && x < Count(s)
  ensures Cut(s,i+1) <= Count(s)
  ensures var w := Lift(s,pos,i);
          w.lo < w.hi <= size && (Owns(s,i,x) == (w.lo <= pos[x] < w.hi)) &&
          (s.roots[i].tag == 0 ==> w.hi == w.lo + 1)
{
  Ordered(s,i+1,|s.roots|);
  var a,b := Cut(s,i), Cut(s,i+1)-1;
  Positions(pos,a,b);
  if x < a { Positions(pos,x,a); }
  else if x > b { Positions(pos,b,x); }
  else { Positions(pos,a,x); Positions(pos,x,b); }
}

lemma ProjectedOrder(s: State, pos: seq<nat>, size: nat, i: nat, j: nat)
  requires Valid(s) && Aligned(s,pos,size) && i < j < |s.roots|
  ensures Cut(s,i+1) <= Count(s) && Cut(s,j+1) <= Count(s)
  ensures Lift(s,pos,i).hi <= Lift(s,pos,j).lo
{
  Ordered(s,i+1,j);
  Ordered(s,j+1,|s.roots|);
  Positions(pos,Cut(s,i+1)-1,Cut(s,j));
}

// Reversibility concerns pointers into the retained source, never summary text.
lemma UndoProjection<T>(s: State, xs: seq<T>, n: nat)
  requires Valid(s) && |xs| == Count(s) && n <= |s.roots|
  ensures Cut(s,n) <= |xs|
  ensures Expand(xs, s.roots[..n]) == xs[..Cut(s,n)]
  decreases n
{
  if n > 0 {
    Ordered(s,n,|s.roots|);
    UndoProjection(s,xs,n-1);
    assert s.roots[..n][..n-1] == s.roots[..n-1];
    assert xs[..Cut(s,n)] == xs[..Cut(s,n-1)] + xs[Cut(s,n-1)..Cut(s,n)];
  }
}

ghost function Expand<T>(xs: seq<T>, rs: seq<Root>): seq<T>
  decreases |rs|
{
  if |rs| == 0 then [] else
  var n := |rs| - 1;
  Expand(xs,rs[..n]) + Slice(xs, if n == 0 then 0 else rs[n-1].stop, rs[n].stop)
}

lemma RecallChild<T>(s: State, e: Event, xs: seq<T>, i: nat)
  requires Valid(s) && |xs| == Count(s) && e.Fold? && Accept(s,e) && e.l <= i < e.r
  ensures var t := Step(s,e);
          e.l < |t.roots| && Cut(t,e.l) <= Cut(s,i) &&
          Slice(Slice(xs,Cut(t,e.l),Cut(t,e.l+1)), Cut(s,i)-Cut(t,e.l), Cut(s,i+1)-Cut(t,e.l)) ==
          Slice(xs,Cut(s,i),Cut(s,i+1))
{
  Splice(s,e);
  RedundantChecks(s,e.l,e.r,i);
  var a,b := Cut(s,e.l),Cut(s,e.r);
  var c,d := Cut(s,i),Cut(s,i+1);
  var child := xs[a..b][c-a..d-a];
  forall j: nat | j < d-c
    ensures child[j] == xs[c..d][j]
  {
    assert child[j] == xs[a..b][c-a+j] == xs[c+j];
  }
  assert child == xs[c..d];
}

lemma TriggerRules(y: bool, c: bool, s: bool, armed: bool, grew: bool, due: bool)
  ensures var t := Decide(y,c,s,armed,grew,due);
          (t.Critical? == (y && c)) &&
          (t.Iteration? == (y && !c && s && due && (armed || !grew))) &&
          (t.Quiet? == (!y || (!c && (!s || (!armed && !grew && !due)))))
{}

lemma Retry(seen: bool, safe: bool, t: Trigger, written: bool, next: Trigger)
  ensures var d := Finish(seen,safe,t,written);
          (!written ==> d == Delivery(seen,false)) &&
          (d.emit == (written && !seen && safe && t != Quiet)) &&
          (d.emit || seen ==> !Finish(d.seen,true,next,true).emit)
{}
lemma Authorization(s: State, e: Event)
  requires Valid(s) && e.Fold?
  ensures Authorize(s,e).Permit? == Legal(s,e)
  ensures Legal(s,e) ==> Authorize(s,e) == Permit(Span(Cut(s,e.l),Cut(s,e.r)))
  ensures var t := Step(s,e); Legal(s,e) ==>
            e.l < |t.roots| && Authorize(s,e) == Permit(Span(Cut(t,e.l),Cut(t,e.l+1)))
{
  Preserve(s,e);
  ExactDecision(s,e);
  if Accept(s,e) { Splice(s,e); }
}

lemma NoLeak(members: set<nat>, a: nat, b: nat, x: nat)
  requires Dense(a,b,|members|)
  requires forall i <- members :: a <= i < b
  ensures (x in members) == (a <= x < b)
  decreases b-a
{
  if a < b {
    if a !in members {
      TooMany(members,a+1,b);
    } else if x != a {
      NoLeak(members-{a},a+1,b,x);
    }
  }
}

lemma TooMany(members: set<nat>, a: nat, b: nat)
  requires a <= b && forall i <- members :: a <= i < b
  ensures |members| <= b-a
  decreases b-a
{
  if a < b {
    TooMany(members-{a},a+1,b);
  } else { assert members == {}; }
}

// A checkpoint that passes the executable test refines the host's owner vector.
lemma Import(s: State, owners: seq<nat>, x: nat, i: nat)
  requires Checkpoint(s,owners) && x < |owners|
  ensures (owners[x] == i) == Owns(s,i,x)
{
  assert Owns(s,owners[x],x);
  if Owns(s,i,x) { Unique(s,x,owners[x],i); }
}

// The value is opaque: even if a hidden payload changes, no resolved field changes.
type Identity = (bool,string,string)
ghost function Read<T>(selected: map<string,Identity>, visible: map<string,(Identity,T)>, k: string): View<T> {
  if k !in selected || k !in visible then Hidden else
  var a,b := selected[k], visible[k].0;
  Resolve(a.0,a.1,a.2,b.0,b.1,b.2,visible[k].1)
}

lemma InlineScope<T>(selected: map<string,Identity>, visible: map<string,(Identity,T)>, k: string)
  ensures Read(selected,visible,k).Visible? ==
          (k in selected && k in visible && selected[k].0 == visible[k].0.0 &&
           selected[k].1 == visible[k].0.1 && (selected[k].0 || selected[k].2 == visible[k].0.2))
  ensures Read(selected,visible,k).Visible? ==> k in visible && Read(selected,visible,k).body == visible[k].1
{}

lemma NonInterference<T>(selected: map<string,Identity>, before: map<string,(Identity,T)>,
                         k: string, replacement: T, query: string)
  requires k in before && Read(selected,before,k).Hidden?
  ensures Read(selected,before[k := (before[k].0,replacement)],query) == Read(selected,before,query)
{
  if k == query { InlineScope(selected,before,k); }
}

// A single anchor can emit once in an arbitrarily long stream of observations.
datatype Attempt = Attempt(safe: bool, trigger: Trigger, written: bool)
ghost function Emissions(seen: bool, xs: seq<Attempt>): nat
  decreases |xs|
{
  if |xs| == 0 then 0 else
  var x := xs[0];
  var d := Finish(seen,x.safe,x.trigger,x.written);
  (if d.emit then 1 else 0) + Emissions(d.seen,xs[1..])
}
lemma ExactlyOnce(seen: bool, xs: seq<Attempt>)
  ensures Emissions(seen,xs) ==
          (if !seen && (exists x <- xs :: x.safe && x.trigger != Quiet && x.written) then 1 else 0)
  decreases |xs|
{
  if |xs| > 0 {
    var a := xs[0];
    var d := Finish(seen,a.safe,a.trigger,a.written);
    ExactlyOnce(d.seen,xs[1..]);
    assert xs == [a] + xs[1..];
    assert forall x: Attempt :: x in xs <==> (x == a || x in xs[1..]);
  }
}

lemma RepeatPressure(y: bool, soft: bool, steps: nat, threshold: nat)
  requires threshold > 0
  ensures Decide(y,false,soft,false,false,Due(steps,steps,threshold)) == Quiet
{}

lemma Protected(later: nat, recent: nat, protectedTool: bool)
  requires later < recent || protectedTool
  ensures !Prunable(later,recent,protectedTool)
{}
// A snapshot revision identifies an immutable state, including the imported cut vector.
lemma Recheck(s: State, now: State, e: Event)
  requires Valid(s) && e.Fold? && Authorize(s,e).Permit?
  requires s.rev == now.rev ==> s == now
  ensures Current(s.rev,now.rev) == Authorize(now,e).Permit?
  ensures Current(s.rev,now.rev) ==> Authorize(now,e) == Authorize(s,e)
{}

// Every earlier right boundary tears a pair. No hidden blocks or unrelated messages
// can enter via the automatic extension, even for interleaved batches.
lemma MinimalClose(s: State, e: Event, requested: nat, witnesses: seq<nat>, i: nat)
  requires Valid(s) && Absorb(s,e,requested,witnesses) && requested <= i < e.r
  ensures Legal(s,e) && s.roots[i].tag == 0
  ensures !Legal(s,Fold(e.base,e.l,i,e.limit,e.pairs))
  ensures exists p <- e.pairs :: Selected(s,e.l,requested,p.0) && Owns(s,i,p.1)
{
  Authorization(s,e);
  assert s.roots[i].tag == 0;
  var k := witnesses[i-requested];
  var p := e.pairs[k];
  assert p in e.pairs && p.1 == Cut(s,i);
  Selection(s,e.l,requested,p.0);
  assert Owns(s,i,p.1);
  Ordered(s,requested,i);
  Selection(s,e.l,i,p.0);
  Selection(s,e.l,i,p.1);
}
// The persisted child list uses root IDs, not raw message offsets. A host replay
// renumbers the suffix; it never has to persist a second copy of the leaf list.
ghost function Renumber(i: nat, l: nat, r: nat): nat
  requires l < r
{
  if i < l then i else if i < r then l else i-r+l+1
}

lemma ChildList<T>(s: State, e: Event, owners: seq<nat>, ids: seq<T>, x: nat)
  requires Checkpoint(s,owners) && x < |owners| && e.Fold? && Authorize(s,e).Permit?
  requires |ids| == |s.roots| && (forall i,j :: 0 <= i < j < |ids| ==> ids[i] != ids[j])
  ensures var t := Select(s,e,ids);
          t.Granted? && ((ids[owners[x]] in t.children) == (t.coverage.lo <= x < t.coverage.hi))
{
  var i := owners[x];
  Import(s,owners,x,i);
  assert Owns(s,i,x);
  if i < e.l { Ordered(s,i+1,e.l); }
  if i >= e.r { Ordered(s,e.r,i); }
  if e.l <= i < e.r {
    RedundantChecks(s,e.l,e.r,i);
    assert ids[e.l..e.r][i-e.l] == ids[i];
  } else if ids[i] in ids[e.l..e.r] {
    var j :| 0 <= j < e.r-e.l && ids[e.l..e.r][j] == ids[i];
    assert ids[e.l+j] == ids[i];
  }
}

lemma Reimport(s: State, e: Event, owners: seq<nat>, next: seq<nat>)
  requires Checkpoint(s,owners) && e.Fold? && Authorize(s,e).Permit?
  requires |next| == |owners| && (forall x: nat | x < |owners| :: next[x] == Renumber(owners[x],e.l,e.r))
  ensures Checkpoint(Step(s,e),next)
{
  Splice(s,e);
  Preserve(s,e);
  var t := Step(s,e);
  forall x: nat | x < |next|
    ensures Owns(t,next[x],x)
  {
    var i := owners[x];
    assert Owns(s,i,x);
    if i < e.l {
      assert Cut(t,i+1) == Cut(s,i+1);
    } else if i < e.r {
      RedundantChecks(s,e.l,e.r,i);
      assert Cut(t,e.l+1) == Cut(s,e.r);
    } else {
      assert Cut(t,next[x]) == Cut(s,i);
      assert Cut(t,next[x]+1) == Cut(s,i+1);
    }
  }
}
// On reload the adapter numbers blocks by bN, not by session revision. Only
// raw-vs-block and cut positions affect decisions. Positive labels are opaque.
ghost predicate SameShape(s: State, t: State) {
  |s.roots| == |t.roots| &&
  forall i: nat | i < |s.roots| :: s.roots[i].stop == t.roots[i].stop &&
                                   (s.roots[i].tag == 0) == (t.roots[i].tag == 0)
}

lemma Relabel(s: State, t: State, owners: seq<nat>, l: nat, r: nat, limit: nat, pairs: seq<(nat,nat)>)
  requires Checkpoint(s,owners) && SameShape(s,t)
  requires forall i: nat | i < |t.roots| :: t.roots[i].tag <= t.rev
  ensures Checkpoint(t,owners)
  ensures Authorize(s,Fold(s.rev,l,r,limit,pairs)) == Authorize(t,Fold(t.rev,l,r,limit,pairs))
{
  forall i: nat | i <= |s.roots|
    ensures Cut(s,i) == Cut(t,i)
  {
    if i > 0 { assert s.roots[i-1].stop == t.roots[i-1].stop; }
  }
  forall x: nat | x < |owners|
    ensures Owns(t,owners[x],x)
  { assert Owns(s,owners[x],x); }
}
// Journal semantics for well-formed append-only histories. Each leaf holds the ID of
// its current root. An append reparents exactly the children named by the ticket.
ghost predicate Distinct<T>(ids: seq<T>) {
  forall i,j :: 0 <= i < j < |ids| ==> ids[i] != ids[j]
}

ghost function Replace<T>(ids: seq<T>, l: nat, r: nat, newId: T): seq<T>
  requires l < r <= |ids|
{
  ids[..l] + [newId] + ids[r..]
}

lemma Replacement<T>(ids: seq<T>, l: nat, r: nat, newId: T)
  requires l < r <= |ids| && Distinct(ids) && newId !in ids
  ensures var after := Replace(ids,l,r,newId);
          Distinct(after) && (forall i: nat | i < |ids| ::
                                Renumber(i,l,r) < |after| && after[Renumber(i,l,r)] == (if l <= i < r then newId else ids[i]))
{
  var after := Replace(ids,l,r,newId);
  forall i: nat | i < |after| && i != l
    ensures var k := if i < l then i else i+r-l-1;
            k < |ids| && after[i] == ids[k] && after[i] != newId
  {
    var k := if i < l then i else i+r-l-1;
    assert ids[k] in ids;
  }
  forall i,j | 0 <= i < j < |after|
    ensures after[i] != after[j]
  {
    if i != l && j != l {
      var a,b := if i < l then i else i+r-l-1, if j < l then j else j+r-l-1;
      assert 0 <= a < b < |ids| && ids[a] != ids[b];
    }
  }
}

// Lookup is defined by equality only, not by the old slot numbers or carry-over offsets.
ghost predicate Lookup<T>(ids: seq<T>, leaves: seq<T>, owners: seq<nat>) {
  |owners| == |leaves| &&
  forall x: nat | x < |owners| :: owners[x] < |ids| && ids[owners[x]] == leaves[x]
}

ghost function Reparent<T>(leaves: seq<T>, children: seq<T>, newId: T): seq<T> {
  seq(|leaves|, i requires 0 <= i < |leaves| => if leaves[i] in children then newId else leaves[i])
}

lemma Journal<T>(s: State, e: Event, ids: seq<T>, leaves: seq<T>, owners: seq<nat>, newId: T)
  requires Checkpoint(s,owners) && |ids| == |s.roots| && Lookup(ids,leaves,owners)
  requires Distinct(ids) && newId !in ids && e.Fold? && Authorize(s,e).Permit?
  ensures var after := Replace(ids,e.l,e.r,newId);
          var data := Reparent(leaves,Select(s,e,ids).children,newId);
          |after| == |Step(s,e).roots| && Distinct(after) &&
          (exists next :: Lookup(after,data,next)) &&
          (forall next :: Lookup(after,data,next) ==> Checkpoint(Step(s,e),next))
{
  Splice(s,e);
  var after := Replace(ids,e.l,e.r,newId);
  var data := Reparent(leaves,Select(s,e,ids).children,newId);
  Replacement(ids,e.l,e.r,newId);
  var index := seq(|owners|, x requires 0 <= x < |owners| => Renumber(owners[x],e.l,e.r));
  forall x: nat | x < |owners|
    ensures index[x] < |after| && after[index[x]] == data[x]
  {
    var i := owners[x];
    ChildList(s,e,owners,ids,x);
    if i < e.l { Ordered(s,i+1,e.l); }
    else if i >= e.r { Ordered(s,e.r,i); }
    else { RedundantChecks(s,e.l,e.r,i); }
    assert (leaves[x] in Select(s,e,ids).children) == (e.l <= i < e.r);
  }
  assert Lookup(after,data,index);
  Reimport(s,e,owners,index);
  forall next | Lookup(after,data,next)
    ensures Checkpoint(Step(s,e),next)
  {
    forall x: nat | x < |next| ensures next[x] == index[x] {
      assert after[next[x]] == after[index[x]];
    }
    assert next == index;
  }
}