import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import type { Policy } from "./config.ts";
import { buildRuntimeStateFromBranch, type DcpRuntimeState } from "./history.ts";
import { buildCleanSlotBodies, type CleanSlotBody } from "./locator.ts";
import { getStrategy } from "./locators/registry.ts";
import type { LocatorMode } from "./locators/types.ts";
import type { VisibleContextBlock } from "./projection.ts";
import {
  advanceMark,
  assessGate,
  billCert,
  compareCert,
  gateTrigger,
  positiveBundle,
  upliftCert,
  type CooldownFact,
  type CooldownMark,
  type EvidenceCert,
  type GateReasonKind,
} from "./kernel.ts";
import { DCP_CUSTOM_TYPE, DCP_NUDGE_CUSTOM_TYPE } from "./protocol.ts";
import { ranges } from "./ranges.ts";
import type { ContextPlan } from "./session.ts";

export { billCert, compareCert, positiveBundle, upliftCert };

export type ReminderTimingMode = "legacy" | "shadow" | "economic";

export const READY_MARK: CooldownMark = { kind: "ready" };

export interface EconomicEvidence {
  readonly step?: number;
  readonly ticks?: number;
  readonly closed?: boolean;
  readonly span?: readonly [string, string];
  readonly cert?: EvidenceCert | null;
}

export interface EconomicEvidenceInput {
  readonly state: DcpRuntimeState;
  readonly plan: ContextPlan;
  readonly mark?: CooldownMark;
  readonly compatible: boolean;
  readonly candidateSpan?: readonly [string, string];
  readonly stepTokens: number;
  readonly ticks: number;
}

export type EconomicEvidenceProvider = (
  input: EconomicEvidenceInput,
) => EconomicEvidence | undefined;

export interface CandidateSpanOptions {
  readonly locatorMode?: LocatorMode;
  readonly visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>;
}

const isZeroInjectionSpanAddressable = (
  startIdx: number,
  endIdx: number,
  byIndex: ReadonlyMap<number, CleanSlotBody>,
): boolean => {
  const endBody = byIndex.get(endIdx);
  if (!endBody || !endBody.locatable) return false;
  const startBody = byIndex.get(startIdx);
  if (startBody?.locatable) return true;
  // Mirror runtime zero-injection silent-assistant start auto-closure in compression.ts:
  // a silent (toolCall-only, non-locatable) assistant start is still reachable if there is
  // a locatable entry inside (startIdx, endIdx] preceded only by silent assistant messages.
  for (let k = startIdx; k <= endIdx; k++) {
    const body = byIndex.get(k);
    if (!body) return false;
    if (body.locatable) return k > startIdx;
    if (body.kind !== "message" || body.role !== "assistant") return false;
  }
  return false;
};

export function findClosedCandidateSpan(
  state: DcpRuntimeState,
  opts?: CandidateSpanOptions,
): readonly [string, string] | undefined {
  if (!state.kernel) return undefined;
  const view = ranges(state);
  const { slots, limit } = view;
  const zeroInjection = opts?.locatorMode ? !getStrategy(opts.locatorMode).injectsMarkers : false;
  const byIndex = zeroInjection
    ? new Map(
        buildCleanSlotBodies(state, opts?.visibleBlocks, opts?.locatorMode).map((b) => [
          b.slotIndex,
          b,
        ]),
      )
    : undefined;
  for (let i = 0; i < limit; i++) {
    for (let j = limit - 1; j >= i; j--) {
      const start = slots[i].alias;
      const end = slots[j].alias;
      if (!view.select(start, end).ok) continue;
      if (byIndex && !isZeroInjectionSpanAddressable(i, j, byIndex)) continue;
      return [start, end];
    }
  }
  return undefined;
}

export type ReplayCooldownResult =
  | {
      readonly ok: true;
      readonly facts: CooldownFact[];
      readonly mark: CooldownMark;
      readonly state: DcpRuntimeState;
    }
  | {
      readonly ok: false;
      readonly error:
        | "chain"
        | "layout"
        | "compaction"
        | "model-switch"
        | "usage"
        | "block"
        | "nudge"
        | "conflict"
        | "sent-before-fresh"
        | "freshness";
      readonly early?: number;
      readonly state?: DcpRuntimeState;
    };

const isNat = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

export function parseReminderTiming(raw: unknown): {
  mode: ReminderTimingMode;
  warning?: string;
} {
  if (raw === undefined) return { mode: "legacy" };
  if (raw === "legacy" || raw === "shadow" || raw === "economic") return { mode: raw };
  return { mode: "legacy", warning: `invalid contextLimits.reminderTiming: ${String(raw)}` };
}

export function replayCooldownFacts(
  path: SessionEntry[],
  existingState?: DcpRuntimeState,
): ReplayCooldownResult {
  let parent: string | null = null;
  const ids = new Set<string>();
  for (const e of path) {
    if (!e.id || ids.has(e.id) || e.parentId !== parent) return { ok: false, error: "chain" };
    ids.add(e.id);
    parent = e.id;
  }
  const stateMatchesPath =
    !!existingState &&
    existingState.branchEntryCount === path.length &&
    existingState.leafId === (path.at(-1)?.id ?? null) &&
    [...existingState.byEntryId.keys()].every((id) => ids.has(id));
  const state = stateMatchesPath ? existingState : buildRuntimeStateFromBranch(path);
  if (!state.contiguous) return { ok: false, error: "layout", state };

  const facts: CooldownFact[] = [];
  const seen = new Map<string, unknown>();
  const messages = new Set<string>();
  let mark: CooldownMark = READY_MARK;
  let early = 0;
  let profileModel: string | undefined;

  const apply = (fact: CooldownFact) => {
    facts.push(fact);
    mark = advanceMark(mark, fact);
  };

  for (const e of path) {
    if (e.type === "compaction") return { ok: false, error: "compaction", state };
    if (e.type === "model_change") {
      const m = e as { provider?: string; modelId?: string };
      const key = `${m.provider ?? ""}/${m.modelId ?? ""}`;
      if (
        (profileModel !== undefined && profileModel !== key) ||
        (profileModel === undefined && messages.size > 0)
      ) {
        return { ok: false, error: "model-switch", state };
      }
      profileModel = key;
      continue;
    }
    if (e.type === "message") messages.add(e.id);
    if (e.type === "message" && state.byEntryId.has(e.id)) {
      const msg = e.message as {
        role?: string;
        stopReason?: string;
        usage?: {
          input?: unknown;
          output?: unknown;
          cacheRead?: unknown;
          cacheWrite?: unknown;
          totalTokens?: unknown;
        };
      };
      const u = msg.usage;
      if (
        msg.role !== "assistant" ||
        !u ||
        msg.stopReason === "error" ||
        msg.stopReason === "aborted"
      )
        continue;
      const parts = [u.input ?? 0, u.output ?? 0, u.cacheRead ?? 0, u.cacheWrite ?? 0];
      if (!parts.every(isNat) || !isNat(u.totalTokens ?? 0))
        return { ok: false, error: "usage", state };
      const sum = (parts as number[]).reduce((a, b) => a + b, 0);
      const tokens = (u.totalTokens as number | undefined) || sum;
      if (!isNat(tokens)) return { ok: false, error: "usage", state };
      if (tokens > 0) apply({ kind: "sample", tokens });
    } else if (e.type === "custom" && e.customType === DCP_CUSTOM_TYPE) {
      const data = e.data as { blockId?: string } | undefined;
      const block = data?.blockId ? state.blocksById.get(data.blockId) : undefined;
      if (!block || block.entryId !== e.id) return { ok: false, error: "block", state };
      apply({ kind: "fold" });
    } else if (e.type === "custom" && e.customType === DCP_NUDGE_CUSTOM_TYPE) {
      const d = e.data as
        | { afterEntryId?: string; requestKey?: string; observation?: { tokens?: unknown } }
        | undefined;
      const accepted = d?.afterEntryId
        ? state.nudgesByAfterEntryId.get(d.afterEntryId)?.find((v) => v.requestKey === d.requestKey)
        : undefined;
      if (
        !accepted ||
        !d?.afterEntryId ||
        !messages.has(d.afterEntryId) ||
        !isDeepStrictEqual(accepted, d) ||
        !isNat(d.observation?.tokens)
      ) {
        return { ok: false, error: "nudge", state };
      }
      if (seen.has(d.afterEntryId)) {
        if (!isDeepStrictEqual(seen.get(d.afterEntryId), d))
          return { ok: false, error: "conflict", state };
        continue;
      }
      seen.set(d.afterEntryId, d);
      if (mark.kind === "waiting") {
        early++;
        continue;
      }
      apply({ kind: "sent", tokens: d.observation.tokens });
    }
  }
  if (early > 0) return { ok: false, error: "sent-before-fresh", early, state };
  if ((mark.kind === "waiting") !== state.awaitingPostCompressionUsage) {
    return { ok: false, error: "freshness", state };
  }
  return { ok: true, facts, mark, state };
}

export function resolveCooldownStep(
  pressure: Pick<Policy["pressure"], "nudgeStepTokens" | "nudgeStepPercent">,
  contextWindow?: number | null,
): number {
  const abs =
    typeof pressure.nudgeStepTokens === "number" &&
    Number.isFinite(pressure.nudgeStepTokens) &&
    pressure.nudgeStepTokens > 0
      ? Math.floor(pressure.nudgeStepTokens)
      : undefined;
  const rel =
    typeof pressure.nudgeStepPercent === "number" &&
    Number.isFinite(pressure.nudgeStepPercent) &&
    pressure.nudgeStepPercent > 0 &&
    typeof contextWindow === "number" &&
    Number.isFinite(contextWindow) &&
    contextWindow > 0
      ? Math.max(1, Math.round((pressure.nudgeStepPercent / 100) * contextWindow))
      : undefined;
  if (abs !== undefined && rel !== undefined) return Math.min(abs, rel);
  return abs ?? rel ?? 0;
}

export function applyEconomicGate(
  plan: ContextPlan,
  state: DcpRuntimeState,
  opts: {
    mode: ReminderTimingMode;
    mark?: CooldownMark;
    compatible?: boolean;
    stepTokens: number;
    ticks: number;
    evidence?: EconomicEvidence;
  },
): { plan: ContextPlan; reason: GateReasonKind; gated: boolean } {
  const trigger = plan.pendingNudge?.trigger ?? "none";
  if (opts.mode === "legacy") {
    return { plan, reason: trigger === "none" ? "no-offer" : "unknown", gated: false };
  }
  const ev = opts.evidence;
  const rawTokens = plan.pendingNudge?.observation?.tokens ?? 0;
  const stepTokens = ev?.step ?? opts.stepTokens;
  const ticks = ev?.ticks ?? opts.ticks;
  const spanValid =
    ev?.closed === true &&
    Array.isArray(ev.span) &&
    ev.span.length === 2 &&
    typeof ev.span[0] === "string" &&
    typeof ev.span[1] === "string" &&
    ranges(state).select(ev.span[0], ev.span[1]).ok;

  const reason = assessGate({
    mark: opts.mark,
    compatible: opts.compatible ?? true,
    trigger,
    rawTokens,
    stepTokens,
    ticks,
    closed: spanValid,
    cert: ev?.cert,
  });

  const economic = opts.mode === "economic";
  const nextTrigger = gateTrigger(trigger, reason, economic);
  const suppressed = economic && trigger !== "none" && nextTrigger === "none";

  if (!suppressed) {
    return {
      plan: { ...plan, economics: { mode: opts.mode, reason, gated: false } },
      reason,
      gated: false,
    };
  }
  const quiet: ContextPlan = { ...plan, economics: { mode: opts.mode, reason, gated: true } };
  delete quiet.pendingNudge;
  delete quiet.finish;
  return { plan: quiet, reason, gated: true };
}
