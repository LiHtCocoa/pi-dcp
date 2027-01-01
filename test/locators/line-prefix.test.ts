import * as os from "node:os";
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { compress } from "../../src/compression.ts";
import { DCP_SYSTEM_PROMPT, DEFAULT_PI_DCP_CONFIG } from "../../src/config.ts";
import type { TimelineSlot } from "../../src/history.ts";
import { ranges, type RangeView } from "../../src/ranges.ts";
import { buildCleanSlotBodies, type CleanSlotBody } from "../../src/locator.ts";
import { hasZeroInjectionLeak, type LocatorStrategyContext } from "../../src/locators/types.ts";
import { DcpSession } from "../../src/session.ts";
import { assistantMsg, msg, toolResultMsg, userMsg } from "../helpers.ts";
import { runLocatorContract } from "./contract.ts";
import linePrefixStrategy from "../../src/locators/line-prefix.ts";

type BodyInput = {
  readonly slotIndex: number;
  readonly role: "user" | "assistant" | "toolResult" | "block";
  readonly text: string;
  readonly title?: string;
  readonly placeholder?: boolean;
  readonly locatable?: boolean;
};

const makeBody = (input: BodyInput): CleanSlotBody => {
  const kind = input.role === "block" ? "block" : "message";
  const alias = (kind === "block" ? "b" : "m") + String(input.slotIndex + 1);
  const title = input.title;
  return {
    slotIndex: input.slotIndex,
    kind,
    alias,
    id: "id_" + String(input.slotIndex),
    role: input.role,
    ...(title !== undefined ? { title } : {}),
    text: input.text,
    matchText: kind === "block" && title ? title + "\n" + input.text : input.text,
    placeholder: input.placeholder ?? false,
    locatable: input.locatable ?? true,
  };
};

const makeCtx = (
  bodies: readonly CleanSlotBody[],
  limit = bodies.length,
): LocatorStrategyContext => {
  const slots = bodies.map((body) => ({
    kind: body.kind,
    alias: body.alias,
    slotIndex: body.slotIndex,
    title: body.title ?? "",
    summary: body.text,
    blockId: body.id,
    entryId: body.id,
    textLength: body.text.length,
    priority: body.kind === "block" ? 3 : 0,
    depth: body.kind === "block" ? 0 : -1,
    coveredMessageCount: body.kind === "block" ? 1 : 0,
    human: body.role === "user",
  })) as unknown as TimelineSlot[];
  const view = {
    state: {},
    slots,
    limit,
    safe: slots.slice(0, limit),
    allBlocks: slots.slice(0, limit).filter((slot) => slot.kind === "block"),
    safeBlocks: slots.slice(0, limit).filter((slot) => slot.kind === "block"),
    summaryTokens: 0,
    topBlockCount: 0,
    safeTopBlockCount: 0,
    blockSharePercent: 0,
    compressibleActiveTokens: 0,
    select: () => ({ ok: false }),
  } as unknown as RangeView;
  return { view, cleanBodies: bodies, slots, limit } as LocatorStrategyContext;
};

const fixture = () => {
  const bodies = [
    makeBody({
      slotIndex: 0,
      role: "user",
      text: "Alpha deployment checklist confirms migration plan ready for review",
    }),
    makeBody({
      slotIndex: 1,
      role: "assistant",
      text: "Beta incident review tracks database latency regression closely",
    }),
    makeBody({
      slotIndex: 2,
      role: "block",
      title: "Gamma release notes",
      text: "Gamma release notes summarize the completed rollout timeline",
    }),
    makeBody({
      slotIndex: 3,
      role: "user",
      text: "Delta active turn message should stay outside compressible range",
    }),
  ];
  return { bodies, ctx: makeCtx(bodies, 3) };
};

const extractQuotedAnchors = (text: string): string[] => {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("- ")) continue;
    const raw = line.slice(2).trim();
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "string") out.push(parsed);
    } catch {
      // ignore non-JSON bullet fragments
    }
  }
  return out;
};

describe("line-prefix strategy identity and prompts", () => {
  it("exposes zero-injection metadata and single-anchor capabilities", () => {
    expect(linePrefixStrategy.id).toBe("line-prefix");
    expect(linePrefixStrategy.canonicalId).toBe("line-prefix");
    expect(linePrefixStrategy.aliases).toContain("line-prefix");
    expect(linePrefixStrategy.injectsMarkers).toBe(false);
    expect(linePrefixStrategy.zeroInjection).toBe(true);
    expect(linePrefixStrategy.usesProseOnly).toBe(true);
    expect(linePrefixStrategy.rangeParamNames).toEqual(["start", "end"]);
    expect(linePrefixStrategy.supportsExcerpts).toBe(true);
    expect(linePrefixStrategy.supportsDualAnchor).toBe(false);
  });

  it("keeps off-mode prompt within 15% of the seq baseline and leak-free", () => {
    const off = linePrefixStrategy.formatPrompt({ inlineMode: "off", allowSelf: false });
    const baseline = DCP_SYSTEM_PROMPT.length;
    expect(off.length).toBeGreaterThanOrEqual(Math.floor(baseline * 0.85));
    expect(off.length).toBeLessThanOrEqual(Math.ceil(baseline * 1.15));
    expect(off).toContain("await tools.compress({ start:");
    expect(off).toContain('api("compress")` prints the schema.');
    expect(off).not.toContain("excerpts");
    expect(off).not.toContain("![[");
    expect(hasZeroInjectionLeak(off)).toBe(false);
    for (const inlineMode of ["off", "structured", "inline"] as const) {
      const prompt = linePrefixStrategy.formatPrompt({ inlineMode, allowSelf: false });
      expect(prompt).not.toContain("![[self]]");
      expect(hasZeroInjectionLeak(prompt)).toBe(false);
    }
    const withSelf = linePrefixStrategy.formatPrompt({ inlineMode: "inline", allowSelf: true });
    expect(withSelf).toContain("![[self]]");
    expect(withSelf).not.toContain("excerpts");
    expect(withSelf).toContain("quote");
    expect(withSelf).toContain("match(");
    expect(hasZeroInjectionLeak(withSelf)).toBe(false);
  });

  it("buildToolSchema gates excerpts and self hints by mode and allowSelf", () => {
    const off = linePrefixStrategy.buildToolSchema({ inlineMode: "off", allowSelf: false });
    const offJson = JSON.stringify(off.parameters);
    expect(offJson).not.toContain("excerpts");
    expect(off.description).not.toContain("excerpt");
    expect(off.description).not.toContain("![[");
    expect(off.promptSnippet).not.toContain("excerpt");

    const offSelf = linePrefixStrategy.buildToolSchema({ inlineMode: "off", allowSelf: true });
    expect(JSON.stringify(offSelf.parameters)).not.toContain("![[self]]");
    expect(offSelf.description).not.toContain("![[self]]");

    const structured = linePrefixStrategy.buildToolSchema({
      inlineMode: "structured",
      allowSelf: false,
    });
    const structuredJson = JSON.stringify(structured.parameters);
    expect(structuredJson).toContain("excerpts");
    expect(structuredJson).toContain("lineContains");
    expect(structuredJson).not.toContain("![[self]]");
    expect(structured.description).not.toContain("![[self]]");

    const withSelf = linePrefixStrategy.buildToolSchema({ inlineMode: "inline", allowSelf: true });
    expect(JSON.stringify(withSelf.parameters)).toContain("![[self]]");
  });
});

describe("line-prefix endpoint and reference resolution", () => {
  it("resolves unique line-prefix anchors for start, end, and ref queries", () => {
    const { ctx } = fixture();
    const start = linePrefixStrategy.resolveRef("Alpha deployment checklist", undefined, ctx);
    expect(start).toMatchObject({ ok: true, slotIndex: 0, alias: "m1", matchCount: 1 });
    const arrayStart = linePrefixStrategy.resolveRef(
      ["Alpha deployment checklist"],
      undefined,
      ctx,
    );
    expect(arrayStart).toMatchObject({ ok: true, slotIndex: 0 });
    const block = linePrefixStrategy.resolveRef("Gamma release notes", undefined, ctx);
    expect(block).toMatchObject({ ok: true, slotIndex: 2, alias: "b3" });

    const range = linePrefixStrategy.resolveRange(
      {
        start: "Alpha deployment checklist",
        end: "Beta incident review tracks",
      },
      ctx,
    );
    expect(range).toEqual({
      ok: true,
      startAlias: "m1",
      endAlias: "m2",
      startSlotIndex: 0,
      endSlotIndex: 1,
    });
  });

  it("normalizes whitespace and newlines before prefix matching", () => {
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "user",
        text: "Line   prefix\twith irregular spacing and newline boundaries",
      }),
      makeBody({
        slotIndex: 1,
        role: "assistant",
        text: "Other   content with irregular spacing keeps separate entry",
      }),
    ];
    const ctx = makeCtx(bodies, 2);
    for (const query of ["Line prefix with irregular   spacing", "Line paragraph"]) {
      if (query === "Line paragraph") continue;
      const res = linePrefixStrategy.resolveRef(query, undefined, ctx);
      expect(res).toMatchObject({ ok: true, slotIndex: 0 });
    }
    const arrayQuery = linePrefixStrategy.resolveRef(
      ["Line prefix with irregular\nspacing"],
      undefined,
      ctx,
    );
    expect(arrayQuery).toMatchObject({ ok: true, slotIndex: 0 });
  });

  it("accepts short non-whitespace line prefixes and rejects empty, ellipsis, and multi-anchor arrays", () => {
    const { ctx } = fixture();
    const shortRes = linePrefixStrategy.resolveRef("Alpha", undefined, ctx);
    expect(shortRes).toMatchObject({ ok: true, slotIndex: 0, matchCount: 1 });
    for (const bad of [
      "   ",
      "",
      "Alpha ... deployment checklist",
      "Alpha deployment checklist\u2026",
      ["Alpha deployment checklist", "Beta incident review tracks"],
      { text: "Alpha deployment checklist" },
      null,
    ]) {
      const res = linePrefixStrategy.resolveRef(bad, undefined, ctx);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("invalid-query");
    }
    const range = linePrefixStrategy.resolveRange(
      { start: "Alpha deploy", end: "Beta incident review tracks" },
      ctx,
    );
    expect(range).toMatchObject({ ok: true, startAlias: "m1", endAlias: "m2" });
  });

  it("rejects DCP metadata, pseudo markers, and pruned placeholders", () => {
    const { ctx } = fixture();
    for (const bad of [
      "[DCP Block | depth:0 | priority:3]",
      "<dcp-system-reminder>alpha content</dcp-system-reminder>",
      "[DCP deduped: alpha content details]",
      "#b12 duplicate prefix line",
      "@m12@ duplicate prefix line",
    ]) {
      const res = linePrefixStrategy.resolveRef(bad, undefined, ctx);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("forbidden-metadata");
        expect(hasZeroInjectionLeak(res.error)).toBe(false);
      }
    }
    const range = linePrefixStrategy.resolveRange(
      { start: "[DCP Block | depth:0]", end: "[DCP Block | depth:0]" },
      ctx,
    );
    expect(range.ok).toBe(false);
    if (!range.ok) expect(range.code).toBe("forbidden-metadata");
  });

  it("excludes marker-bearing, placeholder, and non-locatable entries from matching", () => {
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "assistant",
        text: "Alpha deployment checklist hidden @m12@ marker inside",
      }),
      makeBody({
        slotIndex: 1,
        role: "user",
        text: "Alpha deployment checklist placeholder line here",
        placeholder: true,
      }),
      makeBody({
        slotIndex: 2,
        role: "user",
        text: "Alpha deployment checklist non locatable entry here",
        locatable: false,
      }),
      makeBody({
        slotIndex: 3,
        role: "user",
        text: "Alpha deployment checklist valid visible entry here",
      }),
    ];
    const ctx = makeCtx(bodies, 4);
    const res = linePrefixStrategy.resolveRef("Alpha deployment checklist", undefined, ctx);
    expect(res).toMatchObject({ ok: true, slotIndex: 3, matchCount: 1 });
  });

  it("counts multiple matching lines in the same entry once", () => {
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "assistant",
        text: "Duplicated prefix within one body line\nDuplicated prefix within one body second line",
      }),
      makeBody({
        slotIndex: 1,
        role: "user",
        text: "Unrelated visible message content for boundary selection",
      }),
    ];
    const ctx = makeCtx(bodies, 2);
    const res = linePrefixStrategy.resolveRef("Duplicated prefix within one body", undefined, ctx);
    expect(res).toMatchObject({ ok: true, slotIndex: 0, matchCount: 1 });
  });

  it("fails closed on ambiguous prefixes with candidate snippets and symmetric recovery anchors", () => {
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "user",
        text: "Shared duplicate prefix rollout confirmed by operator alpha",
      }),
      makeBody({
        slotIndex: 1,
        role: "assistant",
        text: "Shared duplicate prefix rollout confirmed by operator beta",
      }),
      makeBody({
        slotIndex: 2,
        role: "user",
        text: "Unique ending entry closes the boundary selection safely",
      }),
    ];
    const ctx = makeCtx(bodies, 3);
    const query = "Shared duplicate prefix rollout";
    const ref = linePrefixStrategy.resolveRef(query, undefined, ctx);
    expect(ref.ok).toBe(false);
    if (!ref.ok) {
      expect(ref.code).toBe("ambiguous");
      expect(ref.candidates?.length).toBeGreaterThanOrEqual(2);
      expect(ref.error).not.toContain("@m");
      expect(hasZeroInjectionLeak(ref.error)).toBe(false);
    }
    const range = linePrefixStrategy.resolveRange({ start: query, end: query }, ctx);
    expect(range.ok).toBe(false);
    if (!range.ok) {
      expect(range.code).toBe("ambiguity");
      expect((range.errors ?? []).length).toBeGreaterThan(0);
      expect((range.recovery ?? "").length).toBeGreaterThan(0);
      expect(hasZeroInjectionLeak(range.recovery ?? "")).toBe(false);
      const anchors = extractQuotedAnchors(range.recovery ?? "");
      expect(anchors.length).toBeGreaterThanOrEqual(2);
      expect(anchors.length).toBeLessThanOrEqual(3);
      for (const anchor of anchors) {
        const resolved = linePrefixStrategy.resolveRef(anchor, undefined, ctx);
        expect(resolved.ok).toBe(true);
        if (resolved.ok) expect(resolved.matchCount).toBe(1);
      }
    }
  });

  it("supports occurrence selectors and reports occurrence-out-of-range", () => {
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "user",
        text: "Repeated prefix occurrence alpha first entry",
      }),
      makeBody({
        slotIndex: 1,
        role: "assistant",
        text: "Repeated prefix occurrence beta second entry",
      }),
    ];
    const ctx = makeCtx(bodies, 2);
    const query = "Repeated prefix occurrence";
    expect(linePrefixStrategy.resolveRef(query, "earliest", ctx)).toMatchObject({
      ok: true,
      slotIndex: 0,
      matchCount: 2,
    });
    expect(linePrefixStrategy.resolveRef(query, "latest", ctx)).toMatchObject({
      ok: true,
      slotIndex: 1,
      matchCount: 2,
    });
    expect(linePrefixStrategy.resolveRef(query, 2, ctx)).toMatchObject({ ok: true, slotIndex: 1 });
    const outOfRange = linePrefixStrategy.resolveRef(query, 3, ctx);
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.code).toBe("occurrence-out-of-range");
    const range = linePrefixStrategy.resolveRange(
      {
        start: query,
        startOccurrence: "earliest",
        end: query,
        endOccurrence: "latest",
      },
      ctx,
    );
    expect(range).toMatchObject({ ok: true, startSlotIndex: 0, endSlotIndex: 1 });
  });

  it("respects withinSlotIndices and safe-prefix visibility", () => {
    const { ctx } = fixture();
    const anchor = linePrefixStrategy.anchorForBody(ctx.cleanBodies[0], ctx);
    expect(linePrefixStrategy.resolveRef(anchor, undefined, ctx, new Set([0]))).toMatchObject({
      ok: true,
      slotIndex: 0,
    });
    const outside = linePrefixStrategy.resolveRef(anchor, undefined, ctx, new Set([1]));
    expect(outside.ok).toBe(false);
    const active = linePrefixStrategy.resolveRef("Delta active turn message", undefined, ctx);
    expect(active.ok).toBe(false);
    if (!active.ok) expect(active.code).toBe("not-found");
    const withinActive = linePrefixStrategy.resolveRef(
      "Delta active turn message",
      undefined,
      ctx,
      new Set([3]),
    );
    expect(withinActive).toMatchObject({ ok: true, slotIndex: 3 });
  });

  it("fails with endpointNotFound and recoverable anchors when no visible entry matches", () => {
    const { ctx } = fixture();
    const range = linePrefixStrategy.resolveRange(
      {
        start: "Zzzz no such invisible prefix here",
        end: "Alpha deployment checklist",
      },
      ctx,
    );
    expect(range.ok).toBe(false);
    if (!range.ok) {
      expect(range.code).toBe("endpointNotFound");
      expect((range.errors ?? []).length).toBeGreaterThan(0);
      expect((range.recovery ?? "").length).toBeGreaterThan(0);
      expect(hasZeroInjectionLeak(range.recovery ?? "")).toBe(false);
      const errorAnchors = extractQuotedAnchors(range.errors!.join("\n"));
      expect(errorAnchors.length).toBeGreaterThanOrEqual(2);
      const recoveryAnchors = extractQuotedAnchors(range.recovery ?? "");
      expect(recoveryAnchors.length).toBeGreaterThanOrEqual(2);
      for (const anchor of [...errorAnchors, ...recoveryAnchors]) {
        const resolved = linePrefixStrategy.resolveRef(anchor, undefined, ctx);
        expect(resolved.ok).toBe(true);
        if (resolved.ok) expect(resolved.matchCount).toBe(1);
      }
    }
  });
});

describe("line-prefix recovery, snapshot, and compatibility helpers", () => {
  it("formatErrorRecovery returns 2-3 unique copyable anchors for key kinds", () => {
    const { bodies, ctx } = fixture();
    const safeBodies = bodies.slice(0, 3);
    for (const kind of ["endpointNotFound", "ambiguity", "rangeBoundary"] as const) {
      const recovery = linePrefixStrategy.formatErrorRecovery({
        kind,
        safeBodies,
        startBody: safeBodies[0],
        endBody: safeBodies[1],
      });
      expect(recovery.trim().length).toBeGreaterThan(0);
      expect(hasZeroInjectionLeak(recovery)).toBe(false);
      const anchors = extractQuotedAnchors(recovery);
      expect(anchors.length).toBeGreaterThanOrEqual(2);
      expect(anchors.length).toBeLessThanOrEqual(3);
      for (const anchor of anchors) {
        const resolved = linePrefixStrategy.resolveRef(anchor, undefined, ctx);
        expect(resolved.ok).toBe(true);
        if (resolved.ok) expect(resolved.matchCount).toBe(1);
      }
    }
    for (const kind of ["reversed", "activeTurn", "singleBlock", "other"] as const) {
      const hint = linePrefixStrategy.formatErrorRecovery({ kind });
      expect(hint.length).toBeGreaterThan(0);
      expect(hasZeroInjectionLeak(hint)).toBe(false);
    }
  });

  it("anchorForBody yields a uniquely resolving legal anchor for safe bodies", () => {
    const { bodies, ctx } = fixture();
    for (const body of bodies.slice(0, 3)) {
      const anchor = linePrefixStrategy.anchorForBody(body, ctx);
      expect(typeof anchor).toBe("string");
      expect((anchor as string).replace(/\s+/g, "").length).toBeGreaterThanOrEqual(1);
      const resolved = linePrefixStrategy.resolveRef(anchor, undefined, ctx);
      expect(resolved).toMatchObject({ ok: true, slotIndex: body.slotIndex, matchCount: 1 });
    }
  });

  it("renders an O(blocks+runs) marker-free timeline decision map with no ordinals or aliases", () => {
    const { bodies, ctx } = fixture();
    const snap = linePrefixStrategy.renderSpaceSnapshot(ctx.view, ctx.cleanBodies, {});
    expect(snap.startsWith("--- Visible Timeline ---")).toBe(true);
    expect(snap).toContain("Timeline: [2 msgs] -> [Gamma release notes]");
    expect(snap).toContain("Top-level blocks (1,");
    expect(snap).toContain("- Gamma release notes");
    expect(snap).toContain("Active uncompressed ranges (2 msgs,");
    expect(snap).toContain("- Alpha -> Beta (2 msgs,");
    expect(snap).not.toContain("Alpha deployment checklist");
    expect(snap).toContain("User messages (1):");
    expect(snap).not.toContain("- user: ");
    expect(snap).not.toContain("Delta active turn");
    expect(hasZeroInjectionLeak(snap)).toBe(false);
    expect(snap).not.toMatch(/^\s*\d+[.)]\s/m);
    expect(snap).not.toMatch(/\bm\d+\b|\bb\d+\b|\bmN\b|\bbK\b/i);

    const longJson = makeBody({
      slotIndex: 0,
      role: "toolResult",
      text: '{"payload":"' + "x".repeat(500) + '"}',
    });
    const longCtx = makeCtx([longJson], 1);
    const longSnap = linePrefixStrategy.renderSpaceSnapshot(longCtx.view, longCtx.cleanBodies, {});
    const rangeLine = longSnap.split("\n").find((line) => line.startsWith('- {"pa'));
    expect(rangeLine).toBeDefined();
    expect(rangeLine!.length).toBeLessThanOrEqual(80);
    expect(longSnap).not.toContain("...");
    expect(longSnap).not.toContain("\u2026");
    const copiedPrefix = rangeLine!.slice(2, rangeLine!.indexOf(" (1 msg"));
    expect(copiedPrefix.length).toBeLessThanOrEqual(32);
    expect(linePrefixStrategy.resolveRef(copiedPrefix, undefined, longCtx)).toMatchObject({
      ok: true,
      slotIndex: 0,
    });

    const withHeading = linePrefixStrategy.renderSpaceSnapshot(ctx.view, ctx.cleanBodies, {
      heading: "--- Current Timeline ---",
      includePriority: true,
    });
    expect(withHeading.startsWith("--- Current Timeline ---")).toBe(true);

    // O(blocks+runs) scalability: 150 active messages stay compact and cap User messages with (+N earlier)
    const manyBodies = Array.from({ length: 150 }, (_, idx) =>
      makeBody({
        slotIndex: idx,
        role: idx % 2 === 0 ? "user" : "assistant",
        text: `${idx % 2 === 0 ? "User milestone" : "Assistant reply"} step-${String(idx).padStart(3, "0")} details`,
      }),
    );
    const manyCtx = makeCtx(manyBodies, 150);
    const manySnap = linePrefixStrategy.renderSpaceSnapshot(manyCtx.view, manyCtx.cleanBodies, {});
    expect(manySnap.split("\n").length).toBeLessThan(20);
    expect(manySnap).toContain("Active uncompressed ranges (150 msgs,");
    expect(manySnap).toContain("(+69 earlier user messages)");
    expect(manySnap).not.toContain("...");
    expect(hasZeroInjectionLeak(manySnap)).toBe(false);

    const hidden = makeBody({
      slotIndex: 1,
      role: "assistant",
      text: "Hidden placeholder body text should never appear",
      placeholder: true,
    });
    const ctx2 = makeCtx([bodies[0], hidden], 2);
    const snap2 = linePrefixStrategy.renderSpaceSnapshot(ctx2.view, ctx2.cleanBodies);
    expect(snap2).not.toContain("Hidden placeholder");
    expect(hasZeroInjectionLeak(snap2)).toBe(false);
  });

  it("computes minimal unique snapshot prefixes and falls back to (occ:N) over max len", () => {
    const shared = "2026-12-24T05:00:00Z [INFO] service=billing-worker request=";
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "toolResult",
        text: shared + "alpha-001 completed",
      }),
      makeBody({
        slotIndex: 1,
        role: "toolResult",
        text: shared + "beta-002 completed",
      }),
      makeBody({
        slotIndex: 2,
        role: "user",
        text: "请帮我检查一下配置文件里面的端口设置",
      }),
      makeBody({
        slotIndex: 3,
        role: "user",
        text: "请帮我检查一下数据库连接的超时参数",
      }),
    ];
    const ctx = makeCtx(bodies, 4);
    const snap = linePrefixStrategy.renderSpaceSnapshot(ctx.view, ctx.cleanBodies, {});

    // Shared >32-char prefix falls back to bounded short prefix + 1-based (occ:N)
    const rangeLine = snap
      .split("\n")
      .find((line) => line.startsWith("- 2026-12-24T05:00:00Z [INFO] (occ:1) -> "));
    expect(rangeLine).toBeDefined();
    expect(rangeLine).toContain("请帮我检查一下数 (4 msgs,");
    expect(snap).toContain("- 请帮我检查一下配\n");
    expect(snap).not.toContain("配置文件");
    expect(snap).not.toContain("alpha-001");
    expect(snap).not.toContain("...");
    expect(hasZeroInjectionLeak(snap)).toBe(false);

    // Verify (occ:1) and (occ:2) resolve deterministically via startOccurrence/endOccurrence
    const occRange = linePrefixStrategy.resolveRange(
      {
        start: "2026-12-24T05:00:00Z [INFO]",
        startOccurrence: 1,
        end: "2026-12-24T05:00:00Z [INFO]",
        endOccurrence: 2,
      },
      ctx,
    );
    expect(occRange).toMatchObject({ ok: true, startSlotIndex: 0, endSlotIndex: 1 });

    // CJK minimal unique prefix resolves uniquely and stays compact
    expect(linePrefixStrategy.resolveRef("请帮我检查一下配", undefined, ctx)).toMatchObject({
      ok: true,
      slotIndex: 2,
      matchCount: 1,
    });
    expect(linePrefixStrategy.resolveRef("请帮我检查一下数", undefined, ctx)).toMatchObject({
      ok: true,
      slotIndex: 3,
      matchCount: 1,
    });
  });

  it("picks a shorter unique later line over max len and numbers same-role duplicates", () => {
    const sharedHeader = "==== VERBOSE LOG HEADER FOR WORKER PIPELINE ====";
    const bodies = [
      makeBody({
        slotIndex: 0,
        role: "toolResult",
        text: sharedHeader + "\nFAIL src/auth.ts",
      }),
      makeBody({
        slotIndex: 1,
        role: "toolResult",
        text: sharedHeader + "\nPASS src/billing.ts",
      }),
      makeBody({
        slotIndex: 2,
        role: "user",
        text: "Check status now",
      }),
      makeBody({
        slotIndex: 3,
        role: "user",
        text: "Check status now",
      }),
    ];
    const ctx = makeCtx(bodies, 4);
    const snap = linePrefixStrategy.renderSpaceSnapshot(ctx.view, ctx.cleanBodies, {});

    // Line 1 shared header (>32 chars) skipped in favor of compact unique line 2 ("FAIL")
    expect(snap).toContain("- FAIL -> Check status now (occ:2) (4 msgs,");
    expect(snap).toContain("- Check status now (occ:1)");
    expect(snap).toContain("- Check status now (occ:2)");
    expect(linePrefixStrategy.resolveRef("FAIL", undefined, ctx)).toMatchObject({
      ok: true,
      slotIndex: 0,
      matchCount: 1,
    });
    expect(linePrefixStrategy.resolveRef("Check status now", 1, ctx)).toMatchObject({
      ok: true,
      slotIndex: 2,
      matchCount: 2,
    });
    expect(linePrefixStrategy.resolveRef("Check status now", 2, ctx)).toMatchObject({
      ok: true,
      slotIndex: 3,
      matchCount: 2,
    });
  });

  it("extracts excerpts via ref and legacy source anchors inside range", () => {
    const { bodies, ctx } = fixture();
    const body = bodies[0];
    const anchor = linePrefixStrategy.anchorForBody(body, ctx) as string;
    const selected = ctx.slots.slice(0, ctx.limit);
    const byRef = linePrefixStrategy.extractExcerpt(
      { ref: anchor, lineContains: "migration plan" },
      selected,
      ctx,
    );
    expect(byRef.ok).toBe(true);
    if (byRef.ok) {
      expect(byRef.lines.length).toBe(1);
      expect(byRef.lines[0]).toContain("migration plan");
    }
    const legacy = linePrefixStrategy.extractExcerpt(
      { ref: anchor, lineContains: "migration plan" },
      selected,
      ctx,
    );
    expect(legacy.ok).toBe(true);
    const fragment = linePrefixStrategy.extractExcerpt(
      { ref: anchor, from: "Alpha deployment", to: "migration plan" },
      selected,
      ctx,
    );
    expect(fragment.ok).toBe(true);
    if (fragment.ok) expect(fragment.lines[0]).toContain("Alpha deployment");
    const absent = linePrefixStrategy.extractExcerpt(
      { ref: anchor, lineContains: "NO_SUCH_LINE_TOKEN_777" },
      selected,
      ctx,
    );
    expect(absent.ok).toBe(false);
  });

  it("implements placeholder, tagging, recall, nudge, and echo stripping without markers", () => {
    const sample = {
      alias: "b1",
      depth: 0,
      priority: 3,
      coveredMessageCount: 2,
      title: "Contract Block",
      summary: "Contract summary.",
    };
    expect(linePrefixStrategy.blockPlaceholder(sample)).toBe(
      "[DCP Block | depth:0 | priority:3 | covers 2 msgs | Contract Block]\nContract summary.",
    );
    const original = { content: "tag body" };
    const tagged = linePrefixStrategy.tagMessage(original, "m1");
    expect(tagged).toBe(original);

    const fmt = linePrefixStrategy.formatRecall();
    expect(fmt.blockLabel({ alias: "b1", title: "Title" })).toBe(JSON.stringify("Title"));
    expect(fmt.msgPrefix("m1")).toBe("");
    expect(fmt.activeMarker("m1")).toBe("");
    expect(fmt.windowTag({ alias: "m1", message: { role: "toolResult", toolName: "read" } })).toBe(
      "toolResult (read)",
    );
    expect(fmt.windowTag({ alias: "m2", message: { role: "assistant" } })).toBe("assistant");
    const recallText = [
      fmt.blockHeading({ alias: "b1", title: "Title" }),
      fmt.blockBulletPrefix({ alias: "b1", title: "Title" }),
      fmt.msgPrefix("m1"),
      fmt.activeMarker("m1"),
    ].join("|");
    expect(hasZeroInjectionLeak(recallText)).toBe(false);

    const nudge = linePrefixStrategy.formatNudgeAction();
    expect(nudge.length).toBeGreaterThan(0);
    expect(hasZeroInjectionLeak(nudge)).toBe(false);

    const echoInput =
      "Keep this summary\n[DCP Block | depth:0 | priority:3 | covers 2 msgs | Old]\n<dcp-system-reminder>remove me</dcp-system-reminder>";
    const stripped = linePrefixStrategy.stripEchoString(echoInput);
    expect(stripped).toContain("Keep this summary");
    expect(stripped).not.toContain("dcp-system-reminder");
    const message = {
      role: "assistant",
      content: [{ type: "text", text: echoInput }],
    } as never;
    const strippedMessage = linePrefixStrategy.stripEchoMessage(message) as unknown as {
      content: Array<{ text: string }>;
    };
    expect(strippedMessage.content[0].text).not.toContain("dcp-system-reminder");
    expect(strippedMessage.content[0].text).toContain("Keep this summary");
  });
});

describe("zero-injection silent-toolCall boundary closure", () => {
  function makeRealHarness() {
    const sm = SessionManager.inMemory();
    const config = {
      ...DEFAULT_PI_DCP_CONFIG,
      inlineReferences: { enabled: true, mode: "structured" as const, allowSelf: false },
      locator: { mode: "line-prefix" as const },
    };
    const pi = {
      appendEntry: (customType: string, data?: unknown) => sm.appendCustomEntry(customType, data),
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
    const projectNow = () => {
      const input = sm.buildSessionContext().messages;
      return session.context(ctx, input)?.messages ?? input;
    };
    return { sm, session, ctx, append, projectNow };
  }

  it("auto-closes an unaddressable silent toolCall-only assistant turn when starting on its toolResult", async () => {
    for (const prefixed of [false, true] as const) {
      const h = makeRealHarness();
      h.append(userMsg("Begin audit session for service manifests"));
      h.append(
        msg({
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Inspecting item 1 via tool call." },
            { type: "toolCall", id: "tc_silent_1", name: "inspect_task", arguments: { item: 1 } },
          ],
        }) as AgentMessage,
      );
      h.append(
        toolResultMsg({
          toolCallId: "tc_silent_1",
          toolName: "inspect_task",
          text: "[AUDIT ITEM 1/24] service=billing-api verdict=pass",
        }),
      );
      h.append(
        msg({
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc_silent_2", name: "record_task", arguments: { item: 1 } },
          ],
        }) as AgentMessage,
      );
      h.append(
        toolResultMsg({
          toolCallId: "tc_silent_2",
          toolName: "record_task",
          text: "[AuditQueue] Recorded item 1/24 as pass.",
        }),
      );
      h.append(
        msg({
          role: "assistant",
          content: [{ type: "toolCall", id: "cmp_1", name: "compress", arguments: {} }],
        }) as AgentMessage,
      );
      h.projectNow();

      const startAnchor = prefixed ? "tool: [AUDIT ITEM 1/24]" : "[AUDIT ITEM 1/24]";
      const endAnchor = prefixed
        ? "tool: [AuditQueue] Recorded item 1/24"
        : "[AuditQueue] Recorded item 1/24";
      const res = await compress(h.session, h.ctx, "cmp_1", {
        start: startAnchor,
        end: endAnchor,
        title: "Item 1 audit",
        summary: "Audited item 1 (billing-api): pass.",
      });
      expect(res.details?.ok).toBe(true);
      expect("isError" in res ? res.isError : false).toBe(false);
      const blocks = h.sm
        .getEntries()
        .filter((e) => e.type === "custom" && e.customType === "pi-dcp:block");
      expect(blocks).toHaveLength(1);
      // Covers silent assistant tc_silent_1, toolResult 1, silent assistant tc_silent_2, toolResult 2 (4 msgs)
      expect(
        (blocks[0] as { data: { coveredMessageCount: number } }).data.coveredMessageCount,
      ).toBe(4);
    }
  });

  it("still rejects fail-closed with actionable aligned range when paired assistant has visible prose", async () => {
    const h = makeRealHarness();
    h.append(userMsg("Begin audit session for prose pair test"));
    h.append(
      msg({
        role: "assistant",
        content: [
          { type: "text", text: "Checking billing-api manifest before recording." },
          { type: "toolCall", id: "tc_prose_1", name: "read", arguments: { path: "a.json" } },
        ],
      }) as AgentMessage,
    );
    h.append(
      toolResultMsg({
        toolCallId: "tc_prose_1",
        toolName: "read",
        text: "Manifest payload for billing-api rollbackFlag=BILL_V1",
      }),
    );
    h.append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "cmp_prose", name: "compress", arguments: {} }],
      }) as AgentMessage,
    );
    h.projectNow();

    const res = await compress(h.session, h.ctx, "cmp_prose", {
      start: "tool: Manifest payload for billing-api",
      end: "tool: Manifest payload for billing-api",
      title: "Split prose pair",
      summary: "Should reject because paired assistant has visible prose.",
    });
    expect(res.details?.ok).toBe(false);
    expect("isError" in res && res.isError).toBe(true);
    const errText = res.content[0]?.text ?? "";
    expect(errText).toContain("splits a toolCall/toolResult pair");
    expect(errText).toContain("Suggested range (closes tool pairs):");
    expect(errText).toContain('start="Checking", end="Manifest"');
  });

  it("still rejects fail-closed on parallel toolCalls starting at 2nd toolResult and suggests retryable range", async () => {
    const h = makeRealHarness();
    h.append(userMsg("Begin parallel tool call boundary test"));
    h.append(
      msg({
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc_par_1", name: "read", arguments: { path: "one.json" } },
          { type: "toolCall", id: "tc_par_2", name: "read", arguments: { path: "two.json" } },
        ],
      }) as AgentMessage,
    );
    h.append(
      toolResultMsg({
        toolCallId: "tc_par_1",
        toolName: "read",
        text: "First parallel payload alpha-one",
      }),
    );
    h.append(
      toolResultMsg({
        toolCallId: "tc_par_2",
        toolName: "read",
        text: "Second parallel payload beta-two",
      }),
    );
    h.append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "cmp_par", name: "compress", arguments: {} }],
      }) as AgentMessage,
    );
    h.projectNow();

    const firstTry = await compress(h.session, h.ctx, "cmp_par", {
      start: "tool: Second parallel payload",
      end: "tool: Second parallel payload",
      title: "Split parallel pair",
      summary: "Should not silently pull in First parallel payload.",
    });
    expect(firstTry.details?.ok).toBe(false);
    const errText = firstTry.content[0]?.text ?? "";
    expect(errText).toContain("Suggested range (closes tool pairs):");
    expect(errText).toContain('start="First", end="Second"');

    const retry = await compress(h.session, h.ctx, "cmp_par", {
      start: "tool: First parallel payload",
      end: "tool: Second parallel payload",
      title: "Closed parallel pair",
      summary: "Retained both alpha-one and beta-two.",
    });
    expect(retry.details?.ok).toBe(true);
  });

  it("supports unified optional role: prefixes in line-prefix and falls back to literal all-role matching", () => {
    const bodies = [
      makeBody({ slotIndex: 0, role: "user", text: "Check status of deployment" }),
      makeBody({ slotIndex: 1, role: "assistant", text: "Check status of deployment" }),
      makeBody({ slotIndex: 2, role: "toolResult", text: "user: alice logged in successfully" }),
      makeBody({
        slotIndex: 3,
        role: "block",
        title: "Release audit",
        text: "Check status of deployment",
      }),
    ];
    const ctx = makeCtx(bodies, 4);

    // Without role prefix, duplicate line is ambiguous across user/assistant/block
    expect(
      linePrefixStrategy.resolveRef("Check status of deployment", undefined, ctx),
    ).toMatchObject({
      ok: false,
      code: "ambiguous",
    });

    // Optional role: prefix disambiguates cleanly in default line-prefix mode
    expect(
      linePrefixStrategy.resolveRef("user: Check status of deployment", undefined, ctx),
    ).toMatchObject({
      ok: true,
      slotIndex: 0,
      matchCount: 1,
    });
    expect(
      linePrefixStrategy.resolveRef("assistant: Check status of deployment", undefined, ctx),
    ).toMatchObject({
      ok: true,
      slotIndex: 1,
      matchCount: 1,
    });
    expect(linePrefixStrategy.resolveRef("block: Release audit", undefined, ctx)).toMatchObject({
      ok: true,
      slotIndex: 3,
      matchCount: 1,
    });

    // Literal all-role fallback: "user: alice logged in" lives in a toolResult, not a user message
    expect(linePrefixStrategy.resolveRef("user: alice logged in", undefined, ctx)).toMatchObject({
      ok: true,
      slotIndex: 2,
      matchCount: 1,
    });

    // Bare role prefix with empty body still fails cleanly
    expect(linePrefixStrategy.resolveRef("user:", undefined, ctx)).toMatchObject({
      ok: false,
      code: "invalid-query",
    });
    expect(linePrefixStrategy.resolveRef("user:   ", undefined, ctx)).toMatchObject({
      ok: false,
      code: "invalid-query",
    });
  });

  it("renders Block merge candidate and Safe tail from a real SessionManager ranges(state)", async () => {
    const h = makeRealHarness();
    h.append(userMsg("Milestone one kickoff: inspect auth-service schema"));
    h.append(assistantMsg("Milestone one findings: auth-service schema verified"));
    h.append(userMsg("Milestone two kickoff: inspect billing-worker queue"));
    h.append(assistantMsg("Milestone two findings: billing-worker queue drained"));
    h.append(userMsg("Active trailing turn: keep inspecting live logs"));
    h.append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "cmp_m1", name: "compress", arguments: {} }],
      }) as AgentMessage,
    );
    h.projectNow();

    const firstFold = await compress(h.session, h.ctx, "cmp_m1", {
      start: "Milestone one kickoff",
      end: "Milestone one findings",
      title: "Auth schema audit",
      summary: "Verified auth-service schema.",
      priority: 1,
    });
    expect(firstFold.details?.ok).toBe(true);

    h.append(
      msg({
        role: "assistant",
        content: [{ type: "toolCall", id: "cmp_m2", name: "compress", arguments: {} }],
      }) as AgentMessage,
    );
    h.projectNow();

    const secondFold = await compress(h.session, h.ctx, "cmp_m2", {
      start: "Milestone two kickoff",
      end: "Milestone two findings",
      title: "Billing queue audit",
      summary: "Drained billing-worker queue.",
      priority: 2,
    });
    expect(secondFold.details?.ok).toBe(true);

    const state = h.session.history(h.ctx);
    const view = ranges(state);
    const cleanBodies = buildCleanSlotBodies(state, h.session.readable(h.ctx), "line-prefix");
    const snap = linePrefixStrategy.renderSpaceSnapshot(view, cleanBodies, {
      includePriority: true,
      blockMergeDominancePercent: 10,
    });

    expect(snap).toContain("Top-level blocks (2,");
    expect(snap).toContain("- Auth schema audit (d:0, 2 msgs,");
    expect(snap).toContain("p:1)");
    expect(snap).toContain("- Billing queue audit (d:0, 2 msgs,");
    expect(snap).toContain("p:2)");
    expect(snap).toContain("- Block merge candidate: Auth schema audit -> Billing queue audit");
    expect(snap).toContain("- Safe tail: Active (");
    expect(hasZeroInjectionLeak(snap)).toBe(false);
  });
});

runLocatorContract(linePrefixStrategy, {
  mode: "line-prefix",
});
