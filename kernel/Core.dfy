// Zero denotes an uncompressed message. A positive tag is the creating revision.
datatype Root = Root(stop: nat, tag: nat)
datatype State = State(rev: nat, roots: seq<Root>)
datatype Event = Push | Invalidate
               | Fold(base: nat, l: nat, r: nat, limit: nat, pairs: seq<(nat, nat)>)

const Empty := State(0, [])

function Cut(s: State, i: nat): nat
  requires i <= |s.roots|
{
  if i == 0 then 0 else s.roots[i - 1].stop
}

function Count(s: State): nat {
  Cut(s, |s.roots|)
}

// A raw root occupies exactly one message. A block may cover any nonempty run.
predicate Valid(s: State) {
  forall i: nat | i < |s.roots| ::
    Cut(s, i) < Cut(s, i + 1) && s.roots[i].tag <= s.rev &&
    (s.roots[i].tag == 0 ==> Cut(s, i + 1) == Cut(s, i) + 1)
}

predicate Closed(pairs: seq<(nat, nat)>, a: nat, b: nat) {
  forall k: nat | k < |pairs| :: var p := pairs[k]; (a <= p.0 < b) == (a <= p.1 < b)
}

predicate Current(base: nat, revision: nat) { base == revision }

predicate Accept(s: State, e: Event) {
  !e.Fold? || (
    Current(e.base,s.rev) && e.l < e.r <= |s.roots| &&
    (e.l + 1 < e.r || s.roots[e.l].tag == 0) &&
    Cut(s, e.r) <= e.limit && Closed(e.pairs, Cut(s, e.l), Cut(s, e.r))
  )
}

function Step(s: State, e: Event): State {
  var v := s.rev + 1;
  var xs := s.roots;
  match e
  case Push => State(v, xs + [Root(Count(s) + 1, 0)])
  case Invalidate => State(v, xs)
  case Fold(_, l, r, _, _) =>
    if !Accept(s, e) then s
    else State(v, xs[..l] + [Root(Cut(s, r), v)] + xs[r..])
}

function Replay(s: State, log: seq<Event>): State
  decreases |log|
{
  if |log| == 0 then s else Replay(Step(s, log[0]), log[1..])
}