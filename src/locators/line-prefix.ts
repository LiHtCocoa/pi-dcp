import { Type, type TSchema } from "typebox";
import type { CleanSlotBody } from "../locator.ts";
import {
  estimateTokensFromChars,
  formatTokenCount,
  stripAssistantMessageEcho,
  stripDcpEchoFromString,
} from "../messages.ts";
import { buildSpaceTopology } from "../ranges.ts";
import {
  DCP_SELF_INLINE_HINT,
  collapseWhitespace,
  hasForbiddenAnchorMetadata,
  makeZeroInjectionRecallFormatting,
  nonWhitespaceLength,
  runExcerptExtraction,
  runExcerptExtractionAsync,
  safeBodyText,
  type ExcerptResult,
  type LocatorRangeResult,
  type LocatorRefResult,
  type LocatorStrategy,
  type LocatorStrategyContext,
  type RecoveryInput,
  type StrategyReferenceOptions,
  type ToolBuildResult,
} from "./types.ts";

const ELLIPSIS_RE = /\.{3,}|\u2026/;
const FMT = (text: string): string => text.replace(/~/g, String.fromCharCode(96));
const SNAPSHOT_PREFIX_MIN_LEN = 4;
const SNAPSHOT_PREFIX_MAX_LEN = 32;
const SNAPSHOT_SCAN_LINES = 5;

type RoleName = "user" | "assistant" | "tool" | "block";
type Occurrence = "earliest" | "latest" | number;

const roleOf = (body: CleanSlotBody): RoleName => {
  if (body.kind === "block" || body.role === "block") return "block";
  if (body.role === "user") return "user";
  if (body.role === "assistant") return "assistant";
  return "tool";
};

const cleanBoundary = (text: string, maxLen: number): string => {
  const flat = collapseWhitespace(text);
  if (flat.length <= maxLen) return flat;
  const slice = flat.slice(0, maxLen);
  const sentenceEnd = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("; "),
  );
  if (sentenceEnd >= Math.floor(maxLen * 0.4)) {
    return slice
      .slice(0, sentenceEnd + 1)
      .replace(/[,;:\-]+$/, "")
      .trimEnd();
  }
  const wordBoundary = slice.lastIndexOf(" ");
  if (wordBoundary >= Math.floor(maxLen * 0.4)) {
    return slice
      .slice(0, wordBoundary)
      .replace(/[,;:\-]+$/, "")
      .trimEnd();
  }
  const nextSpace = flat.indexOf(" ", maxLen);
  return nextSpace > 0 ? flat.slice(0, nextSpace) : flat;
};

const boundedShortPrefix = (text: string, maxLen: number): string => {
  const flat = collapseWhitespace(text);
  if (flat.length <= maxLen) return flat;
  const slice = flat.slice(0, maxLen);
  const wordBoundary = slice.lastIndexOf(" ");
  if (wordBoundary >= Math.floor(maxLen * 0.5)) {
    return slice.slice(0, wordBoundary).trimEnd();
  }
  return slice.trimEnd();
};

const offPrompt = (): string =>
  FMT(
    [
      "This session uses ~compress~ to keep working context high-signal and within the configured token budget.",
      "",
      "- Mechanics: ~compress~ folds a chronological range of messages and/or top-level summary blocks into one summary block using ~start~ and ~end~ unique line-prefix anchors copied from visible lines (whitespace normalized; no ellipsis). Optional ~user:/assistant:/tool:/block:~ prefix scopes a match; ~startOccurrence~/~endOccurrence~ disambiguates repeats. Unresolved or ambiguous anchors fail closed. Raw history stays lossless. Ranges cannot overlap the current turn or split a ~toolCall~/~toolResult~ pair.",
      '- Example (codemode): ~await tools.compress({ start: "<unique line prefix>", end: "<unique line prefix>", title: "<short title>", summary: "<self-contained summary>" })~; ~api("compress")~ prints the schema.',
      "- Summaries: Keep exact file paths, symbols, decisions, constraints, and user intent.",
      "- Metadata: DCP block headers and ~<dcp-system-reminder>~ blocks are environment metadata; never reuse them as anchors.",
      "- Pressure reminders are snapshots; follow the latest visible timeline and compression results.",
    ].join("\n"),
  );

const structuredPrompt = (): string =>
  FMT(
    [
      "Structured excerpts (optional): pass ~excerpts: [{ ref, lineContains?, from?, to?, pattern?, flags? }]~ to copy exact visible text without retyping. ~ref~ uses the same line-prefix grammar (optionally ~user:/assistant:/tool:/block:~ prefixed) inside the selected range.",
      "- Use excerpts for exact config, error, command, or user wording; ~lineContains~ selects a unique line, ~from~/~to~ a verbatim fragment.",
      '- For predictable lines set ~pattern~ (RegExp) and optional ~flags~ (default ~gm~), e.g. excerpts: [{ ref: "<line-prefix>", pattern: "^FAIL.*$" }].',
      "- Excerpts run only inside the single matched entry; missing or ambiguous refs, lines, or patterns fail closed.",
    ].join("\n"),
  );

const inlinePrompt = (): string =>
  FMT(
    [
      "In ~compress.summary~, embed visible text with ~![[quote:<line-prefix>]]~ (entry) or ~![[quote:<line-prefix>.text]]~ (prose only); the anchor uses the same line-prefix grammar (optional ~user:/assistant:/tool:/block:~ prefix, e.g. ~quote:user: <prefix>~).",
      "When exact wording matters, prefer ~![[quote:<line-prefix>]]~ over retyping; retype only if no line matches.",
      "For predictable details use JavaScript RegExp: ~![[match(quote:<line-prefix>, /^FAIL.*$/gm)]]~ keeps only lines starting with FAIL.",
    ].join("\n"),
  );

const linePrefixNudgeAction = (): string =>
  FMT(
    "Consider folding completed ranges with ~compress~ using the compact line-prefix anchors below (when an anchor ends with ~(occ:N)~, pass ~N~ as ~startOccurrence~/~endOccurrence~).",
  );

const summaryDescription = (opts: StrategyReferenceOptions): string => {
  const base = "Self-contained summary keeping decisions, paths, symbols, facts, and constraints.";
  if (opts.inlineMode === "inline" && opts.allowSelf === true) {
    return (
      base +
      ' With inline references enabled, pass "![[self]]" to reuse immediately preceding assistant text.'
    );
  }
  return base;
};

const occurrenceSchema = (label: string): TSchema =>
  Type.Optional(
    Type.Union([Type.Literal("earliest"), Type.Literal("latest"), Type.Integer({ minimum: 1 })], {
      description:
        "Optional " +
        label +
        ' match selector: "earliest", "latest", or a 1-based occurrence index.',
    }),
  );

const makeExcerptsSchema = (): TSchema =>
  Type.Optional(
    Type.Array(
      Type.Object({
        ref: Type.String({
          minLength: 1,
          description:
            "Visible entry reference: a unique line-prefix anchor copied from the start of a visible line in that entry; optional prefix user:/assistant:/tool:/block: scopes the match.",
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
            description:
              "Optional verbatim start marker for a fragment inside the referenced entry.",
          }),
        ),
        to: Type.Optional(
          Type.String({
            minLength: 1,
            description:
              "Optional verbatim end marker paired with from inside the referenced entry.",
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
      {
        description:
          "Optional verbatim excerpts copied from visible entries inside the folded range; ref uses a unique line-prefix anchor.",
      },
    ),
  );

type AnchorParseResult =
  | {
      readonly ok: true;
      readonly normalized: string;
      readonly role?: RoleName;
      readonly literalNormalized?: string;
    }
  | {
      readonly ok: false;
      readonly code: "invalid-query" | "forbidden-metadata";
      readonly error: string;
    };

type InternalFailureCode =
  | "invalid-query"
  | "forbidden-metadata"
  | "not-found"
  | "ambiguous"
  | "occurrence-out-of-range";

type InternalEndpointResult =
  | { readonly ok: true; readonly body: CleanSlotBody; readonly matchCount: number }
  | {
      readonly ok: false;
      readonly code: InternalFailureCode;
      readonly error: string;
      readonly matched: readonly CleanSlotBody[];
      readonly normalizedQuery?: string;
    };

const parseRolePrefix = (
  value: string,
): { readonly role?: RoleName; readonly text: string } | { readonly error: string } => {
  const match = /^(user|assistant|tool|block)\s*:\s*(.*)$/i.exec(value.trim());
  if (!match) return { text: value };
  const role = match[1].toLowerCase() as RoleName;
  const text = match[2].trim();
  if (!text) return { error: "role prefix must be followed by a non-empty line-prefix anchor" };
  return { role, text };
};

const parseLinePrefixQuery = (raw: unknown, label: string): AnchorParseResult => {
  let value: string;
  if (typeof raw === "string") {
    value = raw;
  } else if (Array.isArray(raw)) {
    if (raw.length !== 1 || typeof raw[0] !== "string") {
      return {
        ok: false,
        code: "invalid-query",
        error:
          label + " must be a single line-prefix anchor string or a 1-element array of strings",
      };
    }
    value = raw[0];
  } else {
    return {
      ok: false,
      code: "invalid-query",
      error: label + " must be a line-prefix anchor string or a 1-element array of strings",
    };
  }
  if (hasForbiddenAnchorMetadata(value)) {
    return {
      ok: false,
      code: "forbidden-metadata",
      error:
        label +
        " cannot target DCP metadata, markers, or pruned placeholders; use the start of a visible line instead",
    };
  }
  if (!value.trim()) {
    return {
      ok: false,
      code: "invalid-query",
      error: label + " line-prefix anchor must not be empty or whitespace-only",
    };
  }
  if (ELLIPSIS_RE.test(value)) {
    return {
      ok: false,
      code: "invalid-query",
      error:
        label + " line-prefix anchor cannot contain an ellipsis; provide the verbatim line start",
    };
  }
  const roleParsed = parseRolePrefix(value);
  if ("error" in roleParsed) {
    return { ok: false, code: "invalid-query", error: label + " " + roleParsed.error };
  }
  const normalized = collapseWhitespace(roleParsed.text);
  if (nonWhitespaceLength(normalized) < 1) {
    return {
      ok: false,
      code: "invalid-query",
      error: label + " line-prefix anchor must contain at least 1 non-whitespace character",
    };
  }
  return roleParsed.role
    ? {
        ok: true,
        normalized,
        role: roleParsed.role,
        literalNormalized: collapseWhitespace(value),
      }
    : { ok: true, normalized };
};

const parseOccurrence = (
  raw: unknown,
  field: string,
):
  | { readonly ok: true; readonly occurrence?: Occurrence }
  | { readonly ok: false; readonly error: string } => {
  if (raw === undefined) return { ok: true };
  if (raw === "earliest" || raw === "latest") return { ok: true, occurrence: raw };
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
    return { ok: true, occurrence: raw };
  }
  return {
    ok: false,
    error: field + ' occurrence must be "earliest", "latest", or a positive 1-based integer',
  };
};

const normalizedLines = (text: string): string[] =>
  text.split(/\r?\n/).map((line) => collapseWhitespace(line));

const isEligibleBody = (body: CleanSlotBody): boolean =>
  body.locatable && !body.placeholder && !hasForbiddenAnchorMetadata(body.matchText);

const lineMatchesQuery = (line: string, normalizedQuery: string): boolean =>
  line.length > 0 && line.startsWith(normalizedQuery);

const bodyMatchesQuery = (
  body: CleanSlotBody,
  parsed: { readonly normalized: string; readonly role?: RoleName },
): boolean => {
  if (!isEligibleBody(body)) return false;
  if (parsed.role && roleOf(body) !== parsed.role) return false;
  return normalizedLines(body.matchText).some((line) => lineMatchesQuery(line, parsed.normalized));
};

const matchingBodies = (
  pool: readonly CleanSlotBody[],
  parsed: { readonly normalized: string; readonly role?: RoleName },
): CleanSlotBody[] => pool.filter((body) => bodyMatchesQuery(body, parsed));

const contextSafePool = (
  ctx: LocatorStrategyContext,
  withinSlotIndices?: ReadonlySet<number>,
): CleanSlotBody[] => {
  if (withinSlotIndices !== undefined) {
    return ctx.cleanBodies.filter((body) => withinSlotIndices.has(body.slotIndex));
  }
  const limit = Math.max(0, ctx.limit);
  return ctx.cleanBodies.filter((body) => body.slotIndex < limit);
};

const resolveMatchesForParsed = (
  pool: readonly CleanSlotBody[],
  parsed: Extract<AnchorParseResult, { ok: true }>,
): { readonly matches: CleanSlotBody[]; readonly effectiveQuery: string } => {
  const primary = matchingBodies(pool, parsed);
  if (primary.length > 0 || !parsed.role || !parsed.literalNormalized) {
    return { matches: primary, effectiveQuery: parsed.normalized };
  }
  const literal = matchingBodies(pool, { normalized: parsed.literalNormalized });
  return {
    matches: literal,
    effectiveQuery: literal.length > 0 ? parsed.literalNormalized : parsed.normalized,
  };
};

const resolveEndpointFromPool = (
  query: unknown,
  occurrenceRaw: unknown,
  pool: readonly CleanSlotBody[],
  label: string,
  occurrenceFieldName: string,
): InternalEndpointResult => {
  const parsed = parseLinePrefixQuery(query, label);
  if (!parsed.ok) {
    return { ok: false, code: parsed.code, error: parsed.error, matched: [] };
  }
  const occ = parseOccurrence(occurrenceRaw, label);
  if (!occ.ok) {
    return {
      ok: false,
      code: "invalid-query",
      error: occ.error,
      matched: [],
      normalizedQuery: parsed.normalized,
    };
  }
  const { matches, effectiveQuery } = resolveMatchesForParsed(pool, parsed);
  if (matches.length === 0) {
    return {
      ok: false,
      code: "not-found",
      error:
        label +
        " line-prefix anchor " +
        JSON.stringify(effectiveQuery) +
        " did not match any visible entry",
      matched: [],
      normalizedQuery: effectiveQuery,
    };
  }
  const occurrence = occ.occurrence;
  if (matches.length === 1) {
    if (typeof occurrence === "number" && occurrence !== 1) {
      return {
        ok: false,
        code: "occurrence-out-of-range",
        error:
          label +
          " requested occurrence " +
          String(occurrence) +
          ", but only 1 visible entry matched",
        matched: matches,
        normalizedQuery: effectiveQuery,
      };
    }
    return { ok: true, body: matches[0], matchCount: 1 };
  }
  if (occurrence === "earliest") return { ok: true, body: matches[0], matchCount: matches.length };
  if (occurrence === "latest")
    return { ok: true, body: matches[matches.length - 1], matchCount: matches.length };
  if (typeof occurrence === "number") {
    if (occurrence > matches.length) {
      return {
        ok: false,
        code: "occurrence-out-of-range",
        error:
          label +
          " requested occurrence " +
          String(occurrence) +
          ", but only " +
          String(matches.length) +
          " visible entries matched",
        matched: matches,
        normalizedQuery: effectiveQuery,
      };
    }
    return { ok: true, body: matches[occurrence - 1], matchCount: matches.length };
  }
  return {
    ok: false,
    code: "ambiguous",
    error:
      label +
      " line-prefix anchor matched " +
      String(matches.length) +
      " visible entries; use a longer unique line prefix or pass " +
      occurrenceFieldName +
      ' ("earliest", "latest", or 1..' +
      String(matches.length) +
      ")",
    matched: matches,
    normalizedQuery: effectiveQuery,
  };
};

const commonPrefixLength = (a: string, b: string): number => {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
};

const formatAnchor = (candidate: string, body: CleanSlotBody, rolesEnabled: boolean): string =>
  rolesEnabled ? roleOf(body) + ": " + candidate : candidate;

const isUniqueAnchorForBody = (
  candidate: string,
  targetSlotIndex: number,
  pool: readonly CleanSlotBody[],
  labelWithRole: boolean,
  targetBody: CleanSlotBody,
): boolean => {
  const anchor = formatAnchor(candidate, targetBody, labelWithRole);
  const parsed = parseLinePrefixQuery(anchor, "anchor");
  if (!parsed.ok) return false;
  const { matches } = resolveMatchesForParsed(pool, parsed);
  return matches.length === 1 && matches[0].slotIndex === targetSlotIndex;
};

const uniqueAnchorFromLine = (
  line: string,
  target: CleanSlotBody,
  pool: readonly CleanSlotBody[],
  rolesEnabled: boolean,
  maxFormattedLen?: number,
): string | undefined => {
  const lineNorm = collapseWhitespace(line);
  if (!lineNorm || nonWhitespaceLength(lineNorm) < 1) return undefined;
  const ellipsisMatch = ELLIPSIS_RE.exec(lineNorm);
  const capIndex = ellipsisMatch ? ellipsisMatch.index : lineNorm.length;
  const capped = lineNorm.slice(0, capIndex).trimEnd();
  if (!capped || hasForbiddenAnchorMetadata(capped)) return undefined;

  const rolePrefixLen = rolesEnabled ? roleOf(target).length + 2 : 0;
  const effectiveMaxLen =
    maxFormattedLen !== undefined
      ? Math.min(capped.length, maxFormattedLen - rolePrefixLen)
      : capped.length;
  if (effectiveMaxLen < 1) return undefined;

  const targetRole = rolesEnabled ? roleOf(target) : undefined;
  let maxLcp = 0;
  for (const body of pool) {
    if (
      body.slotIndex === target.slotIndex ||
      !isEligibleBody(body) ||
      (targetRole && roleOf(body) !== targetRole)
    )
      continue;
    for (const otherLine of normalizedLines(body.matchText)) {
      if (!otherLine) continue;
      const lcp = commonPrefixLength(lineNorm, otherLine);
      if (lcp > maxLcp) maxLcp = lcp;
      if (maxLcp >= effectiveMaxLen) break;
    }
    if (maxLcp >= effectiveMaxLen) break;
  }

  const minLen = Math.max(1, maxLcp + 1);
  if (minLen > effectiveMaxLen) return undefined;

  const floorLen = Math.min(effectiveMaxLen, Math.max(minLen, SNAPSHOT_PREFIX_MIN_LEN));

  if (/\s/.test(capped)) {
    const wordCap = Math.min(effectiveMaxLen, floorLen + 16);
    for (let len = floorLen; len <= wordCap; len++) {
      const atBoundary = len === capped.length || /\s/.test(lineNorm[len]);
      if (!atBoundary) continue;
      const candidate = lineNorm.slice(0, len).trimEnd();
      if (
        candidate &&
        nonWhitespaceLength(candidate) >= 1 &&
        !hasForbiddenAnchorMetadata(candidate) &&
        isUniqueAnchorForBody(candidate, target.slotIndex, pool, rolesEnabled, target)
      ) {
        return formatAnchor(candidate, target, rolesEnabled);
      }
    }
  }

  for (const len of [floorLen, minLen]) {
    const candidate = lineNorm.slice(0, len).trimEnd();
    if (
      candidate &&
      nonWhitespaceLength(candidate) >= 1 &&
      !hasForbiddenAnchorMetadata(candidate) &&
      isUniqueAnchorForBody(candidate, target.slotIndex, pool, rolesEnabled, target)
    ) {
      return formatAnchor(candidate, target, rolesEnabled);
    }
  }
  return undefined;
};

const uniqueAnchorsForBody = (
  body: CleanSlotBody,
  pool: readonly CleanSlotBody[],
  rolesEnabled: boolean,
  maxCount = 2,
  maxFormattedLen?: number,
): string[] => {
  if (!isEligibleBody(body)) return [];
  const out: string[] = [];
  for (const line of normalizedLines(body.matchText)) {
    if (!line) continue;
    const candidate = uniqueAnchorFromLine(line, body, pool, rolesEnabled, maxFormattedLen);
    if (candidate && !out.includes(candidate)) out.push(candidate);
    if (out.length >= maxCount) break;
  }
  return out;
};

const fallbackPrefixForBody = (body: CleanSlotBody, rolesEnabled: boolean): string => {
  for (const line of normalizedLines(body.matchText)) {
    if (!line || hasForbiddenAnchorMetadata(line)) continue;
    const ellipsisMatch = ELLIPSIS_RE.exec(line);
    const capped = (ellipsisMatch ? line.slice(0, ellipsisMatch.index) : line).trimEnd();
    if (!capped || hasForbiddenAnchorMetadata(capped)) continue;
    const candidate = capped.slice(0, 1).trimEnd() || capped;
    return formatAnchor(candidate, body, rolesEnabled);
  }
  return "";
};

const collectLocatableBodies = (
  bodies: readonly (CleanSlotBody | undefined)[],
): CleanSlotBody[] => {
  const seen = new Set<number>();
  const out: CleanSlotBody[] = [];
  for (const body of bodies) {
    if (!body || !isEligibleBody(body) || seen.has(body.slotIndex)) continue;
    seen.add(body.slotIndex);
    out.push(body);
  }
  return out;
};

const recoverySources = (
  input: RecoveryInput,
): { readonly pool: CleanSlotBody[]; readonly ordered: CleanSlotBody[] } => {
  const safe = collectLocatableBodies(input.safeBodies ?? []);
  const pool = collectLocatableBodies([...safe, input.startBody, input.endBody]);
  const ordered = collectLocatableBodies([input.startBody, input.endBody]);
  const add = (body: CleanSlotBody) => {
    if (!ordered.some((item) => item.slotIndex === body.slotIndex)) ordered.push(body);
  };
  if (safe.length <= 3) {
    for (const body of safe) add(body);
  } else {
    add(safe[0]);
    add(safe[Math.floor(safe.length / 2)]);
    add(safe[safe.length - 1]);
  }
  for (const body of pool) {
    if (ordered.length >= 3) break;
    add(body);
  }
  return { pool, ordered };
};

const recoveryAnchors = (input: RecoveryInput, rolesEnabled: boolean, limit = 3): string[] => {
  const { pool, ordered } = recoverySources(input);
  if (!pool.length) return [];
  const out: string[] = [];
  for (const body of ordered) {
    const [anchor] = uniqueAnchorsForBody(body, pool, rolesEnabled, 1);
    if (anchor && !out.includes(anchor)) out.push(anchor);
    if (out.length >= limit) break;
  }
  if (out.length < 2) {
    for (const body of ordered) {
      const candidates = uniqueAnchorsForBody(body, pool, rolesEnabled, 2);
      for (const anchor of candidates) {
        if (!out.includes(anchor)) out.push(anchor);
        if (out.length >= 2) break;
      }
      if (out.length >= 2) break;
    }
  }
  return out.slice(0, limit);
};

const formatAnchorList = (anchors: readonly string[]): string =>
  anchors.map((anchor) => "- " + JSON.stringify(anchor)).join("\n");

const anchorsForResolutionFailure = (
  failure: Extract<InternalEndpointResult, { ok: false }>,
  pool: readonly CleanSlotBody[],
  rolesEnabled: boolean,
): string[] => {
  if (failure.code !== "not-found" && failure.code !== "ambiguous") return [];
  const input: RecoveryInput = {
    kind: failure.code === "ambiguous" ? "ambiguity" : "endpointNotFound",
    safeBodies: [...failure.matched, ...pool],
  };
  return recoveryAnchors(input, rolesEnabled, 3);
};

const snippetForBody = (body: CleanSlotBody, normalizedQuery?: string): string => {
  const lines = normalizedLines(body.matchText);
  const hit = normalizedQuery
    ? lines.find((line) => lineMatchesQuery(line, normalizedQuery))
    : undefined;
  return cleanBoundary(hit ?? safeBodyText(body), 120);
};

const safeSampleBodies = (pool: readonly CleanSlotBody[]): CleanSlotBody[] => {
  const locatable = pool.filter(isEligibleBody);
  if (locatable.length <= 3) return locatable;
  return [
    locatable[0],
    locatable[Math.floor(locatable.length / 2)],
    locatable[locatable.length - 1],
  ];
};

const mapRangeFailureCode = (code: InternalFailureCode): string => {
  if (code === "not-found") return "endpointNotFound";
  if (code === "ambiguous") return "ambiguity";
  return code;
};

const shortestUniqueAnchorInLines = (
  body: CleanSlotBody,
  pool: readonly CleanSlotBody[],
  rolesEnabled: boolean,
  maxFormattedLen: number,
  maxScanLines = SNAPSHOT_SCAN_LINES,
): string | undefined => {
  if (!isEligibleBody(body)) return undefined;
  let scanned = 0;
  let best: string | undefined;
  for (const line of normalizedLines(body.matchText)) {
    if (!line) continue;
    scanned++;
    const candidate = uniqueAnchorFromLine(line, body, pool, rolesEnabled, maxFormattedLen);
    if (candidate) {
      if (scanned === 1) return candidate;
      if (!best || candidate.length < best.length) best = candidate;
    }
    if (scanned >= maxScanLines) break;
  }
  return best;
};

const numberedOccurrenceAnchorForBody = (
  body: CleanSlotBody,
  pool: readonly CleanSlotBody[],
  maxPrefixLen: number,
): string | undefined => {
  for (const line of normalizedLines(body.matchText)) {
    if (!line || hasForbiddenAnchorMetadata(line)) continue;
    const ellipsisMatch = ELLIPSIS_RE.exec(line);
    const clean = (ellipsisMatch ? line.slice(0, ellipsisMatch.index) : line).trimEnd();
    if (!clean || hasForbiddenAnchorMetadata(clean)) continue;
    const base = boundedShortPrefix(clean, maxPrefixLen);
    if (!base || hasForbiddenAnchorMetadata(base)) continue;
    const parsed = parseLinePrefixQuery(base, "anchor");
    if (!parsed.ok) continue;
    const { matches } = resolveMatchesForParsed(pool, parsed);
    const idx = matches.findIndex((item) => item.slotIndex === body.slotIndex);
    if (idx < 0) continue;
    return matches.length === 1 ? base : `${base} (occ:${idx + 1})`;
  }
  return undefined;
};

const snapshotAnchorForBody = (
  body: CleanSlotBody,
  pool: readonly CleanSlotBody[],
  labelWithRole: boolean,
): string => {
  if (body.kind === "block") {
    const rawTitle = normalizedLines(body.title ?? "").find(
      (line) => line.length > 0 && !hasForbiddenAnchorMetadata(line),
    );
    if (rawTitle && rawTitle.length <= SNAPSHOT_PREFIX_MAX_LEN) {
      if (isUniqueAnchorForBody(rawTitle, body.slotIndex, pool, labelWithRole, body)) {
        return formatAnchor(rawTitle, body, labelWithRole);
      }
      const roleTitle = formatAnchor(rawTitle, body, true);
      if (
        !labelWithRole &&
        roleTitle.length <= SNAPSHOT_PREFIX_MAX_LEN &&
        isUniqueAnchorForBody(rawTitle, body.slotIndex, pool, true, body)
      ) {
        return roleTitle;
      }
    }
  }
  const unique = shortestUniqueAnchorInLines(body, pool, labelWithRole, SNAPSHOT_PREFIX_MAX_LEN);
  if (unique) return unique;
  if (!labelWithRole) {
    const roleUnique = shortestUniqueAnchorInLines(body, pool, true, SNAPSHOT_PREFIX_MAX_LEN);
    if (roleUnique) return roleUnique;
  }
  const numbered = numberedOccurrenceAnchorForBody(body, pool, SNAPSHOT_PREFIX_MAX_LEN);
  if (numbered) return numbered;
  return fallbackPrefixForBody(body, labelWithRole);
};

const tokCount = (chars: number): string => formatTokenCount(estimateTokensFromChars(chars));

const OFF_PROMPT = offPrompt();
const STRUCTURED_PROMPT = structuredPrompt();
const INLINE_PROMPT = inlinePrompt();

export const linePrefixStrategy: LocatorStrategy = {
  id: "line-prefix",
  canonicalId: "line-prefix",
  aliases: ["line-prefix"],
  injectsMarkers: false,
  zeroInjection: true,
  usesProseOnly: true,
  rangeParamNames: ["start", "end"],
  supportsExcerpts: true,
  supportsDualAnchor: false,

  buildToolSchema(opts: StrategyReferenceOptions): ToolBuildResult {
    const boundaryDescription = (which: string): string =>
      which +
      " boundary: unique line-prefix anchor copied verbatim from the start of a visible line (one or more non-whitespace characters; whitespace normalized; no ellipsis); optional role prefix user:/assistant:/tool:/block: scopes the match, omitting it matches all roles.";
    const fields: Record<string, TSchema> = {
      start: Type.String({ description: boundaryDescription("Start") }),
      end: Type.String({ description: boundaryDescription("Inclusive end") }),
      startOccurrence: occurrenceSchema("start"),
      endOccurrence: occurrenceSchema("end"),
      title: Type.String({
        description: "Concise semantic title for this topic (max 80 chars).",
      }),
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
    if (opts.inlineMode === "structured") fields.excerpts = makeExcerptsSchema();
    const baseDesc =
      "Fold a chronological range of visible messages and/or top-level summary blocks using unique line-prefix anchors (optionally role-prefixed with user:/assistant:/tool:/block:) into one summary block. Raw history stays lossless; invalid or ambiguous boundaries are rejected fail-closed with safe candidates.";
    const description =
      opts.inlineMode === "structured"
        ? baseDesc +
          " Optional excerpts copy exact lines, fragments, or scoped RegExp matches from visible entries inside the range."
        : opts.inlineMode === "inline"
          ? baseDesc +
            " In summary text, inline embeds ![[quote:<line-prefix>]], ![[quote:<line-prefix>.text]], and ![[match(quote:<line-prefix>, /regex/flags)]] reuse the same visible anchor grammar."
          : baseDesc;
    return {
      parameters: Type.Object(fields),
      description,
      promptSnippet:
        "Fold a range of visible entries using unique line-prefix anchors into a summary block",
    };
  },

  formatPrompt(opts: StrategyReferenceOptions): string {
    if (opts.inlineMode === "off") return OFF_PROMPT;
    if (opts.inlineMode === "structured") return OFF_PROMPT + "\n\n" + STRUCTURED_PROMPT;
    const self = opts.allowSelf === true ? "\n" + DCP_SELF_INLINE_HINT : "";
    return OFF_PROMPT + "\n\n" + INLINE_PROMPT + self;
  },

  formatNudgeAction(): string {
    return linePrefixNudgeAction();
  },

  formatErrorRecovery(input: RecoveryInput): string {
    if (
      input.kind === "endpointNotFound" ||
      input.kind === "ambiguity" ||
      input.kind === "rangeBoundary"
    ) {
      const anchors = recoveryAnchors(input, false, 3);
      if (anchors.length) {
        const intro =
          input.kind === "ambiguity"
            ? "That boundary matched multiple visible entries. Copy a unique line-prefix candidate from the visible timeline:"
            : input.kind === "rangeBoundary"
              ? "The range boundary could not be closed safely. Copy a unique line-prefix candidate from the visible timeline:"
              : "No visible entry matched that boundary. Copy a unique line-prefix candidate from the visible timeline:";
        return intro + "\n" + formatAnchorList(anchors);
      }
      return "Copy a line-prefix anchor from the start of a visible line (optionally prefixed with user:, assistant:, tool:, or block:) that uniquely identifies one entry.";
    }
    if (input.kind === "reversed") {
      return "Start anchor appears after end anchor. Choose an earlier start line prefix or a later end line prefix.";
    }
    if (input.kind === "activeTurn") {
      return "The anchor matches only the active turn, which cannot be compressed. Choose a prefix from earlier visible entries.";
    }
    if (input.kind === "singleBlock") {
      return "The selected anchor is already a single summary block. Choose a wider range or wait for new completed entries.";
    }
    return "Re-check the start and end line-prefix anchors against the visible timeline.";
  },

  anchorForBody(body: CleanSlotBody, ctx: LocatorStrategyContext): string {
    const pool = collectLocatableBodies(contextSafePool(ctx));
    const withTarget = pool.some((item) => item.slotIndex === body.slotIndex)
      ? pool
      : collectLocatableBodies([...pool, body]);
    const [anchor] = uniqueAnchorsForBody(body, withTarget, false, 1);
    if (anchor) return anchor;
    const [roleAnchor] = uniqueAnchorsForBody(body, withTarget, true, 1);
    if (roleAnchor) return roleAnchor;
    return fallbackPrefixForBody(body, false);
  },

  resolveRange(params: Record<string, unknown>, ctx: LocatorStrategyContext): LocatorRangeResult {
    const pool = contextSafePool(ctx);
    const startRes = resolveEndpointFromPool(
      params.start,
      params.startOccurrence,
      pool,
      "start",
      "startOccurrence",
    );
    const endRes = resolveEndpointFromPool(
      params.end,
      params.endOccurrence,
      pool,
      "end",
      "endOccurrence",
    );
    if (!startRes.ok || !endRes.ok) {
      const errors: string[] = [];
      const appendError = (failure: Extract<InternalEndpointResult, { ok: false }>) => {
        const anchors = anchorsForResolutionFailure(failure, pool, false);
        errors.push(
          anchors.length
            ? failure.error + ".\nSafe line-prefix candidates:\n" + formatAnchorList(anchors)
            : failure.error,
        );
      };
      if (!startRes.ok) appendError(startRes);
      if (!endRes.ok) appendError(endRes);
      const failed = !startRes.ok
        ? startRes
        : (endRes as Extract<InternalEndpointResult, { ok: false }>);
      const code = mapRangeFailureCode(failed.code);
      const startFailure = !startRes.ok ? startRes : undefined;
      const endFailure = !endRes.ok ? endRes : undefined;
      const recoveryBuckets = collectLocatableBodies([
        ...(startFailure?.matched ?? []),
        ...(endFailure?.matched ?? []),
        startRes.ok ? startRes.body : undefined,
        endRes.ok ? endRes.body : undefined,
      ]);
      const input: RecoveryInput = {
        kind:
          code === "endpointNotFound"
            ? "endpointNotFound"
            : code === "ambiguity"
              ? "ambiguity"
              : "other",
        ...(startRes.ok
          ? { startBody: startRes.body }
          : startFailure?.matched[0]
            ? { startBody: startFailure.matched[0] }
            : {}),
        ...(endRes.ok
          ? { endBody: endRes.body }
          : endFailure?.matched[0]
            ? { endBody: endFailure.matched[0] }
            : {}),
        safeBodies: recoveryBuckets.length ? [...recoveryBuckets, ...pool] : pool,
      };
      const recovery = this.formatErrorRecovery(input);
      return { ok: false, code, errors, recovery };
    }
    return {
      ok: true,
      startAlias: startRes.body.alias,
      endAlias: endRes.body.alias,
      startSlotIndex: startRes.body.slotIndex,
      endSlotIndex: endRes.body.slotIndex,
    };
  },

  resolveRef(
    ref: unknown,
    occurrence: unknown,
    ctx: LocatorStrategyContext,
    withinSlotIndices?: ReadonlySet<number>,
  ): LocatorRefResult {
    const pool = contextSafePool(ctx, withinSlotIndices);
    const resolved = resolveEndpointFromPool(ref, occurrence, pool, "ref", "occurrence");
    if (resolved.ok) {
      return {
        ok: true,
        slotIndex: resolved.body.slotIndex,
        alias: resolved.body.alias,
        matchCount: resolved.matchCount,
      };
    }
    if (resolved.code === "ambiguous") {
      const candidates = resolved.matched
        .slice(0, 5)
        .map((body) => snippetForBody(body, resolved.normalizedQuery))
        .filter((snippet) => snippet.trim().length > 0 && !hasForbiddenAnchorMetadata(snippet));
      const detail = candidates.length
        ? "\nCandidates:\n" + candidates.map((snippet) => "- " + JSON.stringify(snippet)).join("\n")
        : "";
      return {
        ok: false,
        code: "ambiguous",
        error: resolved.error + ":" + detail,
        ...(candidates.length ? { candidates } : {}),
      };
    }
    if (resolved.code === "not-found") {
      const anchors = anchorsForResolutionFailure(resolved, pool, false);
      const candidates = anchors.length
        ? anchors
        : safeSampleBodies(pool)
            .map((body) => snippetForBody(body, resolved.normalizedQuery))
            .filter((snippet) => snippet.trim().length > 0 && !hasForbiddenAnchorMetadata(snippet));
      return {
        ok: false,
        code: "not-found",
        error: resolved.error,
        ...(candidates.length ? { candidates } : {}),
      };
    }
    if (resolved.code === "occurrence-out-of-range") {
      const candidates = resolved.matched
        .slice(0, 5)
        .map((body) => snippetForBody(body, resolved.normalizedQuery))
        .filter((snippet) => snippet.trim().length > 0 && !hasForbiddenAnchorMetadata(snippet));
      return {
        ok: false,
        code: "occurrence-out-of-range",
        error: resolved.error,
        ...(candidates.length ? { candidates } : {}),
      };
    }
    return { ok: false, code: resolved.code, error: resolved.error };
  },

  extractExcerpt(spec, selectedSlots, ctx): ExcerptResult {
    return runExcerptExtraction(linePrefixStrategy, spec, selectedSlots, ctx, "excerpt");
  },

  extractExcerptAsync(spec, selectedSlots, ctx, signal): Promise<ExcerptResult> {
    return runExcerptExtractionAsync(
      linePrefixStrategy,
      spec,
      selectedSlots,
      ctx,
      "excerpt",
      signal,
    );
  },

  renderSpaceSnapshot(view, bodies, opts = {}) {
    const limit = Math.max(0, view.limit);
    const safeBodies = bodies.filter((body) => body.slotIndex < limit && isEligibleBody(body));
    const bodyBySlot = new Map<number, CleanSlotBody>(
      safeBodies.map((body) => [body.slotIndex, body]),
    );
    const topo = buildSpaceTopology(view, {
      blockMergeDominancePercent: opts.blockMergeDominancePercent,
      safeOnly: true,
    });
    const anchorForSlot = (slotIndex: number): string | undefined => {
      const body = bodyBySlot.get(slotIndex);
      if (!body) return undefined;
      const anchor = snapshotAnchorForBody(body, safeBodies, false);
      return anchor && !hasForbiddenAnchorMetadata(anchor) ? anchor : undefined;
    };
    const spanAnchors = (
      slots: readonly { readonly slotIndex: number }[],
    ): { readonly start: string; readonly end: string } | undefined => {
      let firstAnchor: string | undefined;
      let lastAnchor: string | undefined;
      for (const s of slots) {
        const a = anchorForSlot(s.slotIndex);
        if (!a) continue;
        if (!firstAnchor) firstAnchor = a;
        lastAnchor = a;
      }
      return firstAnchor && lastAnchor ? { start: firstAnchor, end: lastAnchor } : undefined;
    };

    const segments: string[] = [];
    for (const seg of topo.segments) {
      if (seg.kind === "block") {
        const label = anchorForSlot(seg.block.slotIndex);
        if (label) segments.push(`[${label}]`);
      } else {
        const count = seg.slots.length;
        segments.push(`[${count} ${count === 1 ? "msg" : "msgs"}]`);
      }
    }

    const lines = [
      opts.heading ?? "--- Visible Timeline ---",
      `Timeline: ${segments.join(" -> ") || "(empty)"}`,
    ];

    if (topo.blocks.length) {
      const pct = Math.round(topo.blockSharePercent);
      const share = topo.safeTopBlockCount ? `, ${pct}% of compressible` : "";
      const totalBlockChars = topo.blocks.reduce((sum, b) => sum + b.textLength, 0);
      lines.push(
        `Top-level blocks (${topo.blocks.length}, ~${tokCount(totalBlockChars)} tok${share}):`,
      );
      for (const b of topo.blocks) {
        const anchor = anchorForSlot(b.slotIndex);
        if (!anchor) continue;
        const p = opts.includePriority === false ? "" : `, p:${b.priority}`;
        lines.push(
          `- ${anchor} (d:${b.depth}, ${b.coveredMessageCount} msgs, ~${tokCount(b.textLength)} tok${p})`,
        );
      }
      if (topo.mergeCandidate) {
        const pair = spanAnchors(topo.mergeCandidate.slots);
        if (pair) {
          const span = pair.start === pair.end ? pair.start : `${pair.start} -> ${pair.end}`;
          lines.push(`- Block merge candidate: ${span} (${pct}% of compressible)`);
        }
      }
    }

    const runLines: string[] = [];
    for (const run of topo.runs) {
      const pair = spanAnchors(run.slots);
      if (!pair) continue;
      const span = pair.start === pair.end ? pair.start : `${pair.start} -> ${pair.end}`;
      const count = run.slots.length;
      runLines.push(
        `- ${span} (${count} ${count === 1 ? "msg" : "msgs"}, ~${tokCount(run.chars)} tok)`,
      );
    }
    if (runLines.length) {
      const activeChars = topo.activeMessages.reduce((sum, s) => sum + s.textLength, 0);
      lines.push(
        `Active uncompressed ranges (${topo.activeMessages.length} ${topo.activeMessages.length === 1 ? "msg" : "msgs"}, ~${tokCount(activeChars)} tokens):`,
      );
      lines.push(...runLines);
    } else {
      lines.push("Active uncompressed ranges: (none)");
    }

    const userAnchors = topo.userMilestones
      .map((u) => anchorForSlot(u.slotIndex))
      .filter((a): a is string => Boolean(a));
    if (userAnchors.length) {
      lines.push(
        userAnchors.length <= 6
          ? `User messages (${userAnchors.length}):`
          : `User messages (${userAnchors.length}, showing earliest and latest 5):`,
      );
      if (userAnchors.length <= 6) {
        for (const a of userAnchors) lines.push(`- ${a}`);
      } else {
        lines.push(`- ${userAnchors[0]}`);
        lines.push(`- (+${userAnchors.length - 6} earlier user messages)`);
        for (const a of userAnchors.slice(-5)) lines.push(`- ${a}`);
      }
    }

    if (topo.safeTail) {
      const pair = spanAnchors(topo.safeTail.slots);
      if (pair) {
        const span = pair.start === pair.end ? pair.start : `${pair.start} -> ${pair.end}`;
        lines.push(`- Safe tail: ${span} (~${topo.safeTail.tokens} tok)`);
      }
    }
    return lines.join("\n");
  },

  blockPlaceholder(block) {
    return (
      "[DCP Block | depth:" +
      String(block.depth) +
      " | priority:" +
      String(block.priority) +
      " | covers " +
      String(block.coveredMessageCount) +
      " msgs | " +
      block.title +
      "]\n" +
      block.summary
    );
  },

  tagMessage<T extends { content?: unknown }>(message: T, _alias: string): T {
    return message;
  },

  formatRecall() {
    const roleTag = (role: string, tool?: string): string =>
      role === "toolResult" && tool ? "toolResult (" + tool + ")" : role;
    return makeZeroInjectionRecallFormatting(roleTag);
  },

  stripEchoString(text: string): string {
    return stripDcpEchoFromString(text, "line-prefix");
  },

  stripEchoMessage<T>(message: T): T {
    return stripAssistantMessageEcho(message as never, "line-prefix") as never;
  },
};

export const buildLinePrefixStrategy = () => linePrefixStrategy;
export default linePrefixStrategy;
