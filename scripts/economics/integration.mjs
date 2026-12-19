import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { IDLE_WATERMARK, planContextProjection } from "../../src/session.ts";
import { deliver } from "../../src/projection.ts";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy } from "../../src/config.ts";
import { advance, compare, modeOf, preview, replay } from "./shadow.mjs";
import { userMsg, assistantMsg, toolResultMsg } from "../../test/helpers.ts";

const policy = resolvePolicy(DEFAULT_PI_DCP_CONFIG, "test/model", 250000);
const ready = { kind: "ready" };
const cert = {
  quality: true,
  valid: true,
  waitLo: 12n,
  waitHi: 15n,
  nowLo: 5n,
  nowHi: 10n,
  margin: 1n,
};
const ev = { step: 25000, ticks: 12, closed: true, span: ["m1", "m2"], cert };
assert.equal(modeOf().mode, "legacy");
assert(modeOf("bad").warning);
assert.equal(compare(cert), "positive");
for (const change of [
  { quality: false },
  { valid: false },
  { waitLo: 11n },
  { nowLo: 11n },
  { margin: -1n },
  { nowHi: 1 },
  { waitHi: 11n },
])
  assert.equal(compare({ ...cert, ...change }), "unknown");
assert.equal(compare({ ...cert, waitLo: 11n, waitHi: 11n, nowLo: 10n }), "nonpositive");
assert.equal(compare({ ...cert, waitLo: 2n ** 80n, waitHi: 2n ** 80n }), "positive");
const raw = [];
function add(item, arr = raw) {
  const id = "id" + arr.length;
  arr.push({ id, parentId: arr.at(-1)?.id ?? null, timestamp: new Date(0).toISOString(), ...item });
  return id;
}
const msg = (message) => ({ type: "message", message });
const custom = (kind, data) => ({ type: "custom", customType: "pi-dcp:" + kind, data });
const measured = (input, stopReason = "stop") =>
  msg({ ...assistantMsg("done"), stopReason, usage: { input, totalTokens: 0 } });
const first = add(msg(userMsg("completed ".repeat(700))));
const second = add(measured(90000));
add(msg(userMsg("next ".repeat(1100))));
let cases = 0,
  offered = 0,
  accepted = 0;
function check(
  path,
  tokens,
  mark,
  evidence,
  compat = false,
  watermark = IDLE_WATERMARK,
  written = true,
) {
  const { state } = replay(path);
  assert(state);
  const input = state.orderedMessages.map((n) => n.message);
  const opts = {
    contextUsage: { tokens, contextWindow: 250000, percent: null },
    watermark,
    createdAt: 1,
    requiresAssistantAfterToolResult: compat,
  };
  const before = JSON.stringify(input);
  const baseline = planContextProjection(input, state, policy, opts);
  const wire = (p) => {
    const messages = structuredClone(p.messages);
    let next = watermark;
    if (p.pendingNudge) {
      assert.equal(p.finish(written), written);
      if (written) {
        deliver(messages, p.pendingNudge);
        next = p.pressure.deliveryWatermark;
      }
    } else if (p.pressure) next = p.pressure.watermark;
    return JSON.stringify([messages, p.pendingNudge, p.pressure, next]);
  };
  const ref = wire(baseline);
  for (const mode of [undefined, "legacy", "shadow"])
    assert.equal(wire(preview(input, state, policy, opts, mode, mark, evidence).plan), ref);
  const { plan, reason } = preview(input, state, policy, opts, "economic", mark, evidence);
  if (plan.pendingNudge) {
    assert.equal(wire(plan), ref);
    accepted++;
  } else {
    assert(!plan.finish);
    assert.deepEqual(plan.messages, baseline.messages);
  }
  if (baseline.pendingNudge) offered++;
  assert.equal(JSON.stringify(input), before);
  cases++;
  return {
    reason,
    event: written ? plan.pendingNudge : undefined,
    watermark: JSON.parse(wire(plan))[3],
  };
}
const initial = check(raw, 120000, ready, ev).event;
assert.equal(initial.trigger, "soft");
for (const tokens of [0, 99999, 100000, 120000, 129999, 130000, 199999, 210000])
  for (const age of [0, 1, 11, 12])
    for (const closed of [false, true])
      for (const valid of [false, true]) {
        const r = check(
          raw,
          tokens,
          { kind: "base", tokens: 105000, age },
          { ...ev, closed, cert: { ...cert, valid } },
        );
        const allow =
          tokens >= 200000 ||
          (tokens >= 100000 && age > 0 && (tokens >= 130000 || age >= 12) && closed && valid);
        assert.equal(!!r.event, allow);
      }
assert.equal(check(raw, 120000, ready, { ...ev, span: ["m2", "m1"] }).reason, "no-closure");
for (const mark of [undefined, { kind: "waiting" }, { kind: "base", age: -1, tokens: 300 }]) {
  for (const tokens of [120000, 210000]) {
    const out = check(raw, tokens, mark, ev);
    assert.equal(out.reason, "incompatible");
    assert(out.event); // whole-mode legacy fallback
  }
}
assert.equal(check(raw, 120000, ready, { ...ev, cert: null }).reason, "unknown");
const sent = custom("nudge", initial);
const branch = raw.slice();
add(sent, branch);
add(sent, branch);
assert.equal(replay(branch).facts.length, 2);
assert(!check(branch, 210000, ready, ev).event);
const seq = raw.slice();
const failed = check(seq, 120000, ready, ev, false, IDLE_WATERMARK, false);
assert(!failed.event);
assert.deepEqual(failed.watermark, IDLE_WATERMARK);
const retry = check(seq, 120000, ready, ev, false, failed.watermark);
assert.deepEqual(retry.event, initial);
assert.equal(retry.watermark.baseline.tokens, 120000);
add(sent, seq);
add(measured(125000), seq);
add(msg(userMsg("next step")), seq);
const again = (tokens, evidence, wm) => check(seq, tokens, replay(seq).mark, evidence, false, wm);
const held = again(144999, ev, retry.watermark);
assert.equal(held.reason, "no-offer");
const filtered = again(145000, { ...ev, closed: false }, held.watermark);
assert.equal(filtered.reason, "no-closure");
assert.equal(filtered.watermark.baseline.tokens, 120000);
const resumed = again(145000, ev, filtered.watermark);
assert.equal(resumed.event.trigger, "soft");
assert.equal(resumed.watermark.baseline.tokens, 145000);
add(custom("nudge", resumed.event), seq);
assert.deepEqual(replay(seq).mark, { kind: "base", tokens: 145000, age: 0 });
const future = raw.slice();
add(custom("nudge", { ...initial, afterEntryId: "absent" }), future);
assert.equal(replay(future).error, "nudge");
const corrupt = structuredClone(branch);
corrupt.at(-1).data = { ...initial, createdAt: 2 };
assert.equal(replay(corrupt).error, "nudge");
const incomplete = structuredClone(branch);
delete incomplete.at(-1).data.observation;
assert(replay(incomplete).error);
assert.equal(replay(raw.slice(1)).error, "chain");
const calls = raw.slice();
add(
  msg({
    ...assistantMsg(""),
    content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }],
  }),
  calls,
);
assert(!check(calls, 210000, ready, ev).event);
add(msg(toolResultMsg({ toolCallId: "c", toolName: "read", text: "ok" })), calls);
assert.equal(check(calls, 120000, ready, ev, true).event.deliveryStrategy, "tail-append");
assert.equal(check(calls, 120000, ready, ev, false).event.deliveryStrategy, "user-event");
const iterations = raw.slice();
add(sent, iterations);
for (let i = 1; i <= 12; i++) {
  const id = "it" + i;
  add(
    msg({
      ...assistantMsg(""),
      stopReason: "toolUse",
      usage: { input: 120000, totalTokens: 0 },
      content: [{ type: "toolCall", id, name: "read", arguments: {} }],
    }),
    iterations,
  );
  add(msg(toolResultMsg({ toolCallId: id, toolName: "read", text: "ok" })), iterations);
}
const atDue = (e) => check(iterations, 120000, replay(iterations).mark, e, false, retry.watermark);
assert.equal(atDue(ev).event.trigger, "iteration");
assert.equal(atDue({ ...ev, ticks: 13 }).reason, "cooldown");
assert.equal(atDue({ ...ev, cert: null }).reason, "unknown");
const block = custom("block", {
  version: 1,
  blockId: "f",
  title: "done",
  summary: "old work",
  priority: 1,
  depth: 0,
  children: [first, second].map((id) => ({ kind: "message", id })),
  coveredMessageCount: 2,
  estimatedSavedChars: 1,
  createdAt: 1,
});
add(block);
add(measured(120000, "aborted"));
add(measured(120000, "error"));
add(measured(0));
add(msg(userMsg("continue")));
assert.equal(replay(raw).mark.kind, "waiting");
assert(!check(raw, 210000, replay(raw).mark, ev).event);
const early = raw.slice();
add(sent, early);
assert.equal(replay(early).error, "sent-before-fresh");
add(measured(120000));
add(msg(userMsg("more")));
assert.deepEqual(replay(raw).mark, { kind: "base", tokens: 120000, age: 0 });
assert.equal(check(raw, 120000, replay(raw).mark, ev).reason, "cooldown");
assert.equal(check(raw, 210000, replay(raw).mark, undefined).reason, "critical");
add(measured(110000));
add(msg(userMsg("still more")));
assert.equal(replay(raw).mark.age, 1);
let prefixes = 0;
for (const path of [raw, branch, calls, seq, iterations]) {
  let inc = ready,
    prev = [];
  for (let i = 0; i <= path.length; i++) {
    const { facts, mark } = replay(path.slice(0, i));
    assert.deepEqual(facts.slice(0, prev.length), prev);
    inc = facts.slice(prev.length).reduce(advance, inc);
    assert.deepEqual(inc, mark);
    prev = facts;
    prefixes++;
  }
}
console.log({ cases, offered, accepted, prefixes });
if (process.argv[2]) {
  const rows = readFileSync(process.argv[2], "utf8")
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  const byId = new Map(rows.slice(1).map((e) => [e.id, e]));
  assert.equal(byId.size, rows.length - 1);
  const path = [];
  for (let e = rows.at(-1); ; e = byId.get(e.parentId)) {
    assert(e?.id && path.length < byId.size);
    path.push(e);
    if (e.parentId === null) break;
  }
  const r = replay(path.reverse());
  console.log({ entries: path.length, error: r.error, early: r.early, facts: r.facts?.length });
}
