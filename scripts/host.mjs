// Real Pi loader + SessionManager. Only the runtime's action bindings are supplied here.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BigNumber from "bignumber.js";
import { discoverAndLoadExtensions, SessionManager } from "@earendil-works/pi-coding-agent";

const home = mkdtempSync(join(tmpdir(), "verified-pi-"));
try {
  for (const key of ["HOME", "USERPROFILE", "TMP", "TEMP", "TMPDIR"]) process.env[key] = home;
  mkdirSync(join(home, ".pi"));

  // Phase 1: Zero-config default (line-prefix, zero-injection, no markers)
  const modulo = BigNumber.config().MODULO_MODE;
  const { extensions, errors, runtime } = await discoverAndLoadExtensions(
    [process.cwd()],
    home,
    home,
  );
  assert.deepEqual(errors, []);
  assert.equal(BigNumber.config().MODULO_MODE, modulo);
  assert.equal(extensions.length, 1);
  const ext = extensions[0];
  assert(ext.commands.has("dcp"));

  const defaultTool = ext.tools.get("compress").definition;
  assert.ok(defaultTool.parameters.properties.start);
  assert.ok(defaultTool.parameters.properties.end);
  assert.equal(defaultTool.parameters.properties.startId, undefined);

  const smDefault = SessionManager.inMemory(home);
  const ctxDefault = { cwd: home, sessionManager: smDefault, hasUI: false };
  runtime.appendEntry = (type, data) => smDefault.appendCustomEntry(type, data);
  runtime.getActiveTools = () => ["compress"];
  async function hookOn(ctx, type, data = {}) {
    const handlers = ext.handlers.get(type);
    assert.equal(handlers?.length, 1, type);
    return handlers[0]({ type, ...data }, ctx);
  }
  async function projectOn(sm, ctx) {
    const { messages } = sm.buildSessionContext();
    return JSON.stringify((await hookOn(ctx, "context_with_system", { messages })).messages);
  }

  await hookOn(ctxDefault, "session_start");
  const lpA = smDefault.appendMessage({
    role: "user",
    content: "Inspect billing-api migration script",
    timestamp: 1,
  });
  const lpB = smDefault.appendMessage({
    role: "assistant",
    content: "Verified billing-api migration checksums",
    timestamp: 2,
  });
  const lpBefore = await projectOn(smDefault, ctxDefault);
  assert.doesNotMatch(lpBefore, /@m\d+@|#b\d+/);
  const lpCall = { type: "toolCall", id: "fold_lp", name: "compress", arguments: {} };
  smDefault.appendMessage({
    role: "assistant",
    content: [lpCall],
    stopReason: "toolUse",
    timestamp: 3,
  });
  const lpResult = await ext.tools.get("compress").definition.execute(
    lpCall.id,
    {
      start: "Inspect billing-api migration",
      end: "Verified billing-api migration",
      title: "Billing migration",
      summary: "Verified billing-api migration checksums.",
    },
    undefined,
    undefined,
    ctxDefault,
  );
  assert.equal(lpResult.details.ok, true, JSON.stringify(lpResult));
  assert.deepEqual(
    smDefault.getLeafEntry().data.children,
    [lpA, lpB].map((id) => ({ kind: "message", id })),
  );
  const lpFolded = await projectOn(smDefault, ctxDefault);
  assert.match(
    lpFolded,
    /\[DCP Block \| depth:0 \| priority:\d+ \| covers 2 msgs \| Billing migration\]/,
  );
  assert.doesNotMatch(lpFolded, /@m\d+@|#b\d+/);
  await hookOn(ctxDefault, "session_shutdown");

  // Phase 2: Project config switches to legacy seq + inlineReferences -> session_start dynamically syncs tool
  const legacyDir = join(home, "legacy-seq");
  mkdirSync(join(legacyDir, ".pi"), { recursive: true });
  writeFileSync(
    join(legacyDir, ".pi", "pi-dcp.json"),
    JSON.stringify({ locator: { mode: "seq" }, inlineReferences: { enabled: true } }),
  );
  const sm = SessionManager.inMemory(legacyDir);
  const ctx = { cwd: legacyDir, sessionManager: sm, hasUI: false };
  runtime.appendEntry = (type, data) => sm.appendCustomEntry(type, data);

  await hookOn(ctx, "session_start");
  const tool = ext.tools.get("compress").definition;
  assert.ok(tool.parameters.properties.startId);
  assert.ok(tool.parameters.properties.endId);
  assert.equal(tool.parameters.properties.start, undefined);

  const a = sm.appendMessage({ role: "user", content: "private original", timestamp: 1 });
  const b = sm.appendMessage({ role: "user", content: "retained", timestamp: 2 });
  sm.appendContextEdit(a, { content: "edited only" });
  assert.match(await projectOn(sm, ctx), /edited only/);
  const call = { type: "toolCall", id: "fold", name: "compress", arguments: {} };
  sm.appendMessage({ role: "assistant", content: [call], stopReason: "toolUse", timestamp: 3 });
  const result = await tool.execute(
    call.id,
    { startId: "m1", endId: "m2", title: "topic", summary: "![[m1]]: ![[match(m1, /edited/)]]" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(result.details.ok, true, JSON.stringify(result));
  assert.equal(sm.getLeafEntry().data.summary, "edited only: edited");
  assert.deepEqual(
    sm.getLeafEntry().data.children,
    [a, b].map((id) => ({ kind: "message", id })),
  );
  assert.equal(result.details.inlineDiagnostics, undefined);
  const folded = await projectOn(sm, ctx);
  assert.match(folded, /DCP Block #b1/);
  assert.doesNotMatch(folded, /private original|retained/);
  sm.branch(b);
  await hookOn(ctx, "session_tree");
  assert.match(await projectOn(sm, ctx), /private original/);
  sm.appendCompaction("compacted", b, 2000);
  const compacted = await projectOn(sm, ctx);
  assert.doesNotMatch(compacted, /private original|@m1@|DCP Block/);
  assert.match(compacted, /@m2@/);
  await hookOn(ctx, "session_shutdown");
  console.log(
    "Pi manifest, Jiti, default line-prefix + dynamic seq override, edited inline fold + regex worker, branch and compaction OK",
  );
} finally {
  rmSync(home, { recursive: true, force: true });
}
