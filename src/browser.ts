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
import { ranges, type IdSpaceRenderOptions } from "./ranges.ts";
import { buildBlockPlaceholderText, type VisibleContextBlock } from "./projection.ts";
import type { DcpRuntimeState, HydratedDcpBlock } from "./history.ts";
import { buildCleanSlotBodies } from "./locator.ts";
import type { LocatorMode } from "./locators/types.ts";
import { resolveCompressBehavior, resolveCompressSurface } from "./surface.ts";

type KeyMatcher = (id: Parameters<typeof matchesKey>[1]) => boolean;

/** Key tests bound to one input chunk, shared by every pane that moves. */
function keyMatcher(data: string): KeyMatcher {
  return (id) => matchesKey(data, id);
}

export interface BrowserTopic {
  alias: string;
  title: string;
  status: string;
  /** Exactly the persisted block as rendered by the context projector. */
  markdown: string;
}

export interface BrowserSnapshot {
  idSpace: string;
  headerLabel?: string;
  topics: readonly BrowserTopic[];
  enabled: boolean;
}

export interface BrowserSnapshotOptions extends IdSpaceRenderOptions {
  locatorMode?: LocatorMode;
  visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>;
}

/** The branch tree is the only source of history; never reconstruct summaries from tool calls. */
export function buildBrowserSnapshot(
  state: DcpRuntimeState,
  enabled = true,
  options: BrowserSnapshotOptions = {},
): BrowserSnapshot {
  const locatorMode = options.locatorMode ?? "seq";
  const surface = resolveCompressSurface(
    resolveCompressBehavior({
      locator: { mode: locatorMode },
    }),
  );
  const strategy = surface.strategy;
  const view = ranges(state);
  const cleanBodies = strategy.injectsMarkers
    ? []
    : buildCleanSlotBodies(state, options.visibleBlocks, locatorMode);
  const idSpace = strategy.renderSpaceSnapshot(view, cleanBodies, {
    includePriority: options.includePriority,
    heading: options.heading,
    blockMergeDominancePercent: options.blockMergeDominancePercent,
  });
  const topics = [...state.blocksById.values()].reverse().map((block) => ({
    alias: block.alias,
    title: block.title,
    status: topicStatus(block),
    markdown: buildBlockPlaceholderText(block, locatorMode),
  }));
  return {
    idSpace,
    headerLabel: surface.browserHeaderLabel,
    topics,
    enabled,
  };
}

/** A block is active while it owns a timeline slot; otherwise its parent explains the folding. */
function topicStatus(block: HydratedDcpBlock): string {
  if (block.slotIndex >= 0) return "active";
  return block.parent ? "folded → " + block.parent.alias : "inactive";
}

// Content from history is data, not terminal control sequences. Keep Markdown,
// Unicode, whitespace and newlines; strip escape/control characters for display only.
function safeText(text: string): string {
  return stripTerminalSequences(text.replace(/\r\n?/g, "\n")).replace(
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,
    "",
  );
}

/** Titles are persisted summaries: collapse any layout to a single display line. */
function oneLine(text: string): string {
  return safeText(text).replace(/\s+/g, " ");
}

/** " · 3–17/40" position indicator of one scrollable pane. */
function rangeLabel(offset: number, rows: number, count: number): string {
  return ` · ${count > 0 ? offset + 1 : 0}–${Math.min(count, offset + rows)}/${count}`;
}

/** Theme accessors shared by the panes; built once per render. */
interface Style {
  theme: Pick<Theme, "fg" | "bold">;
  accent(text: string): string;
  dim(text: string): string;
}

interface BrowserUI {
  rows(): number;
  refresh(): void;
  close(): void;
  theme: Style["theme"];
  markdown(text: string, width: number): readonly string[];
}

/** Scroll state of one pane: content length, viewport height, first visible line. */
interface Pane {
  offset: number;
  rows: number;
  count: number;
}

function clamp(n: number, max: number): number {
  return Math.max(0, Math.min(n, Math.max(0, max)));
}

/**
 * Keeps a pane's offset inside its content and renders its label line plus visible slice.
 * `label` receives the position indicator and whether the pane actually scrolls.
 */
function slicePane(
  pane: Pane,
  content: readonly string[],
  label: (range: string, scrollable: boolean) => string,
): string[] {
  pane.count = content.length;
  pane.offset = clamp(pane.offset, content.length - pane.rows);
  const scrollable = pane.rows > 0 && content.length > pane.rows;
  const lines = [label(rangeLabel(pane.offset, pane.rows, content.length), scrollable)];
  if (pane.rows > 0) {
    lines.push(...content.slice(pane.offset, pane.offset + pane.rows));
  }
  return lines;
}

const INDEX_FOOTER = "↑↓ PgUp/PgDn · Enter open · i fold · Tab focus · Esc close";
const DETAIL_FOOTER = "↑↓ PgUp/PgDn Home/End · Esc back · q close";

/**
 * A single overlay with a collapsible, independently scrollable ID-space header.
 * Opening a topic preserves index focus/selection; Esc returns to the same index.
 */
export class DcpBrowser implements Component {
  private expanded = true;
  private focus: "header" | "topics" = "topics";
  private selected = 0;
  private detail = false;
  private cache?: { topic: BrowserTopic; width: number; lines: readonly string[] };
  private readonly panes = {
    header: { offset: 0, rows: 0, count: 0 },
    topics: { offset: 0, rows: 1, count: 0 },
    detail: { offset: 0, rows: 1, count: 0 },
  };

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
    if (!this.expanded) this.panes.header.offset = 0;
  }

  handleInput(data: string): void {
    const key = keyMatcher(data);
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
        this.panes.detail.offset = 0;
      }
    } else if (!this.scrollBy(key)) {
      return;
    }
    this.ui.refresh();
  }

  /** Moves the pane that currently has focus; false when the key moves no viewport. */
  private scrollBy(key: KeyMatcher): boolean {
    const pane = this.panes[this.detail ? "detail" : this.focus];
    const page = Math.max(1, pane.rows - 1);
    let delta = 0;
    if (key(Key.up)) delta = -1;
    else if (key(Key.down)) delta = 1;
    else if (key(Key.pageUp)) delta = -page;
    else if (key(Key.pageDown)) delta = page;

    const home = key(Key.home);
    const end = key(Key.end);
    if (!delta && !home && !end) return false;

    // The topic index moves its selection; the header and detail panes move their offset.
    const selecting = pane === this.panes.topics;
    const max = selecting ? this.snapshot.topics.length - 1 : pane.count - pane.rows;
    let target = (selecting ? this.selected : pane.offset) + delta;
    if (home) target = 0;
    if (end) target = max;
    if (selecting) this.selected = clamp(target, max);
    else pane.offset = clamp(target, max);
    return true;
  }

  private style(): Style {
    const { theme } = this.ui;
    return {
      theme,
      accent: (text: string) => theme.fg("accent", text),
      dim: (text: string) => theme.fg("dim", text),
    };
  }

  render(width: number): string[] {
    if (width < 1) return [];
    const height = Math.max(1, Math.floor(this.ui.rows() * 0.85));
    const framed = width >= 4 && height >= 8;
    const innerWidth = Math.max(1, width - (framed ? 2 : 0));
    const innerHeight = height - (framed ? 2 : 0);
    const style = this.style();
    const topic = this.snapshot.topics[this.selected];

    const lines =
      this.detail && topic
        ? this.renderDetail(topic, innerWidth, innerHeight, style)
        : this.renderIndex(innerWidth, innerHeight, style);

    // Reserve the footer, but let short content shrink the centered overlay.
    const body = lines.slice(0, Math.max(0, innerHeight - 1));
    body.push(style.dim(this.detail ? DETAIL_FOOTER : INDEX_FOOTER));
    const fit = (line: string) => {
      const text = truncateToWidth(line, innerWidth, "");
      return text + " ".repeat(Math.max(0, innerWidth - visibleWidth(text)));
    };
    if (!framed) return body.map(fit);

    const border = (text: string) => style.theme.fg("border", text);
    return [
      border("┌" + "─".repeat(innerWidth) + "┐"),
      ...body.map((line) => border("│") + fit(line) + border("│")),
      border("└" + "─".repeat(innerWidth) + "┘"),
    ];
  }

  /** Exact Markdown of the selected block, scrolled independently of the index. */
  private renderDetail(
    topic: BrowserTopic,
    innerWidth: number,
    innerHeight: number,
    style: Style,
  ): string[] {
    const title = style.accent(style.theme.bold(`#${topic.alias} · ${oneLine(topic.title)}`));
    if (!this.cache || this.cache.topic !== topic || this.cache.width !== innerWidth) {
      this.cache = {
        topic,
        width: innerWidth,
        lines: this.ui.markdown(safeText(topic.markdown), innerWidth),
      };
    }

    this.panes.detail.rows = Math.max(0, innerHeight - 3);
    const range = (indicator: string) => style.dim(topic.status + indicator);
    return [title, ...slicePane(this.panes.detail, this.cache.lines, range)];
  }

  /** Collapsible ID-space header plus the newest-first topic index. */
  private renderIndex(innerWidth: number, innerHeight: number, style: Style): string[] {
    const { accent, dim } = style;
    const lines = [accent(style.theme.bold("DCP · Context browser"))];

    const header =
      (this.expanded ? "▾" : "▸") +
      ` ${this.snapshot.headerLabel ?? "ID Space"} (i)` +
      (this.snapshot.enabled ? "" : " · DCP disabled for model");
    const idLines = safeText(this.snapshot.idSpace)
      .split("\n")
      .flatMap((line) => wrapTextWithAnsi(line, innerWidth));
    const headerPane = this.panes.header;
    // Share space with the topic list, giving spare rows to ID Space when the list is short.
    const topicRows = Math.max(1, this.snapshot.topics.length);
    const headerBudget = Math.max(
      0,
      Math.floor((innerHeight - 5) / 2),
      innerHeight - 4 - topicRows,
    );
    headerPane.rows = this.expanded ? Math.min(idLines.length, headerBudget) : 0;
    const headerStyle = this.focus === "header" ? accent : dim;
    const [label, ...visible] = slicePane(headerPane, idLines, (range, scrollable) =>
      headerStyle(header + (scrollable ? range : "")),
    );
    lines.push(label, ...visible.map(dim));

    // The topic list takes the rows left below the header and follows the selection.
    const topics = this.panes.topics;
    lines.push(dim("Topics · " + this.snapshot.topics.length + " · newest first"));
    topics.count = this.snapshot.topics.length;
    topics.rows = Math.max(0, innerHeight - lines.length - 1);
    this.selected = clamp(this.selected, topics.count - 1);
    if (this.selected < topics.offset) topics.offset = this.selected;
    else if (this.selected >= topics.offset + topics.rows) {
      topics.offset = this.selected - Math.max(1, topics.rows) + 1;
    }
    topics.offset = clamp(topics.offset, topics.count - topics.rows);
    if (!topics.count && topics.rows) lines.push(dim("No compression records on this branch."));
    for (let i = topics.offset; i < Math.min(topics.count, topics.offset + topics.rows); i++) {
      lines.push(this.topicLabel(i, accent));
    }
    return lines;
  }

  private topicLabel(index: number, accent: (text: string) => string): string {
    const row = this.snapshot.topics[index];
    const selected = index === this.selected;
    const label =
      (selected ? "› " : "  ") + "#" + row.alias + " [" + row.status + "] " + oneLine(row.title);
    return selected && this.focus === "topics" ? accent(label) : label;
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
