import { createRequire } from "node:module";
import type { PressureTriggerKind } from "./config.ts";
import type { BranchMessageNode, Span, TimelineSlot } from "./history.ts";

// Only this adapter knows the compiler ABI. Positions are array indices, never aliases.
const {
  BigNumber,
  D,
  Root,
  State,
  Event,
  Tuple,
  Seq,
  Trigger,
  Mark,
  Fact,
  Cert,
  GateReason,
  Obligation,
} = createRequire(import.meta.url)("../build/core.cjs");
const nat = (x: number) => new BigNumber(x);
const big = (x: bigint) => new BigNumber(x.toString());
const dafnyStr = (s: string) => Seq.UnicodeFromString(s);
const triggers = {
  none: Trigger.create_Quiet(),
  soft: Trigger.create_Soft(),
  iteration: Trigger.create_Iteration(),
  critical: Trigger.create_Critical(),
};
const reasonToKernel = {
  "no-offer": GateReason.create_NoOffer(),
  incompatible: GateReason.create_Incompatible(),
  critical: GateReason.create_CriticalPass(),
  cooldown: GateReason.create_Cooldown(),
  "no-closure": GateReason.create_NoClosure(),
  positive: GateReason.create_CertPositive(),
  nonpositive: GateReason.create_CertNonPositive(),
  unknown: GateReason.create_CertUnknown(),
};
const INVALID_CERT = Cert.create_Cert(
  false,
  false,
  new BigNumber(0),
  new BigNumber(0),
  new BigNumber(0),
  new BigNumber(0),
  new BigNumber(0),
);

export type Edge = [BranchMessageNode, BranchMessageNode];

export function checkpoint(
  slots: TimelineSlot[],
  messages: BranchMessageNode[],
  revision: number,
  edges: Edge[],
) {
  const roots = Seq.from(slots, (s: TimelineSlot) =>
    Root.create_Root(nat(s.end), nat(s.kind === "message" ? 0 : Number(s.alias.slice(1)))),
  );
  const s = State.create_State(nat(revision), roots);
  if (
    !D.Checkpoint(
      s,
      Seq.from(messages, (m: BranchMessageNode) => nat(m.slotIndex)),
    )
  )
    return;
  const pairs = Seq.from(edges, ([a, b]: Edge) => Tuple.of(nat(a.start), nat(b.start)));
  const fold = (first: number, stop: number, limit: number) =>
    Event.create_Fold(s.dtor_rev, nat(first), nat(stop), D.Cut(s, nat(limit)), pairs);
  return {
    revision,
    current: (now?: { revision: number }): boolean =>
      !!now && D.Current(s.dtor_rev, nat(now.revision)),
    authorize(
      first: number,
      stop: number,
      limit: number,
    ): { span: Span; slots: TimelineSlot[] } | undefined {
      const t = D.Select(s, fold(first, stop, limit), slots);
      if (t.is_Granted) {
        return {
          span: { start: Number(t.dtor_coverage.dtor_lo), end: Number(t.dtor_coverage.dtor_hi) },
          slots: t.dtor_children,
        };
      }
    },
    absorb(first: number, requested: number, stop: number, limit: number): boolean {
      const witnesses = new Map(edges.map(([, r], i) => [r.slotIndex, i]));
      const idx = Seq.from(slots.slice(requested, stop), (x: TimelineSlot) =>
        nat(witnesses.get(x.slotIndex) ?? edges.length),
      );
      return D.Absorb(s, fold(first, stop, limit), nat(requested), idx);
    },
    project(
      positions: number[],
      system: boolean[],
    ): (TimelineSlot | "pass" | "hide")[] | undefined {
      const pos = Seq.from(positions, nat);
      if (!D.Aligned(s, pos, nat(system.length))) return;
      return D.Project(s, pos, system).map(
        (a: { is_Pass: boolean; is_Hide: boolean; dtor_slot: unknown }) =>
          a.is_Pass ? "pass" : a.is_Hide ? "hide" : slots[Number(a.dtor_slot)],
      );
    },
  };
}

export function recall<T>(
  messages: T[],
  { start, end, count }: Span & { count: number },
  belongs: (item: T) => boolean,
): T[] {
  if (!count) return [];
  const [a, b] = [nat(start), nat(end)];
  const items: T[] = D.Slice(messages, a, b);
  return D.Dense(a, b, nat(count)) ? items : items.filter(belongs);
}

export function readable<T extends { kind: string; id: string; editId?: string }>(
  block: boolean,
  id: string,
  edit: string | undefined,
  vis: T | undefined,
): T | undefined {
  if (!vis) return;
  const r = D.Resolve(block, id, edit ?? "", vis.kind === "block", vis.id, vis.editId ?? "", vis);
  if (r.is_Visible) return r.dtor_body;
}

export const prunable = (later: number, recent: number, protectedTool: boolean): boolean =>
  D.Prunable(nat(later), nat(recent), protectedTool);

export const due = (steps: number, last: number | null, threshold: number): boolean =>
  D.Due(nat(steps), nat(last ?? 0), nat(threshold));

export function decide(
  yielding: boolean,
  critical: boolean,
  soft: boolean,
  armed: boolean,
  grew: boolean,
  isDue: boolean,
): PressureTriggerKind {
  const t = D.Decide(yielding, critical, soft, armed, grew, isDue);
  return t.is_Quiet ? "none" : t.is_Critical ? "critical" : t.is_Iteration ? "iteration" : "soft";
}

export function delivery(seen: boolean, safe: boolean, kind: PressureTriggerKind) {
  const trigger = triggers[kind];
  if (D.Offer(seen, safe, trigger))
    return (written: boolean): boolean => D.Finish(seen, safe, trigger, written).dtor_emit;
}

export type CooldownMark =
  | { readonly kind: "ready" }
  | { readonly kind: "waiting" }
  | { readonly kind: "base"; readonly tokens: number; readonly age: number };

export type CooldownFact =
  | { readonly kind: "fold" }
  | { readonly kind: "sample"; readonly tokens: number }
  | { readonly kind: "sent"; readonly tokens: number };

export interface EvidenceCert {
  readonly valid: boolean;
  readonly quality: boolean;
  readonly waitLo: bigint;
  readonly waitHi: bigint;
  readonly nowLo: bigint;
  readonly nowHi: bigint;
  readonly margin: bigint;
}

export type CertVerdict = "positive" | "nonpositive" | "unknown";

export type GateReasonKind =
  | "no-offer"
  | "incompatible"
  | "critical"
  | "cooldown"
  | "no-closure"
  | "positive"
  | "nonpositive"
  | "unknown";

const isSafeNat = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function assertSafeNat(n: number, label: string): number {
  if (!isSafeNat(n)) throw new RangeError(`${label} must be a non-negative safe integer`);
  return n;
}

function toKernelMark(m: CooldownMark) {
  if (m.kind === "ready") return Mark.create_Ready();
  if (m.kind === "waiting") return Mark.create_Waiting();
  return Mark.create_Base(
    nat(assertSafeNat(m.tokens, "mark.tokens")),
    nat(assertSafeNat(m.age, "mark.age")),
  );
}

function fromKernelMark(m: {
  is_Ready: boolean;
  is_Waiting: boolean;
  dtor_tokens: unknown;
  dtor_age: unknown;
}): CooldownMark {
  if (m.is_Ready) return { kind: "ready" };
  if (m.is_Waiting) return { kind: "waiting" };
  const tokens = Number(m.dtor_tokens);
  const age = Number(m.dtor_age);
  if (!isSafeNat(tokens) || !isSafeNat(age)) {
    throw new RangeError("kernel mark fields exceed safe integer range");
  }
  return { kind: "base", tokens, age };
}

function toKernelFact(f: CooldownFact) {
  if (f.kind === "fold") return Fact.create_Folded();
  if (f.kind === "sample") return Fact.create_Sample(nat(assertSafeNat(f.tokens, "fact.tokens")));
  return Fact.create_Sent(nat(assertSafeNat(f.tokens, "fact.tokens")));
}

function toKernelCert(c: EvidenceCert | null | undefined) {
  if (!c || typeof c !== "object") return INVALID_CERT;
  const { valid, quality, waitLo, waitHi, nowLo, nowHi, margin } = c;
  if (
    typeof valid !== "boolean" ||
    typeof quality !== "boolean" ||
    typeof waitLo !== "bigint" ||
    typeof waitHi !== "bigint" ||
    typeof nowLo !== "bigint" ||
    typeof nowHi !== "bigint" ||
    typeof margin !== "bigint" ||
    margin < 0n
  ) {
    return INVALID_CERT;
  }
  return Cert.create_Cert(
    valid,
    quality,
    big(waitLo),
    big(waitHi),
    big(nowLo),
    big(nowHi),
    big(margin),
  );
}

function fromKernelReason(r: {
  is_NoOffer: boolean;
  is_Incompatible: boolean;
  is_CriticalPass: boolean;
  is_Cooldown: boolean;
  is_NoClosure: boolean;
  is_CertPositive: boolean;
  is_CertNonPositive: boolean;
}): GateReasonKind {
  if (r.is_NoOffer) return "no-offer";
  if (r.is_Incompatible) return "incompatible";
  if (r.is_CriticalPass) return "critical";
  if (r.is_Cooldown) return "cooldown";
  if (r.is_NoClosure) return "no-closure";
  if (r.is_CertPositive) return "positive";
  if (r.is_CertNonPositive) return "nonpositive";
  return "unknown";
}

function fromKernelTrigger(t: {
  is_Quiet: boolean;
  is_Critical: boolean;
  is_Iteration: boolean;
}): PressureTriggerKind {
  return t.is_Quiet ? "none" : t.is_Critical ? "critical" : t.is_Iteration ? "iteration" : "soft";
}

export function advanceMark(mark: CooldownMark, fact: CooldownFact): CooldownMark {
  return fromKernelMark(D.Advance(toKernelMark(mark), toKernelFact(fact)));
}

export function runFacts(
  facts: readonly CooldownFact[],
  start: CooldownMark = { kind: "ready" },
): CooldownMark {
  return fromKernelMark(D.RunFacts(toKernelMark(start), Seq.from(facts, toKernelFact)));
}

export function compareCert(cert: EvidenceCert | null | undefined): CertVerdict {
  const v = D.Compare(toKernelCert(cert));
  return v.is_Positive ? "positive" : v.is_NonPositive ? "nonpositive" : "unknown";
}

export function positiveBundle(
  weights: readonly bigint[],
  lowers: readonly bigint[],
  margin: bigint,
): boolean {
  if (
    weights.length !== lowers.length ||
    typeof margin !== "bigint" ||
    margin < 0n ||
    !weights.every((w) => typeof w === "bigint" && w >= 0n) ||
    !lowers.every((l) => typeof l === "bigint")
  ) {
    return false;
  }
  return D.PositiveBundle(Seq.from(weights, big), Seq.from(lowers, big), big(margin));
}

export function assessGate(input: {
  mark?: CooldownMark;
  compatible: boolean;
  trigger: PressureTriggerKind;
  rawTokens: number;
  stepTokens: number;
  ticks: number;
  closed: boolean;
  cert?: EvidenceCert | null;
}): GateReasonKind {
  const validMark =
    input.mark?.kind === "ready" ||
    input.mark?.kind === "waiting" ||
    (input.mark?.kind === "base" && isSafeNat(input.mark.tokens) && isSafeNat(input.mark.age));
  const compatible = input.compatible && validMark;
  const mark = validMark ? toKernelMark(input.mark!) : Mark.create_Waiting();
  const rawValid = isSafeNat(input.rawTokens);
  const stepValid = isSafeNat(input.stepTokens);
  const ticksValid = isSafeNat(input.ticks);
  return fromKernelReason(
    D.Assess(
      mark,
      compatible,
      triggers[input.trigger],
      nat(rawValid ? input.rawTokens : 0),
      nat(rawValid && stepValid ? input.stepTokens : 0),
      nat(rawValid && ticksValid ? input.ticks : 0),
      input.closed,
      toKernelCert(input.cert),
    ),
  );
}

export function gateTrigger(
  trigger: PressureTriggerKind,
  reason: GateReasonKind,
  economic: boolean,
): PressureTriggerKind {
  return fromKernelTrigger(D.GateTrigger(triggers[trigger], reasonToKernel[reason], economic));
}

export function gateDelivery(
  seen: boolean,
  safe: boolean,
  kind: PressureTriggerKind,
  reason: GateReasonKind,
  economic: boolean,
) {
  const trigger = triggers[kind];
  const kernelReason = reasonToKernel[reason];
  if (D.GateOffer(seen, safe, trigger, kernelReason, economic)) {
    return (written: boolean): boolean =>
      D.GateFinish(seen, safe, trigger, kernelReason, economic, written).dtor_emit;
  }
}

function fromKernelCert(c: {
  dtor_valid: boolean;
  dtor_quality: boolean;
  dtor_waitLo: { toFixed(): string };
  dtor_waitHi: { toFixed(): string };
  dtor_nowLo: { toFixed(): string };
  dtor_nowHi: { toFixed(): string };
  dtor_margin: { toFixed(): string };
}): EvidenceCert {
  return {
    valid: c.dtor_valid,
    quality: c.dtor_quality,
    waitLo: BigInt(c.dtor_waitLo.toFixed()),
    waitHi: BigInt(c.dtor_waitHi.toFixed()),
    nowLo: BigInt(c.dtor_nowLo.toFixed()),
    nowHi: BigInt(c.dtor_nowHi.toFixed()),
    margin: BigInt(c.dtor_margin.toFixed()),
  };
}

export function billCert(
  waitCost: bigint,
  nowCost: bigint,
  margin: bigint = 0n,
  quality: boolean = true,
): EvidenceCert {
  if (margin < 0n) {
    return {
      valid: false,
      quality: false,
      waitLo: 0n,
      waitHi: 0n,
      nowLo: 0n,
      nowHi: 0n,
      margin: 0n,
    };
  }
  return fromKernelCert(D.BillCert(big(waitCost), big(nowCost), big(margin), quality));
}

export function upliftCert(input: {
  deltaPNum: bigint;
  foldValue: bigint;
  den: bigint;
  nudgeCost: bigint;
  margin?: bigint;
  quality?: boolean;
}): EvidenceCert {
  const margin = input.margin ?? 0n;
  if (input.den < 0n || margin < 0n) {
    return {
      valid: false,
      quality: false,
      waitLo: 0n,
      waitHi: 0n,
      nowLo: 0n,
      nowHi: 0n,
      margin: 0n,
    };
  }
  return fromKernelCert(
    D.UpliftCert(
      big(input.deltaPNum),
      big(input.foldValue),
      big(input.den),
      big(input.nudgeCost),
      big(margin),
      input.quality ?? true,
    ),
  );
}

export interface ObligationEntry {
  readonly key: string;
  readonly value: string;
}

export type CompressionVerdictKind =
  | "accepted"
  | "empty-title"
  | "empty-summary"
  | "invalid-obligation"
  | "duplicate-obligation"
  | "missing-obligation"
  | "mutated-obligation"
  | "summary-omits-obligation";

function toKernelObligation(entry: ObligationEntry) {
  return Obligation.create_Obligation(dafnyStr(entry.key), dafnyStr(entry.value));
}

export function validateCompression(input: {
  title: string;
  summary: string;
  required?: readonly ObligationEntry[];
  declared?: readonly ObligationEntry[];
}): CompressionVerdictKind {
  const v = D.ValidateCompression(
    dafnyStr(input.title),
    dafnyStr(input.summary),
    Seq.from(input.required ?? [], toKernelObligation),
    Seq.from(input.declared ?? [], toKernelObligation),
  );
  if (v.is_CompressionAccepted) return "accepted";
  if (v.is_EmptyTitle) return "empty-title";
  if (v.is_EmptySummary) return "empty-summary";
  if (v.is_InvalidObligation) return "invalid-obligation";
  if (v.is_DuplicateObligation) return "duplicate-obligation";
  if (v.is_MissingObligation) return "missing-obligation";
  if (v.is_MutatedObligation) return "mutated-obligation";
  return "summary-omits-obligation";
}
