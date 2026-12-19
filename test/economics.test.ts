import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PI_DCP_CONFIG,
  loadPiDcpConfigWithWarnings,
  resolvePolicy,
} from "../src/config.ts";
import {
  READY_MARK,
  applyEconomicGate,
  findClosedCandidateSpan,
  parseReminderTiming,
  replayCooldownFacts,
  resolveCooldownStep,
  type EconomicEvidence,
} from "../src/economics.ts";
import {
  advanceMark,
  assessGate,
  compareCert,
  gateDelivery,
  gateTrigger,
  positiveBundle,
  runFacts,
  type EvidenceCert,
} from "../src/kernel.ts";
import { deliver } from "../src/projection.ts";
import {
  DcpSession,
  IDLE_WATERMARK,
  planContextProjection,
  type NudgeWatermark,
} from "../src/session.ts";
import { assistantMsg, toolResultMsg, userMsg } from "./helpers.ts";

const CERT: EvidenceCert = {
  valid: true,
  quality: true,
  waitLo: 12n,
  waitHi: 15n,
  nowLo: 5n,
  nowHi: 10n,
  margin: 1n,
};

function makeBranch() {
  const entries: SessionEntry[] = [];
  const push = (item: Record<string, unknown>) => {
    const id = `id${entries.length}`;
    entries.push({
      id,
      parentId: entries.at(-1)?.id ?? null,
      timestamp: new Date(0).toISOString(),
      ...item,
    } as SessionEntry);
    return id;
  };
  return { entries, push };
}

const msgEntry = (message: unknown) => ({ type: "message", message });
const customEntry = (kind: string, data: unknown) => ({
  type: "custom",
  customType: `pi-dcp:${kind}`,
  data,
});
const measuredAssistant = (input: number, stopReason = "stop") =>
  msgEntry({ ...assistantMsg("done"), stopReason, usage: { input, totalTokens: 0 } });

describe("economics verified kernel bindings", () => {
  it("verifies integer certificates including arbitrary-precision bigints and rejects invalid bounds", () => {
    expect(compareCert(CERT)).toBe("positive");
    expect(compareCert({ ...CERT, waitLo: 2n ** 80n, waitHi: 2n ** 80n })).toBe("positive");
    expect(compareCert({ ...CERT, waitLo: 11n, waitHi: 11n, nowLo: 10n })).toBe("nonpositive");
    for (const patch of [
      { valid: false },
      { quality: false },
      { waitLo: 11n },
      { waitHi: 11n },
      { nowLo: 11n },
      { margin: -1n },
    ]) {
      expect(compareCert({ ...CERT, ...patch } as EvidenceCert)).toBe("unknown");
    }
    expect(compareCert(null)).toBe("unknown");
    expect(compareCert(undefined)).toBe("unknown");
  });

  it("checks conservative multi-scenario weighted lower bounds via PositiveBundle", () => {
    expect(positiveBundle([3n, 7n], [20n, 10n], 129n)).toBe(true);
    expect(positiveBundle([3n, 7n], [20n, 10n], 130n)).toBe(false);
    expect(positiveBundle([1n], [-5n], 0n)).toBe(false);
    expect(positiveBundle([1n], [5n], -1n)).toBe(false);
    expect(positiveBundle([1n, 2n], [5n], 0n)).toBe(false);
  });

  it("replays cooldown anchor deterministically and preserves prefix associativity", () => {
    const facts = [
      { kind: "sample" as const, tokens: 80000 },
      { kind: "fold" as const },
      { kind: "sample" as const, tokens: 105000 },
      { kind: "sample" as const, tokens: 110000 },
      { kind: "sent" as const, tokens: 130000 },
      { kind: "sample" as const, tokens: 135000 },
    ];
    const full = runFacts(facts, READY_MARK);
    expect(full).toEqual({ kind: "base", tokens: 130000, age: 1 });
    for (let cut = 0; cut <= facts.length; cut++) {
      const left = runFacts(facts.slice(0, cut), READY_MARK);
      expect(runFacts(facts.slice(cut), left)).toEqual(full);
    }
  });

  it("enforces filter-only delivery invariants across economic and legacy modes", () => {
    const base = advanceMark(advanceMark(READY_MARK, { kind: "fold" }), {
      kind: "sample",
      tokens: 120000,
    });
    expect(base).toEqual({ kind: "base", tokens: 120000, age: 0 });

    const rCool = assessGate({
      mark: base,
      compatible: true,
      trigger: "soft",
      rawTokens: 150000,
      stepTokens: 25000,
      ticks: 12,
      closed: true,
      cert: CERT,
    });
    expect(rCool).toBe("cooldown");
    expect(gateTrigger("soft", rCool, true)).toBe("none");
    expect(gateTrigger("soft", rCool, false)).toBe("soft");
    expect(gateDelivery(false, true, "soft", rCool, true)).toBeUndefined();

    const rCrit = assessGate({
      mark: base,
      compatible: true,
      trigger: "critical",
      rawTokens: 210000,
      stepTokens: 25000,
      ticks: 12,
      closed: false,
      cert: null,
    });
    expect(rCrit).toBe("critical");
    expect(gateTrigger("critical", rCrit, true)).toBe("critical");
    const finish = gateDelivery(false, true, "critical", rCrit, true);
    expect(finish?.(false)).toBe(false);
    expect(finish?.(true)).toBe(true);
  });
});

describe("economics replay normalization and filter-only gate", () => {
  const policy = resolvePolicy(DEFAULT_PI_DCP_CONFIG, "test/model", 250000);
  const ev: EconomicEvidence = {
    step: 25000,
    ticks: 12,
    closed: true,
    span: ["m1", "m2"],
    cert: CERT,
  };

  function runPreview(
    entries: SessionEntry[],
    tokens: number,
    mode: "legacy" | "shadow" | "economic",
    evidence: EconomicEvidence | undefined,
    watermark: NudgeWatermark = IDLE_WATERMARK,
    overrideMark?: { mark?: typeof READY_MARK | { kind: "waiting" }; compatible?: boolean },
  ) {
    const replayed = replayCooldownFacts(entries);
    expect(replayed.ok).toBe(true);
    if (!replayed.ok) throw new Error(replayed.error);
    const { state, mark } = replayed;
    const input = state.orderedMessages.map((n) => n.message);
    const opts = {
      contextUsage: { tokens, contextWindow: 250000, percent: null },
      watermark,
      createdAt: 1,
    };
    const baseline = planContextProjection(input, state, policy, opts);
    const gated = applyEconomicGate(baseline, state, {
      mode,
      mark: overrideMark ? overrideMark.mark : mark,
      compatible: overrideMark?.compatible ?? true,
      stepTokens: resolveCooldownStep(policy.pressure, 250000),
      ticks: policy.pressure.iterationNudgeThreshold,
      evidence,
    });
    return { baseline, ...gated };
  }

  it("keeps shadow mode wire-identical to legacy and gates only non-critical nudges in economic mode", () => {
    const b = makeBranch();
    b.push(msgEntry(userMsg("completed ".repeat(700))));
    b.push(measuredAssistant(90000));
    b.push(msgEntry(userMsg("next ".repeat(1100))));

    const shadow = runPreview(b.entries, 120000, "shadow", { ...ev, cert: null });
    expect(shadow.reason).toBe("unknown");
    expect(shadow.gated).toBe(false);
    expect(shadow.plan.pendingNudge).toEqual(shadow.baseline.pendingNudge);

    const econBlocked = runPreview(b.entries, 120000, "economic", { ...ev, cert: null });
    expect(econBlocked.reason).toBe("unknown");
    expect(econBlocked.gated).toBe(true);
    expect(econBlocked.plan.pendingNudge).toBeUndefined();
    expect(econBlocked.plan.finish).toBeUndefined();
    expect(econBlocked.plan.messages).toEqual(econBlocked.baseline.messages);

    const econAllowed = runPreview(b.entries, 120000, "economic", ev);
    expect(econAllowed.reason).toBe("positive");
    expect(econAllowed.gated).toBe(false);
    expect(econAllowed.plan.pendingNudge?.trigger).toBe("soft");

    const econCritical = runPreview(b.entries, 210000, "economic", {
      ...ev,
      closed: false,
      cert: null,
    });
    expect(econCritical.reason).toBe("critical");
    expect(econCritical.gated).toBe(false);
    expect(econCritical.plan.pendingNudge?.trigger).toBe("critical");

    const fallback = runPreview(
      b.entries,
      120000,
      "economic",
      { ...ev, cert: null },
      IDLE_WATERMARK,
      {
        mark: { kind: "waiting" },
        compatible: true,
      },
    );
    expect(fallback.reason).toBe("incompatible");
    expect(fallback.gated).toBe(false);
    expect(fallback.plan.pendingNudge?.trigger).toBe("soft");
  });

  it("rejects compaction, model-switch, broken chains, and sent-before-fresh logs during replay", () => {
    const b = makeBranch();
    b.push({ type: "model_change", provider: "a", modelId: "m1" });
    b.push(msgEntry(userMsg("hello")));
    b.push(measuredAssistant(50000));
    expect(replayCooldownFacts(b.entries).ok).toBe(true);

    const switched = makeBranch();
    switched.push({ type: "model_change", provider: "a", modelId: "m1" });
    switched.push({ type: "model_change", provider: "b", modelId: "m2" });
    const rSwitch = replayCooldownFacts(switched.entries);
    expect(rSwitch.ok).toBe(false);
    if (!rSwitch.ok) expect(rSwitch.error).toBe("model-switch");

    const compacted = makeBranch();
    compacted.push({
      type: "compaction",
      summary: "x",
      firstKeptEntryId: "none",
      tokensBefore: 10,
    });
    const rCompact = replayCooldownFacts(compacted.entries);
    expect(rCompact.ok).toBe(false);
    if (!rCompact.ok) expect(rCompact.error).toBe("compaction");

    const foldBranch = makeBranch();
    const m1 = foldBranch.push(msgEntry(userMsg("completed ".repeat(700))));
    const m2 = foldBranch.push(measuredAssistant(90000));
    foldBranch.push(msgEntry(userMsg("next ".repeat(1100))));
    const initial = runPreview(foldBranch.entries, 120000, "economic", ev).plan.pendingNudge!;
    foldBranch.push(
      customEntry("block", {
        version: 1,
        blockId: "f",
        title: "done",
        summary: "old work",
        priority: 1,
        depth: 0,
        children: [m1, m2].map((id) => ({ kind: "message", id })),
        coveredMessageCount: 2,
        estimatedSavedChars: 1,
        createdAt: 1,
      }),
    );
    foldBranch.push(customEntry("nudge", initial));
    const rEarly = replayCooldownFacts(foldBranch.entries);
    expect(rEarly.ok).toBe(false);
    if (!rEarly.ok) expect(rEarly.error).toBe("sent-before-fresh");
  });

  it("parses and warns on invalid reminderTiming config while preserving legacy default", () => {
    expect(parseReminderTiming(undefined)).toEqual({ mode: "legacy" });
    expect(parseReminderTiming("shadow")).toEqual({ mode: "shadow" });
    expect(parseReminderTiming("economic")).toEqual({ mode: "economic" });
    expect(parseReminderTiming("bogus").warning).toBeTruthy();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-econ-"));
    try {
      const cfgPath = path.join(dir, "pi-dcp.json");
      fs.writeFileSync(cfgPath, JSON.stringify({ contextLimits: { reminderTiming: "invalid" } }));
      const { config, warnings } = loadPiDcpConfigWithWarnings({ globalConfigPath: cfgPath });
      expect(config.contextLimits.reminderTiming).toBe("legacy");
      expect(warnings.some((w) => w.includes("reminderTiming"))).toBe(true);

      fs.writeFileSync(cfgPath, JSON.stringify({ contextLimits: { reminderTiming: "shadow" } }));
      const valid = loadPiDcpConfigWithWarnings({ globalConfigPath: cfgPath });
      expect(valid.config.contextLimits.reminderTiming).toBe("shadow");
      expect(valid.warnings).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wires shadow and economic modes through DcpSession without changing shadow behavior", () => {
    const runMode = (mode: "legacy" | "shadow" | "economic", tokens: number) => {
      const sm = SessionManager.inMemory();
      sm.appendMessage(userMsg("completed ".repeat(700)));
      sm.appendMessage({
        ...assistantMsg("done"),
        stopReason: "stop",
        usage: { input: 90000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 90100 },
      } as never);
      sm.appendMessage(userMsg("next ".repeat(1100)));

      const appended: Array<{ type: string; data: unknown }> = [];
      const pi = {
        appendEntry: (type: string, data: unknown) => {
          appended.push({ type, data });
          sm.appendCustomEntry(type, data);
        },
        getActiveTools: () => ["compress"],
      } as unknown as ExtensionAPI;
      const session = new DcpSession(pi, {
        ...DEFAULT_PI_DCP_CONFIG,
        contextLimits: { ...DEFAULT_PI_DCP_CONFIG.contextLimits, reminderTiming: mode },
      });
      const ctx = {
        sessionManager: sm,
        model: { provider: "test", id: "model" },
        getContextUsage: () => ({
          tokens,
          contextWindow: 250000,
          percent: (tokens / 250000) * 100,
        }),
        hasUI: false,
      } as unknown as ExtensionContext;
      const input = sm.buildSessionContext().messages;
      const out = session.context(ctx, input);
      return { out, appended };
    };

    // Shadow mode is wire-identical to legacy (modulo Date.now() timestamp on the delivered reminder)
    const stripTs = (msgs: unknown[] | undefined) =>
      msgs?.map((m) => ({ ...(m as Record<string, unknown>), timestamp: 0 }));
    const legacySoft = runMode("legacy", 120000);
    const shadowSoft = runMode("shadow", 120000);
    expect(shadowSoft.appended.length).toBe(1);
    expect(legacySoft.appended.length).toBe(1);
    expect(stripTs(shadowSoft.out?.messages)).toEqual(stripTs(legacySoft.out?.messages));

    // Economic mode without offline certificate suppresses soft nudge
    const econSoft = runMode("economic", 120000);
    expect(econSoft.appended.length).toBe(0);
    expect(JSON.stringify(econSoft.out?.messages)).not.toContain("<dcp-system-reminder>");

    // Critical ceiling still fires even without certificate
    const econCrit = runMode("economic", 210000);
    expect(econCrit.appended.length).toBe(1);
    expect(JSON.stringify(econCrit.out?.messages)).toContain("Context budget exceeded");
  });

  it("handles toolCall/toolResult boundary and write failure retry identically under economic mode", () => {
    const b = makeBranch();
    b.push(msgEntry(userMsg("completed ".repeat(700))));
    b.push(measuredAssistant(90000));
    b.push(
      msgEntry({
        ...assistantMsg(""),
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }],
      }),
    );
    b.push(msgEntry(toolResultMsg({ toolCallId: "c1", toolName: "read", text: "ok" })));
    const first = runPreview(b.entries, 120000, "economic", ev);
    expect(first.plan.pendingNudge?.trigger).toBe("soft");
    expect(first.plan.finish?.(false)).toBe(false);
    const msgs = structuredClone(first.plan.messages);
    expect(first.plan.finish?.(true)).toBe(true);
    deliver(msgs, first.plan.pendingNudge!);
    expect(JSON.stringify(msgs)).toContain("<dcp-system-reminder>");
  });

  it("rejects invalid numeric inputs in advanceMark and runFacts", () => {
    expect(() => advanceMark({ kind: "base", tokens: -1, age: 0 }, { kind: "fold" })).toThrow(
      RangeError,
    );
    expect(() => advanceMark(READY_MARK, { kind: "sample", tokens: Number.NaN })).toThrow(
      RangeError,
    );
    expect(() =>
      runFacts([{ kind: "sent", tokens: Number.MAX_SAFE_INTEGER + 1 }], READY_MARK),
    ).toThrow(RangeError);
  });

  it("hardens replay against mid-history model_change, mismatched existingState, and malformed usage/block/conflict/layout entries", () => {
    // Mid-history model_change after messages without initial model_change -> model-switch
    const midSwitch = makeBranch();
    midSwitch.push(msgEntry(userMsg("hello")));
    midSwitch.push(measuredAssistant(90000));
    midSwitch.push({ type: "model_change", provider: "b", modelId: "m2" });
    midSwitch.push(measuredAssistant(120000));
    const rMid = replayCooldownFacts(midSwitch.entries);
    expect(rMid.ok).toBe(false);
    if (!rMid.ok) expect(rMid.error).toBe("model-switch");

    // Repeated identical model_change -> allowed
    const sameModel = makeBranch();
    sameModel.push({ type: "model_change", provider: "a", modelId: "m1" });
    sameModel.push(msgEntry(userMsg("hello")));
    sameModel.push({ type: "model_change", provider: "a", modelId: "m1" });
    sameModel.push(measuredAssistant(50000));
    expect(replayCooldownFacts(sameModel.entries).ok).toBe(true);

    // Mismatched existingState is safely rebuilt instead of trusted
    const other = makeBranch();
    other.push(msgEntry(userMsg("other")));
    const otherRes = replayCooldownFacts(other.entries);
    expect(otherRes.ok).toBe(true);
    if (otherRes.ok) {
      const rebuilt = replayCooldownFacts(sameModel.entries, otherRes.state);
      expect(rebuilt.ok).toBe(true);
      if (rebuilt.ok) expect(rebuilt.state.branchEntryCount).toBe(sameModel.entries.length);
    }

    // Negative usage -> usage error
    const badUsage = makeBranch();
    badUsage.push(msgEntry(userMsg("hi")));
    badUsage.push(
      msgEntry({
        ...assistantMsg("bad"),
        stopReason: "stop",
        usage: { input: -5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      }),
    );
    const rUsage = replayCooldownFacts(badUsage.entries);
    expect(rUsage.ok).toBe(false);
    if (!rUsage.ok) expect(rUsage.error).toBe("usage");

    // Unaccepted/corrupt block -> block error
    const badBlock = makeBranch();
    badBlock.push(msgEntry(userMsg("hi")));
    badBlock.push(customEntry("block", { version: 1, blockId: "bad" }));
    const rBlock = replayCooldownFacts(badBlock.entries);
    expect(rBlock.ok).toBe(false);
    if (!rBlock.ok) expect(rBlock.error).toBe("block");

    // Non-contiguous block -> layout error
    const nonContig = makeBranch();
    const u1 = nonContig.push(msgEntry(userMsg("a")));
    nonContig.push(msgEntry(userMsg("b")));
    const u3 = nonContig.push(msgEntry(userMsg("c")));
    nonContig.push(
      customEntry("block", {
        version: 1,
        blockId: "gap",
        title: "gap",
        summary: "gap",
        priority: 3,
        depth: 0,
        children: [
          { kind: "message", id: u1 },
          { kind: "message", id: u3 },
        ],
        coveredMessageCount: 2,
        estimatedSavedChars: 1,
        createdAt: 1,
      }),
    );
    const rLayout = replayCooldownFacts(nonContig.entries);
    expect(rLayout.ok).toBe(false);
    if (!rLayout.ok) expect(rLayout.error).toBe("layout");

    // Conflicting nudges for the same afterEntryId -> conflict error
    const conflict = makeBranch();
    conflict.push(msgEntry(userMsg("completed ".repeat(700))));
    conflict.push(measuredAssistant(90000));
    conflict.push(msgEntry(userMsg("next ".repeat(1100))));
    const baseNudge = runPreview(conflict.entries, 120000, "economic", ev).plan.pendingNudge!;
    conflict.push(customEntry("nudge", baseNudge));
    conflict.push(
      customEntry("nudge", {
        ...baseNudge,
        requestKey: `${baseNudge.requestKey}:alt`,
        createdAt: baseNudge.createdAt + 1,
      }),
    );
    const rConflict = replayCooldownFacts(conflict.entries);
    expect(rConflict.ok).toBe(false);
    if (!rConflict.ok) expect(rConflict.error).toBe("conflict");
  });

  it("computes resolveCooldownStep across token, percent, and missing-window configurations", () => {
    expect(resolveCooldownStep({ nudgeStepTokens: 25000, nudgeStepPercent: 10 }, 200000)).toBe(
      20000,
    );
    expect(resolveCooldownStep({ nudgeStepTokens: 25000, nudgeStepPercent: 10 }, 400000)).toBe(
      25000,
    );
    expect(resolveCooldownStep({ nudgeStepTokens: 25000, nudgeStepPercent: null }, 200000)).toBe(
      25000,
    );
    expect(resolveCooldownStep({ nudgeStepTokens: null, nudgeStepPercent: 10 }, 200000)).toBe(
      20000,
    );
    expect(resolveCooldownStep({ nudgeStepTokens: null, nudgeStepPercent: 10 }, null)).toBe(0);
    expect(resolveCooldownStep({ nudgeStepTokens: null, nudgeStepPercent: null }, 200000)).toBe(0);
  });

  it("matches gateDelivery with gateTrigger across seen, safe, economic, and write outcomes", () => {
    const triggers = ["none", "soft", "iteration", "critical"] as const;
    const reasons = [
      "no-offer",
      "incompatible",
      "critical",
      "cooldown",
      "no-closure",
      "positive",
      "nonpositive",
      "unknown",
    ] as const;
    for (const seen of [false, true]) {
      for (const safe of [false, true]) {
        for (const economic of [false, true]) {
          for (const trigger of triggers) {
            for (const reason of reasons) {
              const effective = gateTrigger(trigger, reason, economic);
              const finish = gateDelivery(seen, safe, trigger, reason, economic);
              const expectedOffer = !seen && safe && effective !== "none";
              expect(!!finish).toBe(expectedOffer);
              if (finish) {
                expect(finish(false)).toBe(false);
                expect(finish(true)).toBe(true);
              }
            }
          }
        }
      }
    }
  });

  it("checks zero-injection span addressability in findClosedCandidateSpan", () => {
    // Only silent toolCall-only assistant + empty toolResult before an active compress call:
    // no addressable non-active span in line-prefix, whereas seq can address m1..m2 directly.
    const silentOnly = makeBranch();
    silentOnly.push(
      msgEntry({
        ...assistantMsg(""),
        content: [
          { type: "toolCall", id: "tc_silent_1", name: "read", arguments: { path: "a.ts" } },
        ],
      }),
    );
    silentOnly.push(
      msgEntry(toolResultMsg({ toolCallId: "tc_silent_1", toolName: "read", text: "   " })),
    );
    silentOnly.push(
      msgEntry({
        ...assistantMsg(""),
        content: [{ type: "toolCall", id: "cmp_active_1", name: "compress", arguments: {} }],
      }),
    );
    const silentReplay = replayCooldownFacts(silentOnly.entries);
    expect(silentReplay.ok).toBe(true);
    if (!silentReplay.ok) throw new Error(silentReplay.error);
    expect(findClosedCandidateSpan(silentReplay.state, { locatorMode: "seq" })).toEqual([
      "m1",
      "m2",
    ]);
    expect(
      findClosedCandidateSpan(silentReplay.state, { locatorMode: "line-prefix" }),
    ).toBeUndefined();

    // Silent toolCall-only assistant paired with a locatable toolResult IS addressable via silent-start auto-closure
    const autoCloseable = makeBranch();
    autoCloseable.push(
      msgEntry({
        ...assistantMsg(""),
        content: [{ type: "toolCall", id: "tc_ok_1", name: "read", arguments: { path: "a.ts" } }],
      }),
    );
    autoCloseable.push(
      msgEntry(
        toolResultMsg({
          toolCallId: "tc_ok_1",
          toolName: "read",
          text: "Read output: config.json loaded cleanly",
        }),
      ),
    );
    autoCloseable.push(
      msgEntry({
        ...assistantMsg(""),
        content: [{ type: "toolCall", id: "cmp_active_2", name: "compress", arguments: {} }],
      }),
    );
    const okReplay = replayCooldownFacts(autoCloseable.entries);
    expect(okReplay.ok).toBe(true);
    if (!okReplay.ok) throw new Error(okReplay.error);
    expect(findClosedCandidateSpan(okReplay.state, { locatorMode: "line-prefix" })).toEqual([
      "m1",
      "m2",
    ]);
  });
});
