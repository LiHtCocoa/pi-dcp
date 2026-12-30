import type { TSchema } from "typebox";
import type { TimelineSlot } from "../history.ts";
import type { VisibleContextBlock } from "../projection.ts";
import type { RangeView } from "../ranges.ts";
import {
  hasForbiddenDcpMetadata,
  isPrunePlaceholder,
  previewSnippet,
  type CleanSlotBody,
} from "../locator.ts";

export type LocatorMode = "seq" | "line-prefix";

export type EffectiveInlineMode = "off" | "structured" | "inline";

export const LOCATOR_MODES: readonly LocatorMode[] = ["seq", "line-prefix"];

export const DCP_SYSTEM_PROMPT = `This session uses \`compress\` to keep working context high-signal and within the configured token budget.

- Mechanics: \`compress\` folds a chronological range of messages (\`mN\`) and/or top-level blocks (\`bK\`) into one summary block in active context. Raw history remains lossless in the session log. Ranges cannot overlap the current turn or split a \`toolCall\`/\`toolResult\` pair.
- Example (codemode): \`await tools.compress({ startId: "m3", endId: "m9", title: "<short title>", summary: "<self-contained summary>" })\`; \`api("compress")\` prints the schema.
- Summaries: A summary replaces its range in active context, so keep exact file paths, symbol names, decisions, open constraints, and user intent (quoting short directives verbatim).
- Markers: \`@mN@\`, \`[DCP Block #bK ...]\`, and \`<dcp-system-reminder>\` are environment-injected metadata—never output, repeat, or invent them.
- Pressure reminders are snapshots from the time they were sent. Always follow the latest visible ID space and compression results over older reminders.`;

export const DCP_SELF_INLINE_HINT =
  'When calling \`compress\` from codemode with Markdown or backticks, write the full summary (not just a preamble) as visible assistant text immediately before the call and pass \`summary: "![[self]]"\`.';

export const DCP_INLINE_REFERENCE_PROMPT = [
  "In \`compress.summary\`, embed visible text from the selected range with ![[m12]] (message), ![[m12.text]] (prose only, excluding tool calls), or ![[b3]] (block summary).",
  "When the user’s exact wording matters, prefer User: ![[m12]] over retyping instructions or paraphrasing them across summaries.",
  "For details that need to stay exact and follow a predictable pattern, use JavaScript RegExp: ![[match(m18, /^FAIL.*$/gm)]] keeps only lines starting with FAIL.",
].join("\n");

export const DCP_LINE_PREFIX_SYSTEM_PROMPT = `This session uses \`compress\` to keep working context high-signal and within the configured token budget.

- Mechanics: \`compress\` folds a chronological range of messages and/or top-level summary blocks into one summary block using \`start\` and \`end\` unique line-prefix anchors copied from visible lines (whitespace normalized; no ellipsis). Optional \`user:/assistant:/tool:/block:\` prefix scopes a match; \`startOccurrence\`/\`endOccurrence\` disambiguates repeats. Unresolved or ambiguous anchors fail closed. Raw history stays lossless. Ranges cannot overlap the current turn or split a \`toolCall\`/\`toolResult\` pair.
- Summaries: Keep exact file paths, symbols, decisions, constraints, and user intent.
- Metadata: DCP block headers and \`<dcp-system-reminder>\` blocks are environment metadata; never reuse them as anchors.
- Pressure reminders are snapshots; follow the latest visible timeline and compression results.`;

export interface StrategyReferenceOptions {
  readonly inlineMode: EffectiveInlineMode;
  readonly allowSelf: boolean;
  readonly knowledgeProfile?: string;
}

export interface LocatorStrategyContext {
  readonly view: RangeView;
  readonly cleanBodies: readonly CleanSlotBody[];
  readonly slots: readonly TimelineSlot[];
  readonly limit: number;
  readonly visibleBlocks?: ReadonlyMap<string, VisibleContextBlock>;
}

export interface LocatorFailure {
  readonly ok: false;
  readonly code: string;
  readonly errors?: readonly string[];
  readonly message?: string;
  readonly recovery?: string;
  readonly startAlias?: string;
  readonly endAlias?: string;
}

export interface LocatorRangeOk {
  readonly ok: true;
  readonly startAlias: string;
  readonly endAlias: string;
  readonly startSlotIndex?: number;
  readonly endSlotIndex?: number;
}

export type LocatorRangeResult = LocatorRangeOk | LocatorFailure;

export interface LocatorRefOk {
  readonly ok: true;
  readonly slotIndex: number;
  readonly alias: string;
  readonly matchCount?: number;
}

export interface LocatorRefFailure {
  readonly ok: false;
  readonly code: string;
  readonly error: string;
  readonly candidates?: readonly string[];
  readonly recovery?: string;
}

export type LocatorRefResult = LocatorRefOk | LocatorRefFailure;

export type LocatorAnchor =
  | string
  | readonly string[]
  | {
      readonly role?: "user" | "assistant" | "tool" | "block";
      readonly text?: string;
      readonly occurrence?: "earliest" | "latest" | number;
    };

export interface LocatorParams {
  readonly [key: string]: unknown;
}

export interface ExcerptSpec {
  readonly ref?: unknown;
  readonly refOccurrence?: unknown;
  readonly lineContains?: string;
  readonly from?: string;
  readonly to?: string;
  readonly pattern?: string;
  readonly flags?: string;
}

export interface ExcerptResultOk {
  readonly ok: true;
  readonly lines: readonly string[];
}
export interface ExcerptResultFail {
  readonly ok: false;
  readonly code: string;
  readonly error: string;
}
export type ExcerptResult = ExcerptResultOk | ExcerptResultFail;

export interface ToolBuildResult {
  readonly parameters: TSchema;
  readonly description: string;
  readonly promptSnippet: string;
}

export interface RecallFormatting {
  blockLabel(block: { alias: string; title: string }): string;
  blockHeading(block: { alias: string; title: string }): string;
  blockBulletPrefix(block: { alias: string; title: string }): string;
  msgPrefix(alias: string): string;
  activeMarker(alias: string): string;
  overflowTitle(block: { alias: string; title: string; summary?: string }): string;
  windowTag(node: { alias: string; message: { role: string; toolName?: string } }): string;
}

export interface RecoveryInput {
  readonly kind:
    | "endpointNotFound"
    | "ambiguity"
    | "rangeBoundary"
    | "reversed"
    | "activeTurn"
    | "singleBlock"
    | "other";
  readonly label?: string;
  readonly reason?: string;
  readonly safeBodies?: readonly CleanSlotBody[];
  readonly startBody?: CleanSlotBody;
  readonly endBody?: CleanSlotBody;
  readonly startError?: string;
  readonly endError?: string;
}

export interface LocatorStrategy {
  readonly id: LocatorMode;
  readonly canonicalId: string;
  readonly aliases: readonly LocatorMode[];
  readonly injectsMarkers: boolean;
  readonly zeroInjection: boolean;
  readonly usesProseOnly: boolean;
  readonly rangeParamNames: readonly [string, string];
  readonly supportsExcerpts: boolean;
  readonly supportsDualAnchor: boolean;

  buildToolSchema(opts: StrategyReferenceOptions): ToolBuildResult;
  formatPrompt(opts: StrategyReferenceOptions): string;
  formatNudgeAction(): string;
  formatErrorRecovery(input: RecoveryInput): string;
  anchorForBody(
    body: CleanSlotBody,
    ctx: LocatorStrategyContext,
  ):
    | string
    | readonly string[]
    | {
        readonly role?: "user" | "assistant" | "tool" | "block";
        readonly text?: string;
        readonly occurrence?: "earliest" | "latest" | number;
      };

  resolveRange(params: Record<string, unknown>, ctx: LocatorStrategyContext): LocatorRangeResult;
  resolveRef(
    ref: unknown,
    occurrence: unknown,
    ctx: LocatorStrategyContext,
    withinSlotIndices?: ReadonlySet<number>,
  ): LocatorRefResult;
  extractExcerpt(
    spec: ExcerptSpec,
    selectedSlots: readonly TimelineSlot[],
    ctx: LocatorStrategyContext,
  ): ExcerptResult;
  extractExcerptAsync?(
    spec: ExcerptSpec,
    selectedSlots: readonly TimelineSlot[],
    ctx: LocatorStrategyContext,
    signal?: AbortSignal,
  ): Promise<ExcerptResult>;

  renderSpaceSnapshot(
    view: RangeView,
    bodies: readonly CleanSlotBody[],
    opts?: {
      includePriority?: boolean;
      heading?: string;
      blockMergeDominancePercent?: number;
    },
  ): string;
  blockPlaceholder(block: {
    alias: string;
    depth: number;
    priority: number;
    coveredMessageCount: number;
    title: string;
    summary: string;
  }): string;
  tagMessage<T extends { content?: unknown }>(message: T, alias: string): T;
  formatRecall(): RecallFormatting;
  stripEchoString(text: string): string;
  stripEchoMessage<T>(message: T): T;
}

export const collapseWhitespace = (text: string): string =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();

export const nonWhitespaceLength = (text: string): number =>
  String(text ?? "").replace(/\s+/g, "").length;

export const ZERO_MARKER_LEAK_RE = /@m\d+@|@[a-z0-9]{4}@|#b\d+\b|\[DCP Block\b/i;

export const hasZeroInjectionLeak = (text: string): boolean => ZERO_MARKER_LEAK_RE.test(text);

export const hasForbiddenAnchorMetadata = (text: string): boolean =>
  hasForbiddenDcpMetadata(text) || isPrunePlaceholder(text) || ZERO_MARKER_LEAK_RE.test(text);

export function safeBodyText(body: CleanSlotBody): string {
  return body.kind === "block" && body.title ? `${body.title}\n${body.text}` : body.text;
}

export function anchorSnippetForBody(body: CleanSlotBody, maxLen = 64): string {
  const flat = collapseWhitespace(safeBodyText(body));
  if (flat.length <= maxLen) return flat;
  return flat.slice(0, Math.max(12, maxLen - 3)).trimEnd();
}

export function buildSafeFallbackCandidates(bodies: readonly CleanSlotBody[], limit = 3): string[] {
  const locatable = bodies.filter((b) => b.locatable && !b.placeholder);
  if (!locatable.length) return [];
  const picks =
    locatable.length <= limit
      ? locatable
      : [locatable[0], locatable[Math.floor(locatable.length / 2)], locatable.at(-1)!];
  const out: string[] = [];
  for (const body of picks) {
    const snippet = previewSnippet(safeBodyText(body), 48);
    if (snippet && !hasZeroInjectionLeak(snippet) && !out.includes(snippet)) out.push(snippet);
  }
  return out;
}

export function makeZeroInjectionRecallFormatting(
  roleTag?: (role: string, tool?: string) => string,
): RecallFormatting {
  const tag =
    roleTag ??
    ((role: string, tool?: string) =>
      role === "toolResult" && tool ? `toolResult (${tool})` : role);
  return {
    blockLabel: (b) => JSON.stringify(b.title),
    blockHeading: (b) => `(${b.title})`,
    blockBulletPrefix: () => "",
    msgPrefix: () => "",
    activeMarker: () => "",
    overflowTitle: (b) => b.title,
    windowTag: (node) => tag(node.message.role, node.message.toolName),
  };
}

export async function runExcerptExtractionAsync(
  strategy: Pick<LocatorStrategy, "resolveRef">,
  spec: ExcerptSpec,
  selectedSlots: readonly TimelineSlot[],
  ctx: LocatorStrategyContext,
  label = "excerpt",
  signal?: AbortSignal,
): Promise<ExcerptResult> {
  if (spec.pattern === undefined) {
    return runExcerptExtraction(strategy, spec, selectedSlots, ctx, label);
  }
  if (typeof spec.pattern !== "string" || !spec.pattern.length) {
    return {
      ok: false,
      code: "invalid-excerpt-pattern",
      error: `${label}.pattern must be a non-empty RegExp pattern`,
    };
  }
  if (spec.lineContains !== undefined || spec.from !== undefined || spec.to !== undefined) {
    return {
      ok: false,
      code: "invalid-excerpt",
      error: `${label}.pattern cannot be combined with lineContains/from/to`,
    };
  }
  if (spec.flags !== undefined && typeof spec.flags !== "string") {
    return {
      ok: false,
      code: "invalid-excerpt-flags",
      error: `${label}.flags must be a RegExp flags string`,
    };
  }
  const rawRef = spec.ref;
  const occ = spec.refOccurrence;
  const inRange = new Set(selectedSlots.map((s) => s.slotIndex));
  const resolved = strategy.resolveRef(rawRef, occ, ctx, inRange);
  if (!resolved.ok) {
    const code =
      resolved.code === "not-found"
        ? "excerpt-source-not-found"
        : `excerpt-source-${resolved.code}`;
    return { ok: false, code, error: `${label} ${resolved.error}` };
  }
  const body = ctx.cleanBodies.find((b) => b.slotIndex === resolved.slotIndex);
  if (!body)
    return {
      ok: false,
      code: "excerpt-source-not-found",
      error: `${label} did not resolve to a visible entry`,
    };
  if (!inRange.has(body.slotIndex))
    return {
      ok: false,
      code: "excerpt-source-out-of-range",
      error: `${label} matched an entry outside the folded range`,
    };
  const { runScopedRegex } = await import("../inline.ts");
  const res = await runScopedRegex(body.text, spec.pattern, spec.flags ?? "gm", signal);
  if (!res.ok) {
    const codeMap: Record<string, string> = {
      no_match: "excerpt-regex-no-match",
      invalid_regex: "invalid-excerpt-regex",
      timeout: "excerpt-regex-timeout",
      output_limit: "excerpt-regex-output-limit",
      evaluation_failed: "excerpt-regex-failed",
    };
    return {
      ok: false,
      code: codeMap[res.code] ?? "excerpt-regex-failed",
      error: `${label}.pattern did not match cleanly inside the single matched entry (${res.code})`,
    };
  }
  const lines = res.text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (!lines.length)
    return {
      ok: false,
      code: "excerpt-regex-no-match",
      error: `${label}.pattern matched no non-empty line inside the single matched entry`,
    };
  return { ok: true, lines };
}

export function runExcerptExtraction(
  strategy: Pick<LocatorStrategy, "resolveRef">,
  spec: ExcerptSpec,
  selectedSlots: readonly TimelineSlot[],
  ctx: LocatorStrategyContext,
  label = "excerpt",
): ExcerptResult {
  if (spec.pattern !== undefined) {
    return {
      ok: false,
      code: "excerpt-regex-requires-async",
      error: `${label}.pattern requires async sandboxed extraction`,
    };
  }
  const rawRef = spec.ref;
  const occ = spec.refOccurrence;
  const inRange = new Set(selectedSlots.map((s) => s.slotIndex));
  const resolved = strategy.resolveRef(rawRef, occ, ctx, inRange);
  if (!resolved.ok) {
    const code =
      resolved.code === "not-found"
        ? "excerpt-source-not-found"
        : `excerpt-source-${resolved.code}`;
    return { ok: false, code, error: `${label} ${resolved.error}` };
  }
  const body = ctx.cleanBodies.find((b) => b.slotIndex === resolved.slotIndex);
  if (!body) {
    return {
      ok: false,
      code: "excerpt-source-not-found",
      error: `${label} did not resolve to a visible entry`,
    };
  }
  if (!inRange.has(body.slotIndex)) {
    return {
      ok: false,
      code: "excerpt-source-out-of-range",
      error: `${label} matched an entry outside the folded range`,
    };
  }
  const text = body.text;
  const lines: string[] = [];
  if (spec.lineContains !== undefined) {
    if (typeof spec.lineContains !== "string" || !spec.lineContains.trim()) {
      return {
        ok: false,
        code: "invalid-excerpt-line",
        error: `${label}.lineContains must be a non-empty verbatim substring`,
      };
    }
    if (hasForbiddenAnchorMetadata(spec.lineContains)) {
      return {
        ok: false,
        code: "forbidden-metadata",
        error: `${label}.lineContains cannot target DCP metadata or pruned placeholders`,
      };
    }
    const nonEmpty = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const matching = [...new Set(nonEmpty.filter((line) => line.includes(spec.lineContains!)))];
    if (!matching.length) {
      return {
        ok: false,
        code: "excerpt-line-not-found",
        error: `${label}.lineContains ${JSON.stringify(spec.lineContains)} did not match any non-empty line in the matched entry`,
      };
    }
    if (matching.length > 1) {
      const sample = matching
        .slice(0, 5)
        .map((l, idx) => `  [${idx + 1}] ${JSON.stringify(previewSnippet(l, 90))}`)
        .join("\n");
      return {
        ok: false,
        code: "excerpt-line-ambiguous",
        error: `${label}.lineContains ${JSON.stringify(spec.lineContains)} matched ${matching.length} distinct lines; narrow lineContains to match a single line:\n${sample}`,
      };
    }
    lines.push(matching[0]);
  } else if (spec.from !== undefined || spec.to !== undefined) {
    const from = typeof spec.from === "string" && spec.from ? spec.from : undefined;
    const to = typeof spec.to === "string" && spec.to ? spec.to : undefined;
    if (!from && !to) {
      return {
        ok: false,
        code: "invalid-excerpt",
        error: `${label} from/to must be non-empty substrings`,
      };
    }
    if ((from && hasForbiddenAnchorMetadata(from)) || (to && hasForbiddenAnchorMetadata(to))) {
      return {
        ok: false,
        code: "forbidden-metadata",
        error: `${label} from/to cannot target DCP metadata or pruned placeholders`,
      };
    }
    const start = from ? text.indexOf(from) : 0;
    if (start < 0) {
      return {
        ok: false,
        code: "excerpt-fragment-not-found",
        error: `${label}.from ${JSON.stringify(from)} was not found in the matched entry`,
      };
    }
    const endSearchStart = start + (from ? from.length : 0);
    const endIdx = to ? text.indexOf(to, endSearchStart) : text.length - 1;
    if (to && endIdx < 0) {
      return {
        ok: false,
        code: "excerpt-fragment-not-found",
        error: `${label}.to ${JSON.stringify(to)} was not found after from in the matched entry`,
      };
    }
    const endPos = to ? endIdx + to.length : text.length;
    lines.push(text.slice(start, endPos));
  } else {
    lines.push(text);
  }
  return { ok: true, lines };
}
