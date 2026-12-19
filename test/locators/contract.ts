import * as os from "node:os";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { compress } from "../../src/compression.ts";
import {
  DCP_SYSTEM_PROMPT,
  DEFAULT_PI_DCP_CONFIG,
  formatPressureNudge,
  type LocatorMode,
  type PiDcpConfig,
} from "../../src/config.ts";
import { buildCleanSlotBodies, type CleanSlotBody } from "../../src/locator.ts";
import { buildBlockPlaceholderText } from "../../src/projection.ts";
import { ranges } from "../../src/ranges.ts";
import { DcpSession } from "../../src/session.ts";
import type {
  ExcerptSpec,
  LocatorParams,
  LocatorStrategy,
  LocatorStrategyContext,
} from "../../src/locators/types.ts";
import { hasZeroInjectionLeak } from "../../src/locators/types.ts";
import { assistantMsg, msg, textOf, toolResultMsg, userMsg } from "../helpers.ts";

const ANY_MARKER_LEAK_RE =
  /(?:@[a-z0-9]+@|#[a-z0-9]+|(?:^|[^a-z0-9])m[0-9]+|[^a-z0-9]b[0-9]+|mN|bK)/i;

interface Harness {
  sm: SessionManager;
  session: DcpSession;
  ctx: ExtensionContext;
  config: PiDcpConfig;
  append: (m: AgentMessage) => void;
  appendCompressCall: (callId: string) => void;
  projectNow: () => AgentMessage[];
}

function makeHarness(
  mode: LocatorMode,
  inlineReferences: PiDcpConfig["inlineReferences"] = {
    enabled: true,
    allowSelf: false,
    mode: "structured",
  },
): Harness {
  const sm = SessionManager.inMemory();
  const config: PiDcpConfig = {
    ...DEFAULT_PI_DCP_CONFIG,
    inlineReferences,
    locator: { ...DEFAULT_PI_DCP_CONFIG.locator, mode },
  };
  const pi = {
    appendEntry: (customType: string, data: unknown) => sm.appendCustomEntry(customType, data),
    getActiveTools: () => ["compress", "codemode"],
  } as unknown as ExtensionAPI;
  const session = new DcpSession(pi, config);
  const ctx = {
    cwd: os.tmpdir(),
    sessionManager: sm,
    model: { provider: "openai", id: "gpt-5" },
    hasUI: false,
    getContextUsage: () => undefined,
  } as unknown as ExtensionContext;
  const append = (m: AgentMessage) =>
    sm.appendMessage(m as Parameters<SessionManager["appendMessage"]>[0]);
  const appendCompressCall = (callId: string) =>
    append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: "compress", arguments: {} }],
      }),
    );
  const projectNow = () => {
    const input = sm.buildSessionContext().messages;
    return session.context(ctx, input)?.messages ?? input;
  };
  return { sm, session, ctx, config, append, appendCompressCall, projectNow };
}

function seedHarness(h: Harness): void {
  h.append(userMsg("Contract fixture alpha checkout latency investigation marker"));
  h.append(assistantMsg("Contract fixture beta database pool contention analysis"));
  h.append(userMsg("Contract fixture gamma billing cache stale marker"));
  h.append(
    msg({
      role: "assistant",
      content: [
        { type: "text", text: "Contract fixture delta preparing pair tool call" },
        { type: "toolCall", id: "call_pair_1", name: "read", arguments: { path: "x.ts" } },
      ],
    }) as AgentMessage,
  );
  h.append(
    toolResultMsg({
      toolCallId: "call_pair_1",
      toolName: "read",
      text: "Contract fixture epsilon tool result payload marker",
    }),
  );
  h.append(assistantMsg("Contract fixture zeta resolved all issues marker"));
  h.appendCompressCall("cmp_contract");
  h.projectNow();
}

function buildContext(strategy: LocatorStrategy, h: Harness): LocatorStrategyContext {
  const view = ranges(h.session.history(h.ctx), "cmp_contract");
  const cleanBodies = buildCleanSlotBodies(view.state, h.session.readable(h.ctx), strategy.id);
  return {
    view,
    cleanBodies,
    slots: view.slots,
    limit: view.limit,
    visibleBlocks: h.session.readable(h.ctx),
  };
}

const safeBodies = (s: LocatorStrategyContext): CleanSlotBody[] =>
  s.cleanBodies.filter((b) => b.locatable && b.slotIndex < s.limit);

function rangeParams(
  strategy: LocatorStrategy,
  start: unknown,
  end: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const [sk, ek] = strategy.rangeParamNames;
  return {
    [sk]: start,
    [ek]: end,
    title: "Contract summary",
    summary: "Contract summary retaining fixture decision.",
    ...extra,
  };
}

function anchor(
  strategy: LocatorStrategy,
  body: CleanSlotBody,
  ctx: LocatorStrategyContext,
): unknown {
  return strategy.anchorForBody(body, ctx);
}

export function runLocatorContract(
  strategy: LocatorStrategy,
  _options: Record<string, unknown> = {},
): void {
  const setup = () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    return { h, ctx, bodies: safeBodies(ctx) };
  };
  const zero = !strategy.injectsMarkers;

  it("contract: exposes identity and injection metadata", () => {
    expect(strategy.id).toBeTruthy();
    expect(strategy.canonicalId).toBeTruthy();
    expect(strategy.aliases.length).toBeGreaterThan(0);
    expect(strategy.supportsExcerpts).toBe(true);
  });

  it("contract: system prompt has no leaked markers and respects allowSelf=false", () => {
    for (const mode of ["off", "structured", "inline"] as const) {
      const p = strategy.formatPrompt({ inlineMode: mode, allowSelf: false });
      expect(p).not.toContain("![[self]]");
      if (zero) expect(hasZeroInjectionLeak(p)).toBe(false);
    }
  });

  it("contract: prompt budget for off mode is within 15% of seq baseline", () => {
    const p = strategy.formatPrompt({ inlineMode: "off", allowSelf: false });
    const ratio = Math.abs(p.length - DCP_SYSTEM_PROMPT.length) / DCP_SYSTEM_PROMPT.length;
    expect(ratio).toBeLessThanOrEqual(0.15);
  });

  it("contract: tool schema hides excerpts and self hints when off", () => {
    const spec = strategy.buildToolSchema({ inlineMode: "off", allowSelf: false });
    const json = JSON.stringify(spec.parameters);
    expect(json).not.toContain("excerpts");
    expect(spec.description).not.toContain("![[");
    expect(spec.description).not.toContain("excerpt");
  });

  it("contract: tool schema exposes excerpts in structured mode and respects allowSelf", () => {
    const off = strategy.buildToolSchema({ inlineMode: "structured", allowSelf: false });
    const structured = strategy.buildToolSchema({ inlineMode: "structured", allowSelf: false });
    expect(JSON.stringify(off.parameters)).not.toContain("![[self]]");
    expect(JSON.stringify(structured.parameters)).toContain("excerpts");
    expect(structured.description).not.toContain("![[self]]");
  });
  it("contract: strict inlineMode prompt and schema isolation", () => {
    const allowSelf = false;
    const offPrompt = strategy.formatPrompt({ inlineMode: "off", allowSelf });
    const offSchema = strategy.buildToolSchema({ inlineMode: "off", allowSelf });
    expect(offPrompt).not.toMatch(/excerpt/i);
    expect(offPrompt).not.toContain("![");
    expect(JSON.stringify(offSchema.parameters)).not.toMatch(/excerpt/i);
    expect(JSON.stringify(offSchema)).not.toContain("![");
    expect(offSchema.description).not.toMatch(/excerpt/i);
    expect(offSchema.description).not.toContain("![");
    expect(offPrompt).not.toContain("![[self]]");
    expect(JSON.stringify(offSchema)).not.toContain("![[self]]");

    const structuredPrompt = strategy.formatPrompt({ inlineMode: "structured", allowSelf });
    const structuredSchema = strategy.buildToolSchema({ inlineMode: "structured", allowSelf });
    const structuredJson = JSON.stringify(structuredSchema.parameters);
    expect(structuredPrompt).toContain("excerpts");
    expect(structuredPrompt).not.toContain("![");
    expect(structuredPrompt).not.toContain("![[self]]");
    expect(structuredSchema.description).toMatch(/excerpt/i);
    expect(structuredSchema.description).not.toContain("![");
    expect(structuredJson).toContain("excerpts");
    expect(structuredJson).toContain("lineContains");
    expect(structuredJson).toContain("pattern");
    expect(structuredJson).toContain("flags");
    expect(structuredJson).not.toContain('"source"');
    expect(structuredJson).not.toContain("sourceOccurrence");
    expect(structuredJson).not.toContain("![");
    expect(structuredJson).not.toContain("![[self]]");
    expect(structuredJson).not.toMatch(/(?:@[a-z0-9]+@|#[a-z0-9]+)/i);

    const inlinePrompt = strategy.formatPrompt({ inlineMode: "inline", allowSelf });
    const inlineSchema = strategy.buildToolSchema({ inlineMode: "inline", allowSelf });
    const inlineJson = JSON.stringify(inlineSchema.parameters);
    expect(inlinePrompt).not.toMatch(/excerpt/i);
    expect(inlinePrompt).toContain("quote");
    expect(inlinePrompt).toMatch(/match\(/);
    expect(inlinePrompt).not.toContain("![[self]]");
    expect(inlineSchema.description).not.toMatch(/excerpt/i);
    expect(inlineJson).not.toMatch(/excerpt/i);
    expect(inlineJson).not.toContain('"source"');
    expect(inlineJson).not.toContain("sourceOccurrence");
    expect(inlineJson).not.toContain("![[self]]");
  });

  it("contract: anchorForBody resolves uniquely to its own slot", () => {
    const { ctx, bodies } = setup();
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    const body = bodies[0];
    const ref = anchor(strategy, body, ctx);
    const res = strategy.resolveRef(ref, undefined, ctx, new Set([body.slotIndex]));
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.slotIndex).toBe(body.slotIndex);
  });

  it("contract: single range compress succeeds and produces a block", async () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    const bodies = safeBodies(ctx);
    const res = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(
        strategy,
        anchor(strategy, bodies[0], ctx),
        anchor(strategy, bodies[1], ctx),
      ) as never,
    );
    expect(res.details.ok).toBe(true);
    if (res.details.ok) expect(res.details.depth).toBe(0);
  });

  it("contract: dual-anchor or occurrence disambiguation succeeds", async () => {
    const { ctx, bodies } = setup();
    if (strategy.supportsDualAnchor) {
      const body = bodies[0];
      const first = anchor(strategy, body, ctx);
      const second = anchor(strategy, bodies[1], ctx);
      const start = Array.isArray(first) ? first : [first, second];
      const res = strategy.resolveRange(
        rangeParams(strategy, start, anchor(strategy, bodies.at(-1)!, ctx)) as LocatorParams,
        ctx,
      );
      expect(res.ok).toBe(true);
    } else {
      const body = bodies[0];
      const res = strategy.resolveRef(
        [anchor(strategy, body, ctx)],
        "earliest",
        ctx,
        new Set([body.slotIndex]),
      );
      expect(res.ok).toBe(true);
    }
  });

  it("contract: start cutting a toolCall/toolResult pair is rejected with recovery", async () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    const bodies = safeBodies(ctx);
    const toolBody = bodies.find((b) => b.role === "toolResult");
    expect(toolBody).toBeTruthy();
    const start = anchor(strategy, toolBody!, ctx);
    const end = anchor(strategy, bodies.at(-1)!, ctx);
    const res = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(strategy, start, end) as never,
    );
    expect(res.details.ok).toBe(false);
    if (zero) expect(res.content[0].text.toLowerCase()).toContain("range");
  });

  it("contract: reversed range is rejected", async () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    const bodies = safeBodies(ctx);
    const res = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(
        strategy,
        anchor(strategy, bodies.at(-1)!, ctx),
        anchor(strategy, bodies[0], ctx),
      ) as never,
    );
    expect(res.details.ok).toBe(false);
  });

  it("contract: metadata anchors are rejected", () => {
    const { ctx } = setup();
    for (const bad of [
      "[DCP Block #b1 | depth:0]",
      "<dcp-system-reminder>x</dcp-system-reminder>",
    ]) {
      const res = strategy.resolveRange(rangeParams(strategy, bad, bad) as LocatorParams, ctx);
      expect(res.ok).toBe(false);
    }
  });

  it("contract: missing anchors fail with errors", () => {
    const { ctx } = setup();
    const res = strategy.resolveRange(
      rangeParams(
        strategy,
        "zzzz-no-such-contract-anchor-9999",
        "zzzz-no-such-contract-anchor-8888",
      ) as LocatorParams,
      ctx,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect((res.errors ?? []).length).toBeGreaterThan(0);
  });

  it("contract: error recovery is non-empty and marker-clean for zero-injection", () => {
    const { ctx, bodies } = setup();
    const rec = strategy.formatErrorRecovery({
      kind: "rangeBoundary",
      reason: "Selected range splits a toolCall/toolResult pair",
      startBody: bodies[0],
      endBody: bodies[1],
      safeBodies: bodies,
    });
    expect(rec.trim().length).toBeGreaterThan(0);
    if (zero) expect(hasZeroInjectionLeak(rec)).toBe(false);
  });

  it("contract: resolveRef enforces within-range restriction", () => {
    const { ctx, bodies } = setup();
    const body = bodies[0];
    const ref = anchor(strategy, body, ctx);
    const res = strategy.resolveRef(ref, undefined, ctx, new Set());
    expect(res.ok).toBe(false);
  });

  it("contract: structured excerpt lineContains extracts verbatim lines", () => {
    const { ctx, bodies } = setup();
    const body = bodies[0];
    const line = body.text.split(/\r?\n/).find((l) => l.trim().length >= 8)!;
    const spec: ExcerptSpec = { ref: anchor(strategy, body, ctx), lineContains: line };
    const res = strategy.extractExcerpt(spec, ctx.slots.slice(0, ctx.view.limit), ctx);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.lines).toContain(line);
  });

  it("contract: structured excerpt pattern requires async and scoped regex stays on the matched entry", async () => {
    const { ctx, bodies } = setup();
    const body = bodies[0];
    const slots = ctx.slots.slice(0, ctx.view.limit);
    const firstLine = body.text
      .split(/\r?\n/)
      .find((l) => l.trim().length > 0)!
      .trim();
    const escaped = firstLine
      .split("")
      .map((ch) => (".*+?^${}()|[]\\".includes(ch) ? "\\" + ch : ch))
      .join("");
    const pattern = "^" + escaped + "$";
    const syncRes = strategy.extractExcerpt(
      { ref: anchor(strategy, body, ctx), pattern, flags: "gm" },
      slots,
      ctx,
    );
    expect(syncRes.ok).toBe(false);
    if (!syncRes.ok) expect(syncRes.code).toBe("excerpt-regex-requires-async");
    expect(strategy.extractExcerptAsync).toBeDefined();
    const asyncRes = await strategy.extractExcerptAsync!(
      { ref: anchor(strategy, body, ctx), pattern, flags: "gm" },
      slots,
      ctx,
    );
    expect(asyncRes.ok).toBe(true);
    if (asyncRes.ok) expect(asyncRes.lines).toContain(firstLine);
    const crossBody = await strategy.extractExcerptAsync!(
      { ref: anchor(strategy, body, ctx), pattern: "database pool" },
      slots,
      ctx,
    );
    expect(crossBody.ok).toBe(false);
    if (!crossBody.ok) expect(crossBody.code).toContain("regex");
  });

  it("contract: structured excerpt from/to extracts verbatim fragment", () => {
    const { ctx, bodies } = setup();
    const body = bodies[0];
    const text = body.text;
    const from = text.slice(0, 12);
    const to = text.slice(Math.max(12, text.length - 12));
    const res = strategy.extractExcerpt(
      { ref: anchor(strategy, body, ctx), from, to },
      ctx.slots.slice(0, ctx.view.limit),
      ctx,
    );
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.lines[0]).toContain(from);
  });

  it("contract: structured excerpt fails closed when line is absent", () => {
    const { ctx, bodies } = setup();
    const res = strategy.extractExcerpt(
      { ref: anchor(strategy, bodies[0], ctx), lineContains: "NO_SUCH_LINE_TOKEN_777" },
      ctx.slots.slice(0, ctx.view.limit),
      ctx,
    );
    expect(res.ok).toBe(false);
  });

  it("contract: compress with structured excerpt appends verbatim excerpt", async () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    const bodies = safeBodies(ctx);
    const line = bodies[0].text.split(/\r?\n/)[0];
    const res = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(
        strategy,
        anchor(strategy, bodies[0], ctx),
        anchor(strategy, bodies.at(-1)!, ctx),
        {
          excerpts: [{ ref: anchor(strategy, bodies[0], ctx), lineContains: line }],
        },
      ) as never,
    );
    expect(res.details.ok).toBe(true);
    expect(JSON.stringify([...(h.session.readable(h.ctx) ?? new Map()).values()])).toContain(line);
  });

  it("contract: allowSelf=false runtime rejects ![[self]]", async () => {
    const h = makeHarness(strategy.id, { enabled: true, allowSelf: false, mode: "inline" });
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    const bodies = safeBodies(ctx);
    const res = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(strategy, anchor(strategy, bodies[0], ctx), anchor(strategy, bodies[1], ctx), {
        summary: "![[self]]",
      }) as never,
    );
    expect(res.details.ok).toBe(false);
    expect(res.content[0].text.toLowerCase()).toContain("self");
  });

  it("contract: pressure nudge with allowSelf=false omits self hint and leaks no markers", () => {
    const { ctx } = setup();
    const snap = strategy.renderSpaceSnapshot(ctx.view, ctx.cleanBodies, {
      includePriority: false,
    });
    const nudge = formatPressureNudge({
      triggerKind: "soft",
      rawTokens: 90_000,
      softTarget: 80_000,
      ceiling: 100_000,
      idSpaceSnapshot: snap,
      inlineReferencesEnabled: true,
      allowSelf: false,
      codemodeActive: true,
      locatorMode: strategy.id,
    });
    expect(nudge).not.toContain("![[self]]");
    if (zero) expect(hasZeroInjectionLeak(nudge)).toBe(false);
  });

  it("contract: space snapshot and recall formatting are marker-clean", () => {
    const { ctx } = setup();
    const snap = strategy.renderSpaceSnapshot(ctx.view, ctx.cleanBodies, {
      includePriority: true,
      heading: "--- Current Timeline ---",
    });
    expect(snap.length).toBeGreaterThan(0);
    if (zero) expect(hasZeroInjectionLeak(snap)).toBe(false);
    const fmt = strategy.formatRecall();
    const text = [
      fmt.blockHeading({ alias: "b1", title: "Contract" }),
      fmt.blockBulletPrefix({ alias: "b1", title: "Contract" }),
      fmt.msgPrefix("m1"),
      fmt.activeMarker("m1"),
    ].join("|");
    if (zero) expect(hasZeroInjectionLeak(text)).toBe(false);
    else expect(text.length).toBeGreaterThan(0);
  });

  it("contract: block placeholder and tagMessage respect injection contract", () => {
    const sample = {
      alias: "b1",
      depth: 0,
      priority: 3,
      coveredMessageCount: 2,
      title: "Contract Block",
      summary: "Contract summary.",
    };
    const placeholder = strategy.blockPlaceholder(sample);
    expect(placeholder).toContain("Contract Block");
    if (zero) expect(placeholder).not.toMatch(/@m\d+@|@[a-z0-9]{4}@|#b\d+\b/);
    else expect(placeholder).toMatch(/DCP Block #/);
    const original = userMsg("Contract echo body");
    const tagged = strategy.tagMessage(original as never, "m1");
    if (zero) expect(tagged).toBe(original);
    else expect(textOf(tagged as never)).toContain("@");
  });

  it("contract: strip echo removes metadata reminder and keeps body text", () => {
    const input =
      "Keep this summary\n[DCP Block | depth:0 | priority:3 | covers 2 msgs | Old]\n<dcp-system-reminder>remove me</dcp-system-reminder>";
    const out = strategy.stripEchoString(input);
    expect(out).toContain("Keep this summary");
    expect(out).not.toContain("dcp-system-reminder");
  });

  it("contract: projection after compress stays marker-clean for zero-injection", async () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    const ctx = buildContext(strategy, h);
    const bodies = safeBodies(ctx);
    const res = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(
        strategy,
        anchor(strategy, bodies[0], ctx),
        anchor(strategy, bodies[1], ctx),
      ) as never,
    );
    expect(res.details.ok).toBe(true);
    const projected = h.projectNow();
    expect(projected.length).toBeGreaterThan(0);
    if (zero) {
      for (const m of projected) expect(textOf(m)).not.toMatch(ANY_MARKER_LEAK_RE);
      expect(textOf(projected[0])).toContain("[DCP Block | depth:0");
    }
  });

  it("contract: depth-1 refold combines a block and a message", async () => {
    const h = makeHarness(strategy.id);
    seedHarness(h);
    let ctx = buildContext(strategy, h);
    let bodies = safeBodies(ctx);
    const first = await compress(
      h.session,
      h.ctx,
      "cmp_contract",
      rangeParams(
        strategy,
        anchor(strategy, bodies[0], ctx),
        anchor(strategy, bodies[0], ctx),
      ) as never,
    );
    if (!first.details.ok) {
      const first2 = await compress(
        h.session,
        h.ctx,
        "cmp_contract",
        rangeParams(
          strategy,
          anchor(strategy, bodies[0], ctx),
          anchor(strategy, bodies[1], ctx),
        ) as never,
      );
      expect(first2.details.ok).toBe(true);
    }
    // create a new call boundary for the next view
    h.appendCompressCall("cmp_refold");
    h.projectNow();
    ctx = buildContext(strategy, h);
    // buildContext uses cmp_contract view; recompute using new call id
    const view2 = ranges(h.session.history(h.ctx), "cmp_refold");
    const clean2 = buildCleanSlotBodies(view2.state, h.session.readable(h.ctx), strategy.id);
    const ctx2: LocatorStrategyContext = {
      view: view2,
      cleanBodies: clean2,
      slots: view2.slots,
      limit: view2.limit,
      visibleBlocks: h.session.readable(h.ctx),
    };
    bodies = safeBodies(ctx2);
    const block = bodies.find((b) => b.kind === "block");
    const nextMsg = bodies.find(
      (b) => b.kind === "message" && b.slotIndex > (block?.slotIndex ?? -1),
    );
    expect(block).toBeTruthy();
    expect(nextMsg).toBeTruthy();
    const singleBlock = await compress(
      h.session,
      h.ctx,
      "cmp_refold",
      rangeParams(
        strategy,
        anchor(strategy, block!, ctx2),
        anchor(strategy, block!, ctx2),
      ) as never,
    );
    expect(singleBlock.details.ok).toBe(false);
    const refold = await compress(
      h.session,
      h.ctx,
      "cmp_refold",
      rangeParams(
        strategy,
        anchor(strategy, block!, ctx2),
        anchor(strategy, nextMsg!, ctx2),
      ) as never,
    );
    expect(refold.details.ok).toBe(true);
    if (refold.details.ok) expect(refold.details.depth).toBe(1);
  });
}

export default runLocatorContract;
