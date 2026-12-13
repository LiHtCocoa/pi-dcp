/**
 * Behavioural differential harness for pi-dcp.
 *
 * Compares the current checkout with refactor-phase-2 (26ca469) using seeded histories.
 * Both checkouts need their dependencies installed. No session logs are read or written.
 * Usage: node --experimental-transform-types scripts/differential.mjs <baseline-absolute-dir>
 * Exit codes: 0 all categories match, 1 output diverges, 2 usage or harness error.
 */

import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as config from "../src/config.ts";
import * as treeStore from "../src/history.ts";
import * as idSpace from "../src/display.ts";
import { ranges } from "../src/ranges.ts";
import { planContextProjection } from "../src/session.ts";
import { decidePressure, IDLE_WATERMARK } from "../src/pressure.ts";

const CATEGORIES = ["snapshot", "presets", "validation", "projection", "pressure", "config"];
const CONFIG_NAMES = ["base", "inline", "pruning", "cheap"];
const HISTORY_COUNT = 220;
const CREATED_AT = 1_700_000_500_000;
const WINDOW = 200_000;
const TOOL_NAMES = ["read", "search", "exec", "write", "edit"];
const TOOL_TEXTS = [
  "line one\nline two",
  "ok",
  "no matches",
  "error: missing file",
  "patched 3 lines",
];
const SNAPSHOT_OPTIONS = [
  {},
  { includePriority: true },
  {
    heading: "--- Current ID Space ---",
    blockMergeDominancePercent: 35,
    minCompressibleTokens: 500,
  },
];
/** Validation fields a caller can observe; runtime nodes are cyclic and stay out. */
const VALIDATION_KEYS = [
  "ok",
  "errors",
  "startAlias",
  "endAlias",
  "startSlotIdx",
  "endSlotIdx",
  "coveredEntryIds",
  "maxChildDepth",
  "estimatedOriginalChars",
  "autoExpandedEnd",
  "alignedSuggestion",
];

/** Deterministic LCG; the harness never calls `Math.random`. */
function lcg(seed) {
  let state = ((seed + 1) * 2654435761) % 4294967296;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

const textBlock = (text) => ({ type: "text", text });
const userMsg = (text, timestamp) => ({ role: "user", content: [textBlock(text)], timestamp });
const resultMsg = (call, text, isError, timestamp) => ({
  role: "toolResult",
  toolCallId: call.id,
  toolName: call.name,
  content: [textBlock(text)],
  isError,
  timestamp,
});

function assistantMsg(text, calls, timestamp, usageTokens) {
  const content = calls.map((call) => ({
    type: "toolCall",
    id: call.id,
    name: call.name,
    arguments: call.arguments,
  }));
  if (text) content.unshift(textBlock(text));
  if (!usageTokens) return { role: "assistant", stopReason: "stop", content, timestamp };
  const usage = {
    input: usageTokens,
    output: 16,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: usageTokens + 16,
  };
  return { role: "assistant", stopReason: "stop", content, timestamp, usage };
}

/**
 * One branch: message batches with multi-call tool turns, extension user messages,
 * whole-batch compressions (never splitting a tool pair), nested merges, an optional live
 * compress turn, an anchored nudge and an optional tail context edit.
 */
function buildHistory(seed) {
  const random = lcg(seed);
  const int = (bound) => Math.floor(random() * bound);
  const pick = (items) => items[int(items.length)];
  const entries = [];
  const messageEntryIds = [];
  const topLevel = [];
  let ids = 0;
  let messages = 0;
  let blocks = 0;
  let clock = 1_700_000_000_000 + seed * 10_000;
  let parentId = null;

  const stamp = () => new Date((clock += 7)).toISOString();
  const append = (entry) => {
    entries.push(entry);
    parentId = entry.id;
  };
  const appendCustom = (customType, data) =>
    append({ type: "custom", id: `e${++ids}`, parentId, timestamp: stamp(), customType, data });
  const appendMessage = (message) => {
    const id = `e${++ids}`;
    append({ type: "message", id, parentId, timestamp: stamp(), message });
    messageEntryIds.push(id);
    messages += 1;
    return id;
  };
  const compressItems = (lo, hi) => {
    const merged = topLevel.slice(lo, hi + 1);
    const coveredIds = merged.flatMap((item) => item.messageIds);
    const depth = merged.reduce((max, item) => Math.max(max, item.depth + 1), -1);
    const blockId = `blk-${seed}-${(blocks += 1)}`;
    appendCustom("pi-dcp:block", {
      version: 1,
      blockId,
      title: `fold ${merged[0].start}..${merged.at(-1).end}`,
      summary: `summary of ${coveredIds.length} messages for seed ${seed}`,
      priority: 1 + int(5),
      depth,
      children: merged.flatMap((item) =>
        item.blockIds.length
          ? item.blockIds.map((id) => ({ kind: "block", id }))
          : item.messageIds.map((id) => ({ kind: "message", id })),
      ),
      coveredMessageCount: coveredIds.length,
      estimatedSavedChars: 400 * coveredIds.length,
      createdAt: clock,
    });
    topLevel.splice(lo, hi - lo + 1, {
      start: `b${blocks}`,
      end: `b${blocks}`,
      messageIds: coveredIds,
      blockIds: [blockId],
      depth,
    });
  };

  const batches = 3 + int(7);
  for (let batch = 0; batch < batches; batch += 1) {
    const first = messages + 1;
    const userEntryId = appendMessage(
      userMsg(`seed ${seed} task ${batch}: ${pick(TOOL_TEXTS)}`, clock),
    );
    if (random() < 0.35) {
      appendCustom("pi-dcp:user-origin", { version: 1, entryId: userEntryId, origin: "extension" });
    }
    const calls = [];
    for (let index = 0; index < int(4); index += 1) {
      calls.push({
        id: `call-${seed}-${batch}-${index}`,
        name: pick(TOOL_NAMES),
        arguments: { path: `/repo/file${int(3)}.ts`, query: `symbol${int(4)}` },
      });
    }
    appendMessage(assistantMsg(random() < 0.85 ? `plan ${seed}.${batch}` : "", calls, clock));
    for (const call of calls)
      appendMessage(resultMsg(call, pick(TOOL_TEXTS), random() < 0.15, clock));
    if (random() < 0.6) appendMessage(assistantMsg("noted", [], clock, 4_000 + int(40_000)));
    topLevel.push({
      start: `m${first}`,
      end: `m${messages}`,
      messageIds: messageEntryIds.slice(first - 1),
      blockIds: [],
      depth: -1,
    });
    if (topLevel.length < 2 || random() > 0.55) continue;
    const lo = int(topLevel.length - 1);
    const span = 1 + int(Math.min(3, topLevel.length - lo - 1));
    if (span > 1 || topLevel[lo].depth < 0) compressItems(lo, lo + span - 1);
  }

  if (seed % 4 === 1) appendMessage(userMsg("continue", clock));
  else if (random() < 0.4) {
    const live = { id: `call-${seed}-live`, name: "compress", arguments: { startId: "m1" } };
    appendMessage(assistantMsg("folding now", [live], clock));
  }
  const userEntryIds = entries
    .filter((entry) => entry.type === "message" && entry.message.role === "user")
    .map((entry) => entry.id);
  if (userEntryIds.length && random() < 0.5) {
    const observation = {
      tokens: 120_000,
      percent: 60,
      softLimit: 100_000,
      maxLimit: WINDOW,
      topBlockCount: blocks,
      assistantSteps: 3,
    };
    appendCustom("pi-dcp:nudge", {
      version: 1,
      eventId: `nudge-${seed}`,
      source: "pi-dcp",
      kind: "context-pressure",
      trigger: random() < 0.5 ? "soft" : "critical",
      afterEntryId: pick(userEntryIds),
      requestKey: `context-pressure:${seed}`,
      createdAt: clock,
      deliveryStrategy: random() < 0.5 ? "user-event" : "tail-append",
      observation,
      text: "<dcp-system-reminder>\nsynthetic pressure note\n</dcp-system-reminder>",
    });
  }
  if (random() < 0.25 && messageEntryIds.length > 2) {
    const targetId = messageEntryIds.at(-1);
    append({
      type: "context_edit",
      id: `e${++ids}`,
      parentId,
      timestamp: stamp(),
      targetId,
      replacement: null,
    });
  }
  return entries;
}

/** Inline reads by alias. Compare every key and body, not capture pass order. */
function canonical(value) {
  return JSON.stringify(value, (_key, item) =>
    item instanceof Map
      ? { map: [...item.entries()].sort(([a], [b]) => a.localeCompare(b)) }
      : item,
  );
}

function summarizeValidation(result) {
  const fields = Object.fromEntries(VALIDATION_KEYS.map((key) => [key, result[key] ?? null]));
  const slots = result.slots?.map((slot) => `${slot.kind}:${slot.alias}`) ?? null;
  return canonical({ ...fields, slots });
}

function configFor(side, name) {
  const config = structuredClone(side.config.DEFAULT_PI_DCP_CONFIG);
  if (name !== "base") config.inlineReferences.enabled = true;
  if (name === "pruning") config.passivePruning.enabled = true;
  if (name !== "cheap") return config;
  config.contextLimits.minCompressibleTokens = 0;
  config.modelRoles = { "test/test-model": "cheap" };
  config.roles = {
    cheap: {
      contextLimits: {
        minContextLimit: "40%",
        maxContextLimit: "70%",
        iterationNudgeThreshold: 4,
        blockMergeDominancePercent: 30,
      },
    },
  };
  return config;
}

/** Strict and auto-closing validation: invalid endpoints, reversed ranges, active turns. */
function validationPairs(aliases, seed) {
  const random = lcg(seed * 31 + 7);
  const int = (bound) => Math.floor(random() * bound);
  const first = aliases[0] ?? "m1";
  const last = aliases.at(-1) ?? "m1";
  const middle = Math.ceil(aliases.length / 2);
  const pairs = [
    [first, last, {}],
    [first, last, { autoCloseToolPairs: true }],
    [last, first, {}],
    ["m999", last, {}],
    ["b999", first, { autoCloseToolPairs: true }],
    [aliases[middle] ?? first, last, { autoCloseToolPairs: true }],
  ];
  for (let index = 0; index < 5; index += 1) {
    const start = aliases[int(aliases.length)] ?? first;
    const end = aliases[int(aliases.length)] ?? last;
    pairs.push([start, end, { autoCloseToolPairs: index % 2 === 0 }]);
  }
  return pairs;
}

function observeCheckpoint(side, seed, entries, out) {
  const state = side.treeStore.buildRuntimeStateFromBranch(entries, entries.at(-1)?.id ?? null);
  const view = side.current ? ranges(state) : state;
  const messages = state.orderedMessages.map((node) => node.message);
  const configs = Object.fromEntries(CONFIG_NAMES.map((name) => [name, configFor(side, name)]));

  for (const options of SNAPSHOT_OPTIONS)
    out.snapshot.push(side.idSpace.renderIdSpaceSnapshot(view, options));
  out.snapshot.push(side.idSpace.formatCompactTimeline(state.timelineSlots));
  out.snapshot.push(
    canonical(side.current ? view.volumes.metrics : side.idSpace.computeIdSpaceMetrics(state)),
  );
  for (const options of [{}, { blockMergeDominancePercent: 35, autoCloseToolPairs: true }]) {
    out.presets.push(canonical(side.idSpace.generateValidPresets(view, options)));
  }

  const aliases = state.timelineSlots.map((slot) => slot.alias);
  for (const [startId, endId, options] of validationPairs(aliases, seed)) {
    const result = side.current
      ? view.select(startId, endId, options.autoCloseToolPairs)
      : side.validator.validateCompressRange(state, startId, endId, options);
    if (side.current && result.ok) {
      result.startSlotIdx = result.slots[0].slotIndex;
      result.endSlotIdx = result.slots.at(-1).slotIndex;
      result.coveredEntryIds = state.orderedMessages
        .slice(result.span.start, result.span.end)
        .map((node) => node.entryId);
    }
    out.validation.push(summarizeValidation(result));
    const preview = {
      alias: `b${90 + (seed % 5)}`,
      title: `preview ${result.startAlias ?? "none"}`,
      depth: (result.maxChildDepth ?? -1) + 1,
      coveredMessageCount: result.coveredEntryIds?.length ?? 0,
      estimatedSavedChars: Math.max(0, (result.estimatedOriginalChars ?? 0) - 200),
    };
    out.validation.push(
      result.ok
        ? side.idSpace.formatCompressSuccessResponse(
            view,
            preview,
            result.startAlias,
            result.endAlias,
            options,
          )
        : side.idSpace.formatCompressErrorResponse(
            view,
            result.errors,
            options,
            result.alignedSuggestion,
          ),
    );
  }

  function plan(config, options = {}) {
    const {
      messages: projected,
      visibleBlocks,
      pendingNudge,
    } = side.current
      ? planContextProjection(
          messages,
          state,
          side.config.resolvePolicy(config, options.modelKey, WINDOW),
          options,
        )
      : side.projector.planContextProjection(messages, state, config, options);
    out.projection.push(canonical({ messages: projected, visibleBlocks, pendingNudge }));
  }
  for (const config of Object.values(configs)) plan(config);
  const modelKey = "test/test-model";
  const watermark = side.current ? IDLE_WATERMARK : side.nudges.IDLE_WATERMARK;
  for (const tokens of [60_000, 110_000, 150_000]) {
    const usage = { tokens, contextWindow: WINDOW, percent: (tokens / WINDOW) * 100 };
    const options = { contextUsage: usage, watermark, createdAt: CREATED_AT, modelKey };
    plan(configs.cheap, {
      ...options,
      codemodeActive: true,
      requiresAssistantAfterToolResult: tokens === 150_000,
    });
    plan(configs.pruning, options);
    if (side.current) {
      const { pressure } = side.config.resolvePolicy(configs.cheap, modelKey, WINDOW);
      const { deliveryWatermark, ...evaluation } = decidePressure(
        pressure,
        { usage, assistantSteps: state.assistantSteps, ...view.volumes },
        watermark,
      );
      out.pressure.push(canonical(evaluation), canonical(deliveryWatermark));
    } else {
      const pressure = side.nudges.evaluateNudgePressure(
        state,
        configs.cheap,
        watermark,
        usage,
        modelKey,
      );
      out.pressure.push(
        canonical(pressure.evaluation),
        canonical(side.nudges.settledWatermark(pressure, usage, true)),
      );
    }
  }
}

function observeConfigSurface(side, out) {
  const config = structuredClone(side.config.DEFAULT_PI_DCP_CONFIG);
  config.modelRoles = { "test/test-model": "cheap", "regex:.*mini.*": "tiny" };
  config.roles = {
    cheap: {
      contextLimits: { minContextLimit: "40%", maxContextLimit: 70, iterationNudgeThreshold: 3 },
    },
    tiny: { contextLimits: { enabled: false, minContextLimit: 1_000, nudgeForce: "strong" } },
  };
  for (const modelKey of ["test/test-model", "other/mini-1", "unknown/model", undefined]) {
    const policy = side.current
      ? side.config.resolvePolicy(config, modelKey, WINDOW)
      : side.config.resolveModelPolicy(config, modelKey);
    const limits = policy.pressure ?? policy.contextLimits;
    const { enabled, iterationNudgeThreshold, blockMergeDominancePercent, nudgeForce } = limits;
    const { min, max } = !enabled
      ? {}
      : (policy.pressure ??
        side.nudges.resolveContextLimits(limits, { contextWindow: WINDOW }, modelKey));
    out.config.push(
      canonical({
        enabled,
        iterationNudgeThreshold,
        blockMergeDominancePercent,
        nudgeForce,
        min,
        max,
        prompts: policy.prompts,
      }),
    );
  }
  for (const value of [0, 1, 1024, "80%", "0%", "101%", "abc", 3.5, null, undefined]) {
    out.config.push(JSON.stringify(side.config.parseContextLimit(value) ?? null));
  }
}

function collect(side) {
  const out = Object.fromEntries(CATEGORIES.map((name) => [name, []]));
  observeConfigSurface(side, out);
  for (let seed = 0; seed < HISTORY_COUNT; seed += 1) {
    const entries = buildHistory(seed);
    observeCheckpoint(side, seed, entries, out);
    // Truncated prefixes reach "awaiting usage" and "pending compress" states.
    observeCheckpoint(side, seed, entries.slice(0, entries.length - (1 + (seed % 3))), out);
  }
  return out;
}

function digest(values) {
  const hash = createHash("sha256");
  for (const value of values) hash.update(String(value)).update("\u0000");
  return hash.digest("hex").slice(0, 16);
}

function truncate(value) {
  const text = String(value);
  return text.length > 400 ? `${text.slice(0, 400)}...` : text;
}

function reportFirstDifference(name, currentValues, baselineValues) {
  for (let index = 0; index < Math.min(currentValues.length, baselineValues.length); index += 1) {
    if (currentValues[index] === baselineValues[index]) continue;
    console.log(`  [${name}#${index}] first divergence`);
    const a = String(currentValues[index]),
      b = String(baselineValues[index]);
    let offset = 0;
    while (a[offset] === b[offset] && offset < a.length) offset++;
    const start = Math.max(0, offset - 80);
    console.log(`  current : ${truncate(a.slice(start))}`);
    console.log(`  baseline: ${truncate(b.slice(start))}`);
    return;
  }
  console.log(`  [${name}] length differs only`);
}

async function loadSide(rootDir) {
  const load = (name) => import(pathToFileURL(join(rootDir, "src", name + ".ts")).href);
  return {
    treeStore: await load("tree-store"),
    validator: await load("validator"),
    idSpace: await load("id-space"),
    projector: await load("projector"),
    nudges: await load("nudges"),
    config: await load("config"),
  };
}

async function main() {
  const baselineDir = process.argv[2];
  if (!baselineDir || !isAbsolute(baselineDir)) {
    console.error(
      "usage: node --experimental-transform-types scripts/differential.mjs <baseline-absolute-dir>",
    );
    return 2;
  }
  const currentRoot = fileURLToPath(new URL("..", import.meta.url));
  const currentOutput = collect({ current: true, treeStore, idSpace, config });
  const baselineOutput = collect(await loadSide(baselineDir));

  console.log(`target   : ${currentRoot}`);
  console.log(`baseline : ${baselineDir}`);
  console.log(`${"category".padEnd(11)} ${"outputs".padStart(7)}  ${"digest".padEnd(17)} status`);

  let diverged = 0;
  for (const name of CATEGORIES) {
    const currentValues = currentOutput[name];
    const baselineValues = baselineOutput[name];
    const currentDigest = digest(currentValues);
    const baselineDigest = digest(baselineValues);
    const match =
      currentValues.length === baselineValues.length &&
      currentValues.every((value, i) => value === baselineValues[i]);
    diverged += match ? 0 : 1;
    const status = match ? "match" : `DIFF baseline=${baselineDigest} ${baselineValues.length}`;
    console.log(
      `${name.padEnd(11)} ${String(currentValues.length).padStart(7)}  ${currentDigest.padEnd(17)} ${status}`,
    );
    if (!match) reportFirstDifference(name, currentValues, baselineValues);
  }

  const checkpoints = HISTORY_COUNT * 2;
  const verdict = diverged
    ? `${diverged} of ${CATEGORIES.length} categories diverge over ${checkpoints} checkpoints`
    : `all ${CATEGORIES.length} categories match over ${checkpoints} checkpoints`;
  console.log(`\n${verdict}`);
  return diverged ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(error);
    process.exitCode = 2;
  },
);
