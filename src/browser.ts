import {
  getMarkdownTheme,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Key,
  Markdown,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import { renderIdSpaceSnapshot, type IdSpaceRenderOptions } from "./id-space.ts";
import { buildBlockPlaceholderText } from "./projector.ts";
import type { DcpRuntimeState } from "./types.ts";

export interface BrowserTopic {
  alias: string;
  title: string;
  status: string;
  /** Exactly the persisted block as rendered by the context projector. */
  markdown: string;
}

export interface BrowserSnapshot {
  idSpace: string;
  topics: readonly BrowserTopic[];
  enabled: boolean;
}

/** The branch tree is the only source of history; never reconstruct summaries from tool calls. */
export function buildBrowserSnapshot(
  state: DcpRuntimeState,
  enabled = true,
  options: IdSpaceRenderOptions = {},
): BrowserSnapshot {
  const active = new Set(
    state.timelineSlots.flatMap((slot) => (slot.kind === "block" ? [slot.blockId] : [])),
  );
  const topics = [...state.blocksById.values()].reverse().map((block) => {
    const parentId = state.parentBlockOf.get(block.blockId);
    const parent = parentId === undefined ? undefined : state.blocksById.get(parentId);
    return {
      alias: block.alias,
      title: block.title,
      status: active.has(block.blockId)
        ? "active"
        : parent
          ? "folded → " + parent.alias
          : "inactive",
      markdown: buildBlockPlaceholderText(block),
    };
  });
  return { idSpace: renderIdSpaceSnapshot(state, options), topics, enabled };
}

// Content from history is data, not terminal control sequences. Keep Markdown,
// Unicode, whitespace and newlines; strip escape/control characters for display only.
function safeText(text: string): string {
  return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    "",
  );
}

interface BrowserUI {
  rows(): number;
  refresh(): void;
  close(): void;
  theme: Pick<Theme, "fg" | "bold">;
  markdown(text: string, width: number): readonly string[];
}

function clamp(n: number, max: number): number {
  return Math.max(0, Math.min(n, Math.max(0, max)));
}

/**
 * A single overlay with a collapsible, independently scrollable ID-space header.
 * Opening a topic preserves index focus/selection; Esc returns to the same index.
 */
export class DcpBrowser implements Component {
  private expanded = true;
  private focus: "header" | "topics" = "topics";
  private selected = 0;
  private topicOffset = 0;
  private headerOffset = 0;
  private detailOffset = 0;
  private detail = false;
  private headerCount = 0;
  private headerRows = 0;
  private topicRows = 1;
  private detailCount = 0;
  private detailRows = 1;
  private cache?: { topic: BrowserTopic; width: number; lines: readonly string[] };

  constructor(
    private readonly snapshot: BrowserSnapshot,
    private readonly ui: BrowserUI,
  ) {}

  invalidate(): void {
    this.cache = undefined;
  }

  private toggleHeader(): void {
    this.expanded = !this.expanded;
    this.focus = this.expanded ? "header" : "topics";
    if (!this.expanded) this.headerOffset = 0;
  }

  handleInput(data: string): void {
    const key = (id: Parameters<typeof matchesKey>[1]) => matchesKey(data, id);
    if (key(Key.escape)) {
      if (this.detail) {
        this.detail = false;
        this.focus = "topics";
      } else {
        this.ui.close();
        return;
      }
    } else if (key("q") || key(Key.ctrl("c"))) {
      this.ui.close();
      return;
    } else if (!this.detail && key("i")) {
      this.toggleHeader();
    } else if (!this.detail && key(Key.tab)) {
      this.focus = this.expanded && this.focus === "topics" ? "header" : "topics";
    } else if (!this.detail && key(Key.enter)) {
      if (this.focus === "header") this.toggleHeader();
      else if (this.snapshot.topics[this.selected]) {
        this.detail = true;
        this.detailOffset = 0;
      }
    } else {
      const rows = this.detail
        ? this.detailRows
        : this.focus === "header"
          ? this.headerRows
          : this.topicRows;
      const delta = key(Key.up)
        ? -1
        : key(Key.down)
          ? 1
          : key(Key.pageUp)
            ? -Math.max(1, rows - 1)
            : key(Key.pageDown)
              ? Math.max(1, rows - 1)
              : 0;
      const home = key(Key.home),
        end = key(Key.end);
      if (!delta && !home && !end) return;
      const next = (offset: number, max: number) =>
        clamp(home ? 0 : end ? max : offset + delta, max);
      if (this.detail)
        this.detailOffset = next(this.detailOffset, this.detailCount - this.detailRows);
      else if (this.focus === "header")
        this.headerOffset = next(this.headerOffset, this.headerCount - this.headerRows);
      else this.selected = next(this.selected, this.snapshot.topics.length - 1);
    }
    this.ui.refresh();
  }

  render(width: number): string[] {
    if (width < 1) return [];
    const height = Math.max(1, Math.floor(this.ui.rows() * 0.85));
    const framed = width >= 4 && height >= 8;
    const innerWidth = Math.max(1, width - (framed ? 2 : 0));
    const innerHeight = height - (framed ? 2 : 0);
    const { theme } = this.ui;
    const accent = (s: string) => theme.fg("accent", s);
    const dim = (s: string) => theme.fg("dim", s);
    const lines: string[] = [];
    const topic = this.snapshot.topics[this.selected];
    const footer = this.detail
      ? "↑↓ PgUp/PgDn Home/End · Esc back · q close"
      : "↑↓ PgUp/PgDn · Enter open · i fold · Tab focus · Esc close";

    if (this.detail && topic) {
      lines.push(
        accent(theme.bold("#" + topic.alias + " · " + safeText(topic.title).replace(/\s+/g, " "))),
      );
      if (!this.cache || this.cache.topic !== topic || this.cache.width !== innerWidth) {
        this.cache = {
          topic,
          width: innerWidth,
          lines: this.ui.markdown(safeText(topic.markdown), innerWidth),
        };
      }
      const body = this.cache.lines;
      this.detailCount = body.length;
      this.detailRows = Math.max(0, innerHeight - 3);
      this.detailOffset = clamp(this.detailOffset, body.length - this.detailRows);
      lines.push(
        dim(
          topic.status +
            " · " +
            (body.length ? this.detailOffset + 1 : 0) +
            "–" +
            Math.min(body.length, this.detailOffset + this.detailRows) +
            "/" +
            body.length,
        ),
      );
      lines.push(...body.slice(this.detailOffset, this.detailOffset + this.detailRows));
    } else {
      lines.push(accent(theme.bold("DCP · Context browser")));
      const header =
        (this.expanded ? "▾" : "▸") +
        " ID Space (i)" +
        (this.snapshot.enabled ? "" : " · DCP disabled for model");
      const idLines = safeText(this.snapshot.idSpace)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(line, innerWidth));
      this.headerCount = idLines.length;
      this.headerRows = this.expanded
        ? Math.min(idLines.length, Math.max(0, Math.floor((innerHeight - 5) / 2)))
        : 0;
      this.headerOffset = clamp(this.headerOffset, idLines.length - this.headerRows);
      const headerSuffix =
        this.headerRows && idLines.length > this.headerRows
          ? " · " +
            (this.headerOffset + 1) +
            "–" +
            (this.headerOffset + this.headerRows) +
            "/" +
            idLines.length
          : "";
      lines.push((this.focus === "header" ? accent : dim)(header + headerSuffix));
      if (this.headerRows)
        lines.push(
          ...idLines.slice(this.headerOffset, this.headerOffset + this.headerRows).map(dim),
        );
      lines.push(dim("Topics · " + this.snapshot.topics.length + " · newest first"));
      this.topicRows = Math.max(0, innerHeight - lines.length - 1);
      this.selected = clamp(this.selected, this.snapshot.topics.length - 1);
      if (this.selected < this.topicOffset) this.topicOffset = this.selected;
      if (this.selected >= this.topicOffset + this.topicRows) {
        this.topicOffset = this.selected - Math.max(1, this.topicRows) + 1;
      }
      this.topicOffset = clamp(this.topicOffset, this.snapshot.topics.length - this.topicRows);
      if (!this.snapshot.topics.length && this.topicRows)
        lines.push(dim("No compression records on this branch."));
      for (
        let i = this.topicOffset;
        i < Math.min(this.snapshot.topics.length, this.topicOffset + this.topicRows);
        i++
      ) {
        const row = this.snapshot.topics[i];
        const selected = i === this.selected;
        const label =
          (selected ? "› " : "  ") +
          "#" +
          row.alias +
          " [" +
          row.status +
          "] " +
          safeText(row.title).replace(/\s+/g, " ");
        lines.push(selected && this.focus === "topics" ? accent(label) : label);
      }
    }
    // Always leave room for the footer in small viewports; never overrun TUI width.
    const body = lines.slice(0, Math.max(0, innerHeight - 1));
    while (body.length < innerHeight - 1) body.push("");
    body.push(dim(footer));
    const fit = (line: string) => {
      const text = truncateToWidth(line, innerWidth, "");
      return text + " ".repeat(Math.max(0, innerWidth - visibleWidth(text)));
    };
    if (!framed) return body.map(fit);
    const border = (s: string) => theme.fg("border", s);
    return [
      border("┌" + "─".repeat(innerWidth) + "┐"),
      ...body.map((line) => border("│") + fit(line) + border("│")),
      border("└" + "─".repeat(innerWidth) + "┘"),
    ];
  }
}

export async function showDcpBrowser(
  ctx: ExtensionCommandContext,
  snapshot: BrowserSnapshot,
): Promise<void> {
  await ctx.ui.custom<void>(
    (tui, theme, _keybindings, done) =>
      new DcpBrowser(snapshot, {
        theme,
        rows: () => tui.terminal.rows,
        refresh: () => tui.requestRender(),
        close: () => done(undefined),
        markdown: (text, width) => new Markdown(text, 0, 0, getMarkdownTheme()).render(width),
      }),
    {
      overlay: true,
      overlayOptions: { width: "92%", maxHeight: "90%", anchor: "center" },
    },
  );
}
