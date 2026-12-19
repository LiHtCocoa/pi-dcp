import { describe, expect, it, vi } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildBrowserSnapshot, DcpBrowser, type BrowserSnapshot } from "../src/browser.ts";
import { ranges, renderIdSpaceSnapshot } from "../src/ranges.ts";
import { buildRuntimeStateFromBranch } from "../src/history.ts";
import { buildBlockPlaceholderText } from "../src/projection.ts";
import { hasZeroInjectionLeak } from "../src/locators/types.ts";
import { DCP_CUSTOM_TYPE, DCP_SCHEMA_VERSION, type DcpChildRef } from "../src/protocol.ts";
import { userMsg, assistantMsg } from "./helpers.ts";

function branchFixture() {
  const message = (id: string, text: string, index: number): SessionEntry => ({
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-01T10:00:00.000Z",
    message: index % 2 ? assistantMsg(text, index) : userMsg(text, index),
  });
  const block = (id: string, children: DcpChildRef[], summary: string): SessionEntry => ({
    type: "custom",
    id: "entry-" + id,
    parentId: null,
    timestamp: "2026-12-01T10:00:00.000Z",
    customType: DCP_CUSTOM_TYPE,
    data: {
      version: DCP_SCHEMA_VERSION,
      blockId: id,
      title: "topic " + id,
      summary,
      priority: 2,
      depth: 0,
      children,
      coveredMessageCount: 2,
      estimatedSavedChars: 20,
      createdAt: 1,
    },
  });
  const entries = [
    message("e1", "original private to folded range", 0),
    message("e2", "result", 1),
    block(
      "first",
      [
        { kind: "message", id: "e1" },
        { kind: "message", id: "e2" },
      ],
      "old **summary**",
    ),
    message("e3", "later", 2),
    block(
      "second",
      [
        { kind: "block", id: "first" },
        { kind: "message", id: "e3" },
      ],
      "# Exact markdown\n\n![[m1]]",
    ),
    message("e4", "current", 3),
  ];
  return entries;
}

function view(snapshot: BrowserSnapshot, rows = 28) {
  let height = rows;
  const markdown = vi.fn((text: string, _width: number) => text.split("\n"));
  const close = vi.fn();
  const refresh = vi.fn();
  const fg = vi.fn((_color: string, text: string) => text);
  const browser = new DcpBrowser(snapshot, {
    rows: () => height,
    close,
    refresh,
    markdown,
    theme: { fg, bold: (text) => text },
  });
  return {
    browser,
    markdown,
    close,
    refresh,
    fg,
    resize: (n: number) => {
      height = n;
    },
  };
}

describe("DCP read-only browser", () => {
  it("shares the authoritative ID space and exact block renderer, including folded history", () => {
    const entries = branchFixture();
    const state = buildRuntimeStateFromBranch(entries, "e4");
    const before = JSON.stringify(entries);
    const snapshot = buildBrowserSnapshot(state);
    expect(snapshot.idSpace).toBe(renderIdSpaceSnapshot(ranges(state)));
    expect(snapshot.topics.map((t) => [t.alias, t.status])).toEqual([
      ["b2", "active"],
      ["b1", "folded → b2"],
    ]);
    expect(snapshot.topics[0].markdown).toBe(
      buildBlockPlaceholderText(state.blocksById.get("second")!),
    );
    expect(snapshot.topics[0].markdown).toContain("# Exact markdown\n\n![[m1]]");
    expect(snapshot.topics[0].markdown).not.toContain("original private to folded range");
    expect(JSON.stringify(entries)).toBe(before);

    const oldState = buildRuntimeStateFromBranch(entries.slice(0, 3), "entry-first");
    expect(buildBrowserSnapshot(oldState).topics.map((t) => t.alias)).toEqual(["b1"]);
    expect(buildBrowserSnapshot(oldState, false).enabled).toBe(false);
  });

  it("keeps ID space inline and collapsible; focuses and scrolls it independently", () => {
    const snapshot = buildBrowserSnapshot(buildRuntimeStateFromBranch(branchFixture(), "e4"));
    snapshot.idSpace = Array.from({ length: 40 }, (_, i) => "id line " + i).join("\n");
    const { browser, close } = view(snapshot);
    expect(browser.render(80).join("\n")).toContain("id line 0");
    expect(browser.render(80).join("\n")).toContain("topic second");
    browser.handleInput("i");
    expect(browser.render(80).join("\n")).not.toContain("id line");
    expect(browser.render(80).join("\n")).toContain("topic second");
    browser.handleInput("i");
    browser.render(80);
    browser.handleInput("\x1b[F"); // End in the focused header
    expect(browser.render(80).join("\n")).toContain("id line 39");
    browser.handleInput("\t");
    browser.handleInput("\x1b[B"); // down selects older topic
    expect(browser.render(80).join("\n")).toContain("› #b1");
    expect(close).not.toHaveBeenCalled();
  });

  it("opens exact Markdown and preserves topic selection when returning", () => {
    const snapshot = buildBrowserSnapshot(buildRuntimeStateFromBranch(branchFixture(), "e4"));
    const { browser, markdown, close } = view(snapshot);
    browser.render(80);
    browser.handleInput("\x1b[B");
    browser.handleInput("\r");
    expect(browser.render(80).join("\n")).toContain("old **summary**");
    expect(markdown).toHaveBeenCalledWith(snapshot.topics[1].markdown, 78);
    browser.handleInput("\x1b");
    expect(browser.render(80).join("\n")).toContain("› #b1");
    expect(close).not.toHaveBeenCalled();
    browser.handleInput("\x1b");
    expect(close).toHaveBeenCalledOnce();
  });

  it("frames both views and shrinks to their content while keeping the footer visible", () => {
    const snapshot: BrowserSnapshot = {
      idSpace: "Timeline: 中文",
      topics: [{ alias: "b1", title: "中文 topic", status: "active", markdown: "short summary" }],
      enabled: true,
    };
    const { browser, markdown } = view(snapshot);
    const assertFrame = (lines: string[]) => {
      expect(lines[0]).toBe("┌" + "─".repeat(78) + "┐");
      expect(lines.at(-1)).toBe("└" + "─".repeat(78) + "┘");
      expect(lines.every((line) => visibleWidth(line) === 80)).toBe(true);
      for (const line of lines.slice(1, -1)) {
        expect(line.startsWith("│") && line.endsWith("│")).toBe(true);
      }
      expect(lines.at(-2)).toContain("Esc");
    };

    const index = browser.render(80);
    assertFrame(index);
    expect(index).toHaveLength(8);
    expect(index.at(-2)).toContain("Tab focus");
    browser.handleInput("i");
    const collapsed = browser.render(80);
    assertFrame(collapsed);
    expect(collapsed).toHaveLength(index.length - 1);

    browser.handleInput("\r");
    const detail = browser.render(80);
    assertFrame(detail);
    expect(detail).toHaveLength(6);
    expect(detail.join("\n")).toContain("short summary");
    expect(markdown).toHaveBeenCalledWith("short summary", 78);
  });

  it("highlights the focused pane, reports ID Space position and lets Enter fold it", () => {
    const { browser, fg } = view({
      idSpace: Array.from({ length: 40 }, (_, i) => "id line " + i).join("\n"),
      topics: [{ alias: "b1", title: "topic", status: "active", markdown: "summary" }],
      enabled: true,
    });
    const index = browser.render(80);
    expect(index).toHaveLength(Math.floor(28 * 0.85));
    expect(index.join("\n")).toContain("1–16/40");
    expect(fg).toHaveBeenCalledWith("accent", expect.stringContaining("› #b1"));

    browser.handleInput("\t");
    fg.mockClear();
    browser.render(80);
    expect(fg).toHaveBeenCalledWith("accent", expect.stringContaining("ID Space"));
    expect(fg).not.toHaveBeenCalledWith("accent", expect.stringContaining("› #b1"));
    browser.handleInput("\x1b[F");
    expect(browser.render(80).join("\n")).toContain("25–40/40");

    browser.handleInput("\r");
    const folded = browser.render(80).join("\n");
    expect(folded).toContain("▸ ID Space");
    expect(folded).not.toContain("id line");
    browser.handleInput("\r");
    expect(browser.render(80).join("\n")).toContain("summary");
    browser.handleInput("\x1b");
    expect(browser.render(80).join("\n")).toContain("▸ ID Space");
  });

  it("keeps the detail viewport bounded and scrolls long Markdown to the end", () => {
    const { browser, resize } = view({
      idSpace: "Timeline: b1",
      topics: [
        {
          alias: "b1",
          title: "topic",
          status: "active",
          markdown: Array.from({ length: 40 }, (_, i) => "body line " + i).join("\n"),
        },
      ],
      enabled: true,
    });
    browser.render(80);
    browser.handleInput("\r");
    expect(browser.render(80)).toHaveLength(23);
    browser.handleInput("\x1b[F");
    expect(browser.render(80).join("\n")).toContain("body line 39");
    resize(12);
    const smaller = browser.render(80);
    expect(smaller).toHaveLength(10);
    expect(smaller.at(-2)).toContain("Esc back");
    browser.handleInput("\x1b[F");
    expect(browser.render(80).join("\n")).toContain("body line 39");
  });

  it("bounds both dimensions on resize and handles empty sessions", () => {
    const { browser, resize } = view({
      idSpace: "--- Valid ID Space (SSOT) ---\nTimeline: (empty)",
      topics: [],
      enabled: true,
    });
    expect(browser.render(60).join("\n")).toContain("No compression records");
    browser.handleInput("\r");
    for (const [rows, width] of [
      [28, 80],
      [12, 20],
      [5, 8],
      [2, 1],
    ]) {
      resize(rows);
      const lines = browser.render(width);
      expect(lines.length).toBeLessThanOrEqual(Math.max(1, Math.floor(rows * 0.85)));
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      if (rows === 5) expect(lines.at(-1)).toContain("↑↓");
      if (rows === 2) expect(lines).toHaveLength(1);
    }
  });

  it("renders locator-aware snapshots and headers for line-prefix and seq modes", () => {
    const entries = branchFixture();
    const state = buildRuntimeStateFromBranch(entries, "e4");

    const linePrefixSnap = buildBrowserSnapshot(state, true, { locatorMode: "line-prefix" });
    expect(linePrefixSnap.headerLabel).toBe("Visible Timeline");
    expect(linePrefixSnap.idSpace).toContain("--- Visible Timeline ---");
    expect(linePrefixSnap.idSpace).toContain("topic second");
    expect(hasZeroInjectionLeak(linePrefixSnap.idSpace)).toBe(false);
    for (const topic of linePrefixSnap.topics) {
      expect(topic.markdown).not.toMatch(/DCP Block #b\d+/);
      expect(topic.markdown).toContain(
        `[DCP Block | depth:0 | priority:2 | covers 2 msgs | ${topic.title}]`,
      );
    }
    const { browser: lpBrowser } = view(linePrefixSnap);
    expect(lpBrowser.render(80).join("\n")).toContain("Visible Timeline");

    const seqSnap = buildBrowserSnapshot(state, true, { locatorMode: "seq" });
    expect(seqSnap.headerLabel).toBe("ID Space");
    expect(seqSnap.idSpace).toContain("--- Valid ID Space (SSOT) ---");
    expect(seqSnap.topics[0].markdown).toContain("DCP Block #b2");
    const { browser: seqBrowser } = view(seqSnap);
    expect(seqBrowser.render(80).join("\n")).toContain("ID Space");
  });
});
