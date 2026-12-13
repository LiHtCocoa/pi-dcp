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
  writeFileSync(
    join(home, ".pi", "pi-dcp.json"),
    JSON.stringify({ inlineReferences: { enabled: true } }),
  );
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
  const tool = ext.tools.get("compress").definition;
  const sm = SessionManager.inMemory(home);
  const ctx = { cwd: home, sessionManager: sm, hasUI: false };
  runtime.appendEntry = (type, data) => sm.appendCustomEntry(type, data);
  runtime.getActiveTools = () => ["compress"];
  async function hook(type, data = {}) {
    const handlers = ext.handlers.get(type);
    assert.equal(handlers?.length, 1, type);
    return handlers[0]({ type, ...data }, ctx);
  }
  async function project() {
    const { messages } = sm.buildSessionContext();
    return JSON.stringify((await hook("context_with_system", { messages })).messages);
  }
  await hook("session_start");
  const a = sm.appendMessage({ role: "user", content: "private original", timestamp: 1 });
  const b = sm.appendMessage({ role: "user", content: "retained", timestamp: 2 });
  sm.appendContextEdit(a, { content: "edited only" });
  assert.match(await project(), /edited only/);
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
  const folded = await project();
  assert.match(folded, /DCP Block #b1/);
  assert.doesNotMatch(folded, /private original|retained/);
  sm.branch(b);
  await hook("session_tree");
  assert.match(await project(), /private original/);
  sm.appendCompaction("compacted", b, 2000);
  const compacted = await project();
  assert.doesNotMatch(compacted, /private original|@m1@|DCP Block/);
  assert.match(compacted, /@m2@/);
  await hook("session_shutdown");
  console.log("Pi manifest, Jiti, edited inline fold + regex worker, branch and compaction OK");
} finally {
  rmSync(home, { recursive: true, force: true });
}
