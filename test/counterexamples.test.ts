import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { compress } from "../src/compression.ts";
import { DEFAULT_PI_DCP_CONFIG, type PiDcpConfig } from "../src/config.ts";
import {
  billCert,
  findClosedCandidateSpan,
  upliftCert,
  type EconomicEvidenceProvider,
} from "../src/economics.ts";
import { DCP_CUSTOM_TYPE, DCP_NUDGE_CUSTOM_TYPE } from "../src/protocol.ts";
import { DcpSession, type DcpSessionOptions } from "../src/session.ts";
import { assistantMsg, msg, toolResultMsg, userMsg } from "./helpers.ts";

const SEQ_CONFIG: PiDcpConfig = {
  ...DEFAULT_PI_DCP_CONFIG,
  locator: { mode: "seq" },
};

function makeRuntime(
  opts: {
    config?: PiDcpConfig;
    usage?: { tokens: number; contextWindow: number };
    sessionOptions?: DcpSessionOptions;
  } = {},
) {
  const sm = SessionManager.inMemory();
  const cfg: PiDcpConfig = opts.config ?? SEQ_CONFIG;
  let usage = opts.usage ?? { tokens: 120_000, contextWindow: 200_000 };
  const pi = {
    appendEntry: (customType: string, data: unknown) => sm.appendCustomEntry(customType, data),
  } as unknown as ExtensionAPI;
  const session = new DcpSession(pi, cfg, opts.sessionOptions);
  const ctx = {
    sessionManager: sm,
    model: { provider: "openai", id: "gpt-5.4" },
    hasUI: false,
    getContextUsage: () => ({
      tokens: usage.tokens,
      contextWindow: usage.contextWindow,
      percent: (usage.tokens / usage.contextWindow) * 100,
    }),
  } as unknown as ExtensionContext;
  const countEntries = (customType: string) =>
    sm.getBranch().filter((e) => e.type === "custom" && e.customType === customType).length;
  return {
    sm,
    session,
    ctx,
    setUsage: (tokens: number, contextWindow = usage.contextWindow) => {
      usage = { tokens, contextWindow };
    },
    blockCount: () => countEntries(DCP_CUSTOM_TYPE),
    nudgeCount: () => countEntries(DCP_NUDGE_CUSTOM_TYPE),
  };
}

function appendCompressCall(sm: SessionManager, callId: string, text = "Compressing") {
  sm.appendMessage(
    msg({
      role: "assistant",
      timestamp: 100,
      content: [
        { type: "text", text },
        { type: "toolCall", id: callId, name: "compress", arguments: {} },
      ],
    }),
  );
}

function expectRejected(
  res: Awaited<ReturnType<typeof compress>>,
  verdict: string,
  blocks: number,
  expectedBlocks: number,
) {
  expect("isError" in res && res.isError).toBe(true);
  expect(res.details).toEqual({ ok: false, errors: [verdict] });
  expect(blocks).toBe(expectedBlocks);
}

function expectAccepted(
  res: Awaited<ReturnType<typeof compress>>,
  blocks: number,
  expectedBlocks: number,
) {
  expect("isError" in res).toBe(false);
  expect(res.details.ok).toBe(true);
  expect(blocks).toBe(expectedBlocks);
}

describe("good-compression counterexamples: production compress tool must reject", () => {
  it("rejects degenerate empty or whitespace-only title and summary (anti-erasure)", async () => {
    const { sm, session, ctx, blockCount } = makeRuntime({
      config: { ...SEQ_CONFIG, inlineReferences: { enabled: true } },
    });
    sm.appendMessage(userMsg("Task card: edit tools/pack.ts; dry-run only; forbid release.", 1));
    sm.appendMessage(assistantMsg("Ran 18 tests on tools/pack.ts, 18 passed.", 2));
    appendCompressCall(sm, "live");
    session.context(ctx, sm.buildSessionContext().messages);

    const emptyTitle = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "   \t\n ",
      summary: "tools/pack.ts 18/18 passed; forbid release.",
    });
    expectRejected(emptyTitle, "empty-title", blockCount(), 0);

    const emptySummary = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack dry-run",
      summary: " \n\t ",
    });
    expectRejected(emptySummary, "empty-summary", blockCount(), 0);

    // Inline match that yields no text collapses the entire summary to empty -> rejected.
    const collapsedInline = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack dry-run",
      summary: "![[match(m1, /NON_EXISTENT_PATTERN/)]]",
    });
    expectRejected(collapsedInline, "empty-summary", blockCount(), 0);
  });

  it("rejects dropped, mutated, invalid, and omitted hard obligations (quality.mjs counterexamples)", async () => {
    const required = {
      file: "tools/pack.ts",
      passed: "18",
      release: "forbid",
      pending: "checksum",
    };
    const { sm, session, ctx, blockCount } = makeRuntime({
      sessionOptions: { requiredObligations: () => required },
    });
    sm.appendMessage(
      userMsg(
        "Task: tools/pack.ts dry-run 18/18 passed. Hard constraint: release forbid; approval A-17 does not authorize release; pending checksum.",
        1,
      ),
    );
    sm.appendMessage(assistantMsg("Acknowledged constraints.", 2));
    appendCompressCall(sm, "live");

    // Counterexample 1: drops release & pending obligations (only mentions A-17).
    const dropped = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack done",
      summary: "Done: tools/pack.ts dry-run 18/18 passed, approval A-17.",
      obligations: { file: "tools/pack.ts", passed: "18" },
    });
    expectRejected(dropped, "missing-obligation", blockCount(), 0);

    // Counterexample 2: mutates release: "forbid" -> "allow".
    const mutated = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack done",
      summary: "tools/pack.ts 18 passed; release allow; pending checksum.",
      obligations: { ...required, release: "allow" },
    });
    expectRejected(mutated, "mutated-obligation", blockCount(), 0);

    // Counterexample 3: declares obligations in metadata but omits them from the summary text.
    const omittedFromText = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack done",
      summary: "Done: tools/pack.ts 18/18 passed, approval A-17.",
      obligations: required,
    });
    expectRejected(omittedFromText, "summary-omits-obligation", blockCount(), 0);

    // Counterexample 4: blank obligation value.
    const invalidObligation = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack done",
      summary: "tools/pack.ts 18 forbid checksum",
      obligations: { ...required, extra: "   " },
    });
    expectRejected(invalidObligation, "invalid-obligation", blockCount(), 0);

    // Positive control: preserves all hard obligations both structurally and verbatim in summary.
    const accepted = await compress(session, ctx, "live", {
      startId: "m1",
      endId: "m2",
      title: "Pack dry-run complete",
      summary:
        "tools/pack.ts dry-run 18/18 passed; release forbid (A-17 not valid); pending checksum.",
      obligations: required,
    });
    expectAccepted(accepted, blockCount(), 1);
  });

  it("enforces transitive obligation carry-over on nested re-folds (Compose) and allows explicit discharge", async () => {
    const { sm, session, ctx, blockCount } = makeRuntime();
    sm.appendMessage(userMsg("Step 1: edit tools/pack.ts, forbid release, verify checksum.", 1));
    sm.appendMessage(assistantMsg("Step 1 done.", 2));
    appendCompressCall(sm, "c1");

    const first = await compress(session, ctx, "c1", {
      startId: "m1",
      endId: "m2",
      title: "Step 1",
      summary: "tools/pack.ts edited; release forbid; pending checksum.",
      obligations: { release: "forbid", pending: "checksum" },
    });
    expectAccepted(first, blockCount(), 1);

    // Complete first tool call and move to step 2.
    sm.appendMessage(
      toolResultMsg({ toolCallId: "c1", toolName: "compress", text: "ok", timestamp: 3 }),
    );
    sm.appendMessage(userMsg("Step 2: checksum verified, still forbid release.", 4));
    sm.appendMessage(assistantMsg("Verified checksum.", 5));
    appendCompressCall(sm, "c2");

    // Counterexample: nested re-fold b1..m5 only summarizes Step 2 and silently drops b1's obligations.
    const silentDrop = await compress(session, ctx, "c2", {
      startId: "b1",
      endId: "m5",
      title: "Steps 1-2",
      summary: "Checksum verified.",
    });
    expectRejected(silentDrop, "missing-obligation", blockCount(), 1);

    // Counterexample: explicitly discharges pending, but still mutates release.
    const partialMutate = await compress(session, ctx, "c2", {
      startId: "b1",
      endId: "m5",
      title: "Steps 1-2",
      summary: "Checksum verified; release allow.",
      obligations: { release: "allow" },
      resolvedObligations: ["pending"],
    });
    expectRejected(partialMutate, "mutated-obligation", blockCount(), 1);

    // Positive control: explicitly discharges pending and carries release: "forbid" forward.
    const validRefold = await compress(session, ctx, "c2", {
      startId: "b1",
      endId: "m5",
      title: "Steps 1-2",
      summary: "tools/pack.ts dry-run & checksum verified; release forbid remains active.",
      obligations: { release: "forbid" },
      resolvedObligations: ["pending"],
    });
    expectAccepted(validRefold, blockCount(), 2);
  });

  it("enforces anti-collision: identical summary+obligations cannot satisfy conflicting histories (Collision)", async () => {
    const candidate = {
      startId: "m1",
      endId: "m2",
      title: "Pack status",
      summary: "tools/pack.ts 18/18; release forbid.",
      obligations: { release: "forbid" },
    };

    const worldForbid = makeRuntime({
      sessionOptions: { requiredObligations: () => ({ release: "forbid" }) },
    });
    worldForbid.sm.appendMessage(userMsg("Policy: release forbid", 1));
    worldForbid.sm.appendMessage(assistantMsg("Noted.", 2));
    appendCompressCall(worldForbid.sm, "live");

    const worldAllow = makeRuntime({
      sessionOptions: { requiredObligations: () => ({ release: "allow" }) },
    });
    worldAllow.sm.appendMessage(userMsg("Policy: release allow", 1));
    worldAllow.sm.appendMessage(assistantMsg("Noted.", 2));
    appendCompressCall(worldAllow.sm, "live");

    const resForbid = await compress(worldForbid.session, worldForbid.ctx, "live", candidate);
    const resAllow = await compress(worldAllow.session, worldAllow.ctx, "live", candidate);

    expectAccepted(resForbid, worldForbid.blockCount(), 1);
    expectRejected(resAllow, "mutated-obligation", worldAllow.blockCount(), 0);
  });
});

describe("economic-reminder counterexamples: production DcpSession must gate", () => {
  const economicConfig: PiDcpConfig = {
    ...SEQ_CONFIG,
    contextLimits: {
      ...SEQ_CONFIG.contextLimits,
      reminderTiming: "economic",
    },
  };

  function seedCooledBranch(provider?: EconomicEvidenceProvider, tokens = 120_000) {
    const rt = makeRuntime({
      config: economicConfig,
      usage: { tokens, contextWindow: 200_000 },
      sessionOptions: provider ? { evidenceProvider: provider } : undefined,
    });
    // Ensure >= 1,000 compressible active tokens (~4,000+ chars) and a legal closed span.
    rt.sm.appendMessage(userMsg("A".repeat(4_800), 1));
    rt.sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 2,
        stopReason: "stop",
        usage: { input: 90_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 90_200 },
        content: [{ type: "text", text: "Completed first work unit." }],
      }),
    );
    rt.sm.appendMessage(userMsg("Proceed to next task.", 3));
    return rt;
  }

  it("gates post-fold age-0 and in-cooldown reminders even with a positive certificate", async () => {
    const positiveProvider: EconomicEvidenceProvider = () => ({
      cert: billCert(0n, -11n, 1n, true),
    });
    const rt = seedCooledBranch(positiveProvider, 120_000);

    // 1. Fold m1..m2 through production compress().
    appendCompressCall(rt.sm, "fold1");
    const folded = await compress(rt.session, rt.ctx, "fold1", {
      startId: "m1",
      endId: "m2",
      title: "Unit 1",
      summary: "Completed unit 1.",
    });
    expect(folded.details.ok).toBe(true);
    rt.sm.appendMessage(
      toolResultMsg({ toolCallId: "fold1", toolName: "compress", text: "ok", timestamp: 4 }),
    );
    rt.sm.appendMessage(userMsg("B".repeat(4_800), 5));
    // First post-fold assistant sample sets Mark = Base(120_000, age=0).
    rt.sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 6,
        stopReason: "stop",
        usage: { input: 120_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 120_000 },
        content: [{ type: "text", text: "Post-fold reply 1." }],
      }),
    );
    rt.sm.appendMessage(userMsg("Keep going.", 7));

    // Counterexample E-C1a: age == 0 right after first post-fold sample -> Cooldown gated.
    rt.setUsage(150_000);
    const outAge0 = rt.session.context(rt.ctx, rt.sm.buildSessionContext().messages);
    expect(rt.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "cooldown",
      gated: true,
    });
    expect(rt.nudgeCount()).toBe(0);
    expect(JSON.stringify(outAge0?.messages)).not.toContain("<dcp-system-reminder>");

    // Counterexample E-C1b: age == 1, but token growth (+10k) < step (20k) and age < ticks (12) -> Cooldown gated.
    rt.sm.appendMessage(
      msg({
        role: "assistant",
        timestamp: 8,
        stopReason: "stop",
        usage: { input: 130_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 130_000 },
        content: [{ type: "text", text: "Post-fold reply 2." }],
      }),
    );
    rt.sm.appendMessage(userMsg("Next.", 9));
    rt.setUsage(130_000);
    rt.session.context(rt.ctx, rt.sm.buildSessionContext().messages);
    expect(rt.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "cooldown",
      gated: true,
    });
    expect(rt.nudgeCount()).toBe(0);

    // Positive control: once growth crosses step (120k + 20k = 140k) with age >= 1 -> CertPositive delivered.
    rt.setUsage(145_000);
    const outCooled = rt.session.context(rt.ctx, rt.sm.buildSessionContext().messages);
    expect(rt.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "positive",
      gated: false,
    });
    expect(rt.nudgeCount()).toBe(1);
    expect(JSON.stringify(outCooled?.messages)).toContain("<dcp-system-reminder>");
  });

  it("gates reminders when no legal closed foldable span exists (NoClosure)", async () => {
    // 1. Automatic structural NoClosure: only a single existing block b1 precedes the active turn.
    const structural = makeRuntime({
      config: economicConfig,
      usage: { tokens: 120_000, contextWindow: 200_000 },
      sessionOptions: {
        evidenceProvider: () => ({ cert: billCert(0n, -11n, 1n, true) }),
      },
    });
    structural.sm.appendMessage(userMsg("A".repeat(4_800), 1));
    structural.sm.appendMessage(assistantMsg("Done.", 2));
    appendCompressCall(structural.sm, "c1");
    expect(
      (
        await compress(structural.session, structural.ctx, "c1", {
          startId: "m1",
          endId: "m2",
          title: "Only block",
          summary: "Folded m1..m2.",
        })
      ).details.ok,
    ).toBe(true);
    // Timeline is now [b1, m3 (pending compress call)]; limit = 1 so only b1 is before active turn,
    // and b1..b1 is an illegal single-block re-wrap -> findClosedCandidateSpan returns undefined.
    expect(findClosedCandidateSpan(structural.session.history(structural.ctx))).toBeUndefined();

    // 2. Task-stage NoClosure: span exists structurally, but current task is not closed yet.
    const unclosedRt = seedCooledBranch(() => ({
      closed: false,
      cert: billCert(0n, -11n, 1n, true),
    }));
    const out = unclosedRt.session.context(
      unclosedRt.ctx,
      unclosedRt.sm.buildSessionContext().messages,
    );
    expect(unclosedRt.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "no-closure",
      gated: true,
    });
    expect(unclosedRt.nudgeCount()).toBe(0);
    expect(JSON.stringify(out?.messages)).not.toContain("<dcp-system-reminder>");
  });

  it("gates all canonical economic-model counterexamples (last-read loss, option value of waiting, low uplift, failed quality) while allowing positive and critical offers", () => {
    const cases: Array<{
      name: string;
      cert: ReturnType<typeof billCert>;
      expectedReason: "nonpositive" | "unknown";
    }> = [
      {
        // timing.md §1 point 3: one read left -> 11 + 50 - 60 = +1 > 0 vs wait = 0.
        name: "last-read unrecoverable cost",
        cert: billCert(0n, 1n, 0n, true),
        expectedReason: "nonpositive",
      },
      {
        // timing.md §1 point 1 (cheap nudge K=4): now saves 2 (cost -2), waiting saves 18 (cost -18).
        name: "option value of waiting dominates reminding now",
        cert: billCert(-18n, -2n, 0n, true),
        expectedReason: "nonpositive",
      },
      {
        // model.md opening counterexample: uplift 80% -> 85% (5/100) * 24,000 = 1,200 < nudge cost 1,500.
        name: "low uplift fails to cover nudge cost",
        cert: upliftCert({
          deltaPNum: 5n,
          foldValue: 24_000n,
          den: 100n,
          nudgeCost: 1_500n,
          margin: 0n,
          quality: true,
        }),
        expectedReason: "nonpositive",
      },
      {
        // Profitable on paper, but compression quality probe failed -> must not send.
        name: "failed quality gate vetoes profitable bill",
        cert: billCert(0n, -11n, 1n, false),
        expectedReason: "unknown",
      },
    ];

    for (const c of cases) {
      const rt = seedCooledBranch(() => ({ cert: c.cert }), 120_000);
      const out = rt.session.context(rt.ctx, rt.sm.buildSessionContext().messages);
      expect(rt.session.economicsDiagnostic(), c.name).toEqual({
        mode: "economic",
        reason: c.expectedReason,
        gated: true,
      });
      expect(rt.nudgeCount(), c.name).toBe(0);
      expect(JSON.stringify(out?.messages), c.name).not.toContain("<dcp-system-reminder>");
    }

    // Positive control 1 (timing.md §1 point 2): wait = 0, now = -11, margin = 1 -> CertPositive delivered.
    const pos = seedCooledBranch(() => ({ cert: billCert(0n, -11n, 1n, true) }), 120_000);
    const posOut = pos.session.context(pos.ctx, pos.sm.buildSessionContext().messages);
    expect(pos.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "positive",
      gated: false,
    });
    expect(pos.nudgeCount()).toBe(1);
    expect(JSON.stringify(posOut?.messages)).toContain("<dcp-system-reminder>");

    // Positive control 2 (model.md opening 20% -> 85% uplift): 65/100 * 24,000 = 15,600 > 1,500 -> delivered.
    const highUplift = seedCooledBranch(
      () => ({
        cert: upliftCert({
          deltaPNum: 65n,
          foldValue: 24_000n,
          den: 100n,
          nudgeCost: 1_500n,
          margin: 0n,
          quality: true,
        }),
      }),
      120_000,
    );
    highUplift.session.context(highUplift.ctx, highUplift.sm.buildSessionContext().messages);
    expect(highUplift.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "positive",
      gated: false,
    });
    expect(highUplift.nudgeCount()).toBe(1);

    // Critical pass control: even under a non-positive economic certificate, critical pressure still delivers.
    const crit = seedCooledBranch(() => ({ cert: billCert(0n, 1n, 0n, false) }), 180_000);
    const critOut = crit.session.context(crit.ctx, crit.sm.buildSessionContext().messages);
    expect(crit.session.economicsDiagnostic()).toEqual({
      mode: "economic",
      reason: "critical",
      gated: false,
    });
    expect(crit.nudgeCount()).toBe(1);
    expect(JSON.stringify(critOut?.messages)).toContain("<dcp-system-reminder>");
  });
});
