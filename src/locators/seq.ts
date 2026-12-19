import { Type, type TSchema } from "typebox";
import type { CleanSlotBody } from "../locator.ts";
import { renderIdSpaceSnapshot } from "../ranges.ts";
import {
  DCP_INLINE_REFERENCE_PROMPT,
  DCP_SELF_INLINE_HINT,
  DCP_SYSTEM_PROMPT,
  runExcerptExtraction,
  runExcerptExtractionAsync,
  type ExcerptResult,
  type ExcerptSpec,
  type LocatorStrategy,
  type RecoveryInput,
  type StrategyReferenceOptions,
  type ToolBuildResult,
} from "./types.ts";
import {
  stripAssistantMessageEcho,
  stripDcpEchoFromString,
  withAppendedText,
} from "../messages.ts";

const normalizeAlias = (raw: string): string => {
  const s = String(raw ?? "")
    .trim()
    .replace(/^[@#]+|[@#]+$/g, "")
    .replace(/:\d+$/, "")
    .trim()
    .toLowerCase();
  const m = /^([mb])(\d+)$/.exec(s);
  return m && Number(m[2]) > 0 ? `${m[1]}${Number(m[2])}` : s;
};

const summaryDescription = (opts: StrategyReferenceOptions): string =>
  opts.inlineMode === "inline" && opts.allowSelf === true
    ? 'Self-contained summary keeping decisions, paths, symbols, facts, and constraints. With inline references enabled, pass "![[self]]" to reuse immediately preceding assistant text.'
    : "Self-contained summary keeping decisions, paths, symbols, facts, and constraints.";

const excerptSchema = () =>
  Type.Array(
    Type.Object({
      ref: Type.String({
        minLength: 1,
        description: "Visible entry reference (alias such as m5 or b1).",
      }),
      lineContains: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional substring matching a single unique line inside the referenced entry.",
        }),
      ),
      from: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional verbatim start marker for a fragment inside the referenced entry.",
        }),
      ),
      to: Type.Optional(
        Type.String({
          minLength: 1,
          description: "Optional verbatim end marker paired with from inside the referenced entry.",
        }),
      ),
      pattern: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Optional JavaScript RegExp pattern evaluated only inside the single matched visible entry.",
        }),
      ),
      flags: Type.Optional(
        Type.String({
          description: 'Optional RegExp flags (default "gm"); ignored when pattern is absent.',
        }),
      ),
    }),
    { description: "Optional verbatim excerpts from visible entries inside the folded range." },
  );

export function buildSeqToolSchema(opts: StrategyReferenceOptions): ToolBuildResult {
  const fields: Record<string, TSchema> = {
    startId: Type.String({
      description: "Start boundary: active message ('m5') or top-level block ('b1').",
    }),
    endId: Type.String({
      description: "Inclusive end boundary ('m18' / 'b2') at or after startId.",
    }),
    title: Type.String({ description: "Concise semantic title for this topic (max 80 chars)." }),
    summary: Type.String({ description: summaryDescription(opts) }),
    priority: Type.Optional(
      Type.Number({ minimum: 1, maximum: 5, default: 3, description: "Importance 1..5." }),
    ),
    obligations: Type.Optional(
      Type.Record(Type.String(), Type.String(), {
        description:
          "Hard key/value obligations carried by this block (must appear verbatim in summary and be carried forward on nested re-folds unless resolved).",
      }),
    ),
    resolvedObligations: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "Obligation keys from covered child blocks explicitly discharged by this fold.",
      }),
    ),
  };
  if (opts.inlineMode === "structured") fields.excerpts = Type.Optional(excerptSchema());
  const baseDescription =
    "Fold a chronological range of active messages (mN) and/or top-level blocks (bK) into one summary block. Raw history stays lossless; invalid boundaries return the ID space and valid ranges.";
  const description =
    opts.inlineMode === "structured"
      ? baseDescription +
        " Optional excerpts copy exact lines, fragments, or scoped RegExp matches from visible entries inside the range."
      : opts.inlineMode === "inline"
        ? baseDescription +
          " In summary text, inline embeds ![[m5]], ![[m5.text]], ![[b1]], and ![[match(m5, /regex/flags)]] reuse visible references."
        : baseDescription;
  return {
    parameters: Type.Object(fields),
    description,
    promptSnippet: "Fold a range of messages or blocks (mN / bK) into a summary block",
  };
}

const isPruneLike = (body: CleanSlotBody | undefined): boolean => Boolean(body?.placeholder);

export const seqStrategy: LocatorStrategy = {
  id: "seq",
  canonicalId: "seq",
  aliases: ["seq"],
  injectsMarkers: true,
  zeroInjection: false,
  usesProseOnly: false,
  rangeParamNames: ["startId", "endId"],
  supportsExcerpts: true,
  supportsDualAnchor: false,
  buildToolSchema: buildSeqToolSchema,
  formatPrompt(opts) {
    const hasSelf = opts.allowSelf === true;
    if (opts.inlineMode === "off") return DCP_SYSTEM_PROMPT;
    if (opts.inlineMode === "structured") {
      return (
        DCP_SYSTEM_PROMPT +
        "\n\n" +
        [
          "Structured excerpts (optional): pass excerpts: [{ ref, lineContains?, from?, to?, pattern?, flags? }] to copy exact visible text into the summary. ref is a visible alias (such as m5 or b1) inside the selected range.",
          "- Use excerpts when exact config, error, command, or user wording matters; include lineContains for a unique line or from/to for a verbatim fragment.",
          '- For predictable lines, set pattern (RegExp pattern) with optional flags (default "gm"), e.g. excerpts: [{ ref: "m5", pattern: "^FAIL.*$" }].',
          "- Excerpts are evaluated only inside the single matched entry; missing or ambiguous refs, lines, or patterns fail closed.",
        ].join("\n")
      );
    }
    return `${DCP_SYSTEM_PROMPT}\n\n${DCP_INLINE_REFERENCE_PROMPT}${hasSelf ? `\n${DCP_SELF_INLINE_HINT}` : ""}`;
  },
  formatNudgeAction() {
    return "Consider folding completed ranges with `compress` using the IDs below.";
  },
  formatErrorRecovery(input: RecoveryInput) {
    if (input.startBody && input.endBody && input.startBody.locatable && input.endBody.locatable) {
      return `Suggested range (closes tool pairs): startId="${input.startBody.alias}", endId="${input.endBody.alias}".`;
    }
    return "";
  },
  anchorForBody(body) {
    return body.alias;
  },
  resolveRange(params, ctx) {
    const rawStart = String(params.startId ?? "");
    const rawEnd = String(params.endId ?? "");
    const startAlias = normalizeAlias(rawStart);
    const endAlias = normalizeAlias(rawEnd);
    const errors: string[] = [];
    if (!ctx.view.state.byAlias.has(startAlias))
      errors.push(`"${rawStart}" is not a valid active ID`);
    if (!ctx.view.state.byAlias.has(endAlias)) errors.push(`"${rawEnd}" is not a valid active ID`);
    if (errors.length) {
      return { ok: false, code: "rangeBoundary", errors, recovery: "" };
    }
    const selected = ctx.view.select(startAlias, endAlias, true);
    if (!selected.ok) {
      const a = selected.alignedSuggestion;
      const hint =
        a && ctx.view.select(a.startId, a.endId).ok
          ? `Suggested range (closes tool pairs): startId="${a.startId}", endId="${a.endId}".`
          : "";
      return { ok: false, code: "rangeBoundary", errors: selected.errors, recovery: hint };
    }
    return { ok: true, startAlias, endAlias };
  },
  resolveRef(ref, _occ, ctx, withinSlotIndices) {
    if (typeof ref !== "string") {
      return {
        ok: false,
        code: "invalid-query",
        error: "reference must be a visible alias string",
      };
    }
    const normalized = normalizeAlias(ref);
    const alias = ctx.view.state.byAlias.has(normalized) ? normalized : undefined;
    if (!alias) {
      return {
        ok: false,
        code: "not-found",
        error: `${JSON.stringify(ref)} did not match any visible entry`,
      };
    }
    const body = ctx.cleanBodies.find((b) => b.alias === alias);
    if (!body || !body.locatable || body.placeholder) {
      return {
        ok: false,
        code: isPruneLike(body) ? "placeholder" : "not-found",
        error: `${JSON.stringify(ref)} is not a locatable visible entry`,
      };
    }
    if (withinSlotIndices && !withinSlotIndices.has(body.slotIndex)) {
      return {
        ok: false,
        code: "out-of-range",
        error: `${JSON.stringify(ref)} matched an entry outside the folded range`,
      };
    }
    return { ok: true, slotIndex: body.slotIndex, alias: body.alias };
  },
  extractExcerpt(spec: ExcerptSpec, selectedSlots, ctx): ExcerptResult {
    return runExcerptExtraction(seqStrategy, spec, selectedSlots, ctx, "excerpts[0]");
  },
  extractExcerptAsync(spec, selectedSlots, ctx, signal): Promise<ExcerptResult> {
    return runExcerptExtractionAsync(seqStrategy, spec, selectedSlots, ctx, "excerpts[0]", signal);
  },
  renderSpaceSnapshot(view, _bodies, opts = {}) {
    return renderIdSpaceSnapshot(view, opts);
  },
  blockPlaceholder(block) {
    return `[DCP Block #${block.alias} | depth:${block.depth} | priority:${block.priority} | covers ${block.coveredMessageCount} msgs | ${block.title}]\n${block.summary}`;
  },
  tagMessage(message, alias) {
    return withAppendedText(message as never, `\n@${alias}@`) as never;
  },
  formatRecall() {
    return {
      blockLabel: (b) => `#${b.alias}`,
      blockHeading: (b) => `#${b.alias} (${b.title})`,
      blockBulletPrefix: (b) => `#${b.alias} `,
      msgPrefix: (alias) => `${alias} | `,
      activeMarker: (alias) => ` | @${alias}@`,
      overflowTitle: (b) => `#${b.alias}: ${b.title}`,
      windowTag: (node) => node.alias,
    };
  },
  stripEchoString(text) {
    return stripDcpEchoFromString(text, "seq");
  },
  stripEchoMessage(message) {
    return stripAssistantMessageEcho(message as never, "seq") as never;
  },
};

export const buildSeqStrategy = () => seqStrategy;
