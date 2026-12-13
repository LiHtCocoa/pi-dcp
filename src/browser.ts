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
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import type { DcpRuntimeState } from "./history.ts";
import { buildBlockPlaceholderText } from "./projection.ts";
import { ranges, renderIdSpaceSnapshot, type IdSpaceRenderOptions } from "./ranges.ts";

export interface BrowserTopic {
  alias: string;
  title: string;
  status: string;
  markdown: string;
}
export interface BrowserSnapshot {
  idSpace: string;
  topics: readonly BrowserTopic[];
  enabled: boolean;
}
interface BrowserUI {
  rows(): number;
  refresh(): void;
  close(): void;
  theme: Pick<Theme, "fg" | "bold">;
  markdown(text: string, width: number): readonly string[];
}

export function buildBrowserSnapshot(
  state: DcpRuntimeState,
  enabled = true,
  options: IdSpaceRenderOptions = {},
): BrowserSnapshot {
  return {
    idSpace: renderIdSpaceSnapshot(ranges(state), options),
    enabled,
    topics: [...state.blocksById.values()].reverse().map((b) => ({
      alias: b.alias,
      title: b.title,
      status: b.slotIndex >= 0 ? "active" : b.parent ? `folded → ${b.parent.alias}` : "inactive",
      markdown: buildBlockPlaceholderText(b),
    })),
  };
}

const safe = (t: string) =>
  stripTerminalSequences(t.replace(/\r\n?/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, Math.max(0, max)));

export class DcpBrowser implements Component {
  private showId = true;
  private focusId = false;
  private idOff = 0;
  private idRows = 1;
  private idTotal = 0;
  private selected = 0;
  private listOff = 0;
  private detail = false;
  private detailOff = 0;
  private viewRows = 1;
  private cache?: { topic: BrowserTopic; width: number; lines: readonly string[] };

  constructor(
    private readonly snap: BrowserSnapshot,
    private readonly ui: BrowserUI,
  ) {}

  invalidate() {
    this.cache = undefined;
  }

  handleInput(data: string): void {
    const k = (id: Parameters<typeof matchesKey>[1]) => matchesKey(data, id);
    if (k("q") || k(Key.ctrl("c")) || (k(Key.escape) && !this.detail)) return this.ui.close();
    if (k(Key.escape)) this.detail = false;
    else if (!this.detail && k("i")) {
      this.showId = !this.showId;
      this.focusId = this.showId;
      if (this.showId) this.idOff = 0;
    } else if (!this.detail && k(Key.tab)) {
      if (this.showId) this.focusId = !this.focusId;
    } else if (!this.detail && k(Key.enter)) {
      if (!this.snap.topics[this.selected]) return;
      [this.detail, this.detailOff] = [true, 0];
    } else {
      const page = Math.max(1, (this.focusId && !this.detail ? this.idRows : this.viewRows) - 1);
      const step = k(Key.up)
        ? -1
        : k(Key.down)
          ? 1
          : k(Key.pageUp)
            ? -page
            : k(Key.pageDown)
              ? page
              : 0;
      const [home, end] = [k(Key.home), k(Key.end)];
      if (!step && !home && !end) return;
      const move = (cur: number, max: number) => clamp(home ? 0 : end ? max : cur + step, max);
      if (this.detail)
        this.detailOff = move(this.detailOff, (this.cache?.lines.length ?? 0) - this.viewRows);
      else if (this.focusId && this.showId)
        this.idOff = move(this.idOff, this.idTotal - this.idRows);
      else this.selected = move(this.selected, this.snap.topics.length - 1);
    }
    this.ui.refresh();
  }

  render(width: number): string[] {
    if (width < 1) return [];
    const h = Math.max(1, Math.floor(this.ui.rows() * 0.85));
    const { theme } = this.ui;
    const dim = (t: string) => theme.fg("dim", t);
    const accent = (t: string) => theme.fg("accent", t);
    const topic = this.snap.topics[this.selected];
    const lines: string[] = [];

    if (this.detail && topic) {
      const mdWidth = Math.max(1, width - 2);
      if (this.cache?.topic !== topic || this.cache.width !== mdWidth) {
        this.cache = {
          topic,
          width: mdWidth,
          lines: this.ui.markdown(safe(topic.markdown), mdWidth),
        };
      }
      const md = this.cache.lines;
      this.viewRows = Math.max(0, h - 3);
      this.detailOff = clamp(this.detailOff, md.length - this.viewRows);
      const pos = `${md.length ? this.detailOff + 1 : 0}–${Math.min(md.length, this.detailOff + this.viewRows)}/${md.length}`;
      lines.push(
        accent(theme.bold(`#${topic.alias} · ${safe(topic.title).replace(/\s+/g, " ")}`)),
        dim(`${topic.status} · ${pos}`),
        ...md.slice(this.detailOff, this.detailOff + this.viewRows),
      );
    } else {
      lines.push(
        accent(theme.bold("DCP · Context browser")),
        dim(
          `${this.showId ? "▾" : "▸"} ID Space (i)${this.snap.enabled ? "" : " · DCP disabled for model"}`,
        ),
      );
      if (this.showId) {
        const idLines = safe(this.snap.idSpace)
          .split("\n")
          .flatMap((l) => wrapTextWithAnsi(l, width));
        this.idTotal = idLines.length;
        this.idRows = Math.max(0, Math.floor((h - 5) / 2));
        this.idOff = clamp(this.idOff, this.idTotal - this.idRows);
        lines.push(...idLines.slice(this.idOff, this.idOff + this.idRows).map(dim));
      }
      const { topics } = this.snap;
      lines.push(dim(`Topics · ${topics.length} · newest first`));
      this.viewRows = Math.max(0, h - lines.length - 1);
      this.selected = clamp(this.selected, topics.length - 1);
      if (this.selected < this.listOff) this.listOff = this.selected;
      else if (this.selected >= this.listOff + this.viewRows) {
        this.listOff = this.selected - Math.max(1, this.viewRows) + 1;
      }
      this.listOff = clamp(this.listOff, topics.length - this.viewRows);
      if (!topics.length && this.viewRows)
        lines.push(dim("No compression records on this branch."));
      for (let i = this.listOff; i < Math.min(topics.length, this.listOff + this.viewRows); i++) {
        const r = topics[i];
        const row = `${i === this.selected ? "› " : "  "}#${r.alias} [${r.status}] ${safe(r.title).replace(/\s+/g, " ")}`;
        lines.push(i === this.selected ? accent(row) : row);
      }
    }
    lines.push(
      dim(
        this.detail
          ? "↑↓ PgUp/PgDn Home/End · Esc back · q close"
          : "↑↓ PgUp/PgDn · Enter open · i toggle ID Space · Esc close",
      ),
    );
    return lines.slice(0, h).map((l) => truncateToWidth(l, width, ""));
  }
}

export async function showDcpBrowser(ctx: ExtensionCommandContext, snapshot: BrowserSnapshot) {
  await ctx.ui.custom<void>(
    (tui, theme, _kb, done) =>
      new DcpBrowser(snapshot, {
        theme,
        rows: () => tui.terminal.rows,
        refresh: () => tui.requestRender(),
        close: () => done(undefined),
        markdown: (text, width) => new Markdown(text, 0, 0, getMarkdownTheme()).render(width),
      }),
    { overlay: true, overlayOptions: { width: "92%", maxHeight: "90%", anchor: "center" } },
  );
}
