// Local-only: take one leaf path, never export content, IDs or provider names.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildRuntimeStateFromBranch } from "../../src/history.ts";
import { project } from "../../src/projection.ts";
import { computeMessageTextLength } from "../../src/messages.ts";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy } from "../../src/config.ts";

const bytes = readFileSync(process.argv[2]);
const rows = bytes
  .toString("utf8")
  .trim()
  .split(/\r?\n/)
  .map((line, i) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON on line ${i + 1}`);
    }
  });
const byId = new Map(rows.slice(1).map((e) => [e.id, e]));
assert.equal(byId.size, rows.length - 1);
const ancestors = [];
for (let e = rows.at(-1); ; e = byId.get(e.parentId)) {
  assert(e?.id && ancestors.length < byId.size);
  ancestors.push(e);
  if (e.parentId === null) break;
}
const path = ancestors.toReversed();
const policy = resolvePolicy(DEFAULT_PI_DCP_CONFIG);
const count = (e) => e?.type === "message" && e.message.role === "assistant";
const good = (e) =>
  count(e) &&
  !["aborted", "error"].includes(e.message.stopReason) &&
  e.message.usage?.totalTokens > 0;
const fold = (e) => e?.customType === "pi-dcp:block";
const nudge = (e) => e?.customType === "pi-dcp:nudge";
const samples = path.filter(good);
const input = (u) => u.input + u.cacheRead + u.cacheWrite;
const pct = (list, q) => list.slice().sort((a, b) => a - b)[Math.ceil(q * list.length) - 1] ?? null;
const median = (list) => pct(list, 0.5);
function size(entries) {
  const s = buildRuntimeStateFromBranch(entries);
  assert(s.contiguous);
  const view = project(
    s.orderedMessages.map((n) => n.message),
    s,
    policy,
  );
  assert(view.anchor);
  return Math.ceil(view.messages.reduce((n, m) => n + computeMessageTextLength(m), 0) / 4);
}
const cases = [];
for (const [i, e] of path.entries()) {
  if (!fold(e)) continue;
  const a = path[i - 1],
    r = path[i + 1];
  if (
    !good(a) ||
    r?.message?.role !== "toolResult" ||
    !a.message.content.some(
      (c) =>
        c.type === "toolCall" &&
        c.name === r.message.toolName &&
        c.id === r.message.toolCallId &&
        (c.name === "compress" ||
          (c.name === "codemode" && /\bcompress\s*\(/.test(c.arguments?.code))),
    )
  )
    continue;
  const prefix = path.slice(0, i - 1);
  const before = size(prefix);
  const kept = size([...prefix, a, r]);
  const after = size([...prefix, a, e, r]);
  const tail = path.slice(i + 2);
  const end = tail.findIndex(fold);
  const until = (end < 0 ? tail : tail.slice(0, end)).filter(good);
  const next = until[0];
  const prompt = next && tail.slice(0, tail.indexOf(next)).some(nudge);
  const first = next && tail.slice(0, tail.indexOf(next) + 1);
  const firstFreshNudge =
    first && !prompt && tail.slice(first.length).find((x) => good(x) || nudge(x) || fold(x));
  const u = next?.message.usage;
  cases.push({
    wrapped: r.message.toolName === "codemode",
    struct: kept - after,
    net: before - after,
    carry: kept - before,
    preHit: a.message.usage.cacheRead,
    postHit: u?.cacheRead,
    postInput: u && input(u),
    missDelta: u && u.input + u.cacheWrite - a.message.usage.input - a.message.usage.cacheWrite,
    prompt: !!prompt,
    freshSoft: nudge(firstFreshNudge) && firstFreshNudge.data.trigger !== "critical",
    horizon: until.length,
    output: a.message.usage.output,
  });
}
const med = (k) => median(cases.map((c) => c[k]).filter(Number.isFinite));
const pair = cases.filter((c) => c.postInput > 0);
const nudges = path.filter(nudge);
process.stdout.write(
  JSON.stringify(
    {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      entries: path.length,
      assistants: path.filter(count).length,
      positive: samples.length,
      inconsistent: samples.filter(
        (e) => input(e.message.usage) + e.message.usage.output !== e.message.usage.totalTokens,
      ).length,
      priced: samples.filter((e) => e.message.usage.cost?.total > 0).length,
      nudges: nudges.length,
      nudgeMedianChars: median(nudges.map((e) => e.data.text.length)),
      folds: path.filter(fold).length,
      matched: cases.length,
      wrapped: cases.filter((c) => c.wrapped).length,
      withNext: pair.length,
      beforeFresh: cases.filter((c) => c.prompt).length,
      afterFreshSoftOrIteration: cases.filter((c) => c.freshSoft).length,
      missRise: pair.filter((c) => c.missDelta > 0).length,
      hitDropWithoutMissRise: pair.filter((c) => c.postHit < c.preHit && c.missDelta <= 0).length,
      hitDrop: pair.filter((c) => c.postHit < c.preHit).length,
      zeroNextRead: pair.filter((c) => c.postHit === 0).length,
      median: Object.fromEntries(
        ["struct", "net", "carry", "preHit", "postHit", "postInput", "horizon", "output"].map(
          (k) => [k, med(k)],
        ),
      ),
      nonPositiveNet: cases.filter((c) => c.net <= 0).length,
      horizonAtMost3: cases.filter((c) => c.horizon <= 3).length,
    },
    null,
    2,
  ) + "\n",
);
