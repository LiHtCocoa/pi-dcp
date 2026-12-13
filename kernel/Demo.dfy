include "Core.dfy"

method Main() {
  var s := Replay(Empty, [Push, Push, Push, Push]);
  var pairs := [(0, 1)];
  var split := Fold(4, 0, 1, 3, pairs);
  var turn := Fold(4, 2, 4, 3, pairs);
  var first := Fold(4, 0, 2, 3, pairs);
  var edited := Step(s, Invalidate);
  expect Step(s, split) == s && Step(s, turn) == s;
  expect Step(edited, first) == edited;
  print "Rejected split, protected suffix and stale request.\n";

  var t := Step(s, first);
  expect t.roots == [Root(2, 5), Root(3, 0), Root(4, 0)];
  expect Step(t, Fold(5, 0, 1, 3, pairs)) == t;
  var u := Step(t, Fold(5, 0, 2, 3, pairs));
  expect u.roots == [Root(3, 6), Root(4, 0)];
  print s, "\n", t, "\n", u, "\n";
}