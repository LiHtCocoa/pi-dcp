import { describe, expect, it, vi } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildBrowserSnapshot, DcpBrowser, type BrowserSnapshot } from "../src/browser.ts";
import { ranges } from "../src/ranges.ts";
import { renderIdSpaceSnapshot } from "../src/display.ts";
import { buildRuntimeStateFromBranch } from "../src/history.ts";
import { buildBlockPlaceholderText } from "../src/projection.ts";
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
  const browser = new DcpBrowser(snapshot, {
    rows: () => height,
    close,
    refresh,
    markdown,
    theme: { fg: (_color, text) => text, bold: (text) => text },
  });
  return {
    browser,
    markdown,
    close,
    refresh,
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
    }
  });
});
