// Thin adapter over the compiled Dafny economic kernel (src/kernel.ts + src/economics.ts).
import { planContextProjection } from "../../src/session.ts";
import { advanceMark, compareCert } from "../../src/kernel.ts";
import {
  applyEconomicGate,
  parseReminderTiming,
  replayCooldownFacts,
} from "../../src/economics.ts";

export function advance(m, f) {
  return advanceMark(m, f);
}

export function replay(path) {
  const res = replayCooldownFacts(path);
  if (res.ok) return { facts: res.facts, mark: res.mark, state: res.state };
  return res.early !== undefined ? { error: res.error, early: res.early } : { error: res.error };
}

export function modeOf(v) {
  return parseReminderTiming(v);
}

export function compare(cert) {
  return compareCert(cert);
}

// Filter-only architecture: never manufacture an offer, event or delivery.
export function preview(input, state, policy, opts, mode, mark, evidence) {
  const plan = planContextProjection(input, state, policy, opts);
  const cfg = parseReminderTiming(mode);
  if (cfg.mode === "legacy") return { plan, reason: cfg.warning ?? "legacy" };
  const gated = applyEconomicGate(plan, state, {
    mode: cfg.mode,
    mark,
    compatible: true,
    stepTokens: evidence?.step ?? 0,
    ticks: evidence?.ticks ?? 0,
    evidence,
  });
  return { plan: gated.plan, reason: gated.reason };
}
