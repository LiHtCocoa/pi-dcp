include "Kernel.dfy"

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

  // Economic timing gate witnesses: cooldown, certificate soundness, critical pass, fallback.
  var good := Cert(true, true, 12, 15, 5, 10, 1);
  var weak := Cert(true, true, 11, 15, 5, 10, 1);
  var badQuality := Cert(true, false, 12, 15, 5, 10, 1);
  expect Compare(good) == Positive;
  expect Compare(weak) == Unknown;
  expect Compare(badQuality) == Unknown;

  var afterFold := RunFacts(Ready, [Folded, Sample(120000)]);
  expect afterFold == Base(120000, 0);
  var rCool := Assess(afterFold, true, Soft, 120000, 25000, 12, true, good);
  expect rCool == Cooldown && GateTrigger(Soft, rCool, true) == Quiet;
  expect GateTrigger(Soft, rCool, false) == Soft;

  var rCrit := Assess(afterFold, true, Critical, 210000, 25000, 12, false, badQuality);
  expect rCrit == CriticalPass && GateTrigger(Critical, rCrit, true) == Critical;

  var rFallback := Assess(Waiting, false, Soft, 120000, 25000, 12, false, badQuality);
  expect rFallback == Incompatible && GateTrigger(Soft, rFallback, true) == Soft;

  var cooled := Advance(afterFold, Sample(145000));
  var rPass := Assess(cooled, true, Soft, 145000, 25000, 12, true, good);
  expect rPass == CertPositive && GateTrigger(Soft, rPass, true) == Soft;

  // Economic counterexample witnesses: last-read loss, option value of waiting, low uplift.
  var lastReadLoss := BillCert(0, 1, 0, true);
  var rLastRead := Assess(cooled, true, Soft, 145000, 25000, 12, true, lastReadLoss);
  expect rLastRead == CertNonPositive && GateTrigger(Soft, rLastRead, true) == Quiet;

  var waitBetter := BillCert(-18, -2, 0, true);
  var rWait := Assess(cooled, true, Soft, 145000, 25000, 12, true, waitBetter);
  expect rWait == CertNonPositive && GateTrigger(Soft, rWait, true) == Quiet;

  var lowUplift := UpliftCert(5, 24000, 100, 1500, 0, true);
  var rUplift := Assess(cooled, true, Soft, 145000, 25000, 12, true, lowUplift);
  expect rUplift == CertNonPositive && GateTrigger(Soft, rUplift, true) == Quiet;

  // Good-compression counterexample witnesses: empty, dropped, mutated, omitted, collision.
  var req := [Obligation("release", "forbid"), Obligation("pending", "checksum")];
  var goodDecl := req;
  var goodSum := "tools/pack.ts dry-run 18/18; release forbid; pending checksum";
  expect ValidateCompression("Pack", goodSum, req, goodDecl) == CompressionAccepted;
  expect ValidateCompression("   ", goodSum, req, goodDecl) == EmptyTitle;
  expect ValidateCompression("Pack", " \n\t ", req, goodDecl) == EmptySummary;
  expect ValidateCompression("Pack", "approved A-17", req, []) == MissingObligation;
  var mutated := [Obligation("release", "allow"), Obligation("pending", "checksum")];
  expect ValidateCompression("Pack", "allow checksum", req, mutated) == MutatedObligation;
  expect ValidateCompression("Pack", "approved A-17", req, goodDecl) == SummaryOmitsObligation;
  var altReq := [Obligation("release", "allow"), Obligation("pending", "checksum")];
  expect ValidateCompression("Pack", goodSum, altReq, goodDecl) == MutatedObligation;
  print "Verified economic gate & good-compression witnesses.\n";
}
