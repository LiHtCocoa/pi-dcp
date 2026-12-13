import { parse, postprocess, preprocess } from "micromark";
import type { Extension, State, Tokenizer } from "micromark-util-types";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    dcpEmbed: "dcpEmbed";
  }
}

export type InlineExpr =
  | { kind: "ref"; id: string; field?: "text" }
  | { kind: "match"; source: InlineExpr; pattern: string; flags: string };

export interface InlineToken {
  start: number;
  end: number;
  expr?: InlineExpr;
}

const MAX_EXPR_CHARS = 16_384;
const MAX_DEPTH = 32;

// Both the Markdown tokenizer and expression parser must agree on which slash
// closes a literal. Slashes inside character classes and escapes are opaque.
function regexDelimiter() {
  let escaped = false;
  let inClass = false;
  return (code: number) => {
    if (escaped) escaped = false;
    else if (code === 92) escaped = true;
    else if (code === 91) inClass = true;
    else if (code === 93) inClass = false;
    else return code === 47 && !inClass;
    return false;
  };
}

/**
 * Claim the complete embed as one CommonMark inline construct. Code spans,
 * code blocks, escapes and HTML are handled by micromark's own tokenizers.
 * Brackets and Markdown punctuation within a regex literal are opaque.
 */
const tokenizeEmbed: Tokenizer = function (effects, ok, nok) {
  let size = 0;
  let closesRegex: ReturnType<typeof regexDelimiter> | undefined;
  let brackets = 0;
  const start: State = (code) => {
    if (code !== 33) return nok(code);
    effects.enter("dcpEmbed");
    effects.consume(code);
    return open;
  };
  const open: State = (code) => {
    if (code !== 91) return nok(code);
    effects.consume(code);
    brackets++;
    return brackets === 2 ? body : open;
  };
  const body: State = (code) => {
    // micromark encodes CR, LF and CRLF as -5 through -3.
    size++;
    if (code === null || (code >= -5 && code <= -3) || size > MAX_EXPR_CHARS) return nok(code);
    if (closesRegex) {
      if (closesRegex(code)) closesRegex = undefined;
      effects.consume(code);
      return body;
    }
    if (code === 47) closesRegex = regexDelimiter();
    // No nested embed opener outside regex syntax; let markdown retry at it.
    if (code === 33 || code === 91) return nok(code);
    effects.consume(code);
    return code === 93 ? close : body;
  };
  const close: State = (code) => {
    if (code !== 93) return nok(code);
    effects.consume(code);
    effects.exit("dcpEmbed");
    return ok;
  };
  return start;
};

const extension: Extension = {
  text: { 33: { name: "dcpEmbed", tokenize: tokenizeEmbed, add: "before" } },
};

/** Parse a closed, bounded expression. Never evaluate JavaScript source. */
export function parseExpression(source: string): InlineExpr | undefined {
  let i = 0;
  const skip = () => {
    while (i < source.length && /\s/.test(source[i])) i++;
  };
  const eat = (value: string): boolean => {
    skip();
    if (!source.startsWith(value, i)) return false;
    i += value.length;
    return true;
  };
  function expression(depth: number): InlineExpr | undefined {
    if (depth > MAX_DEPTH) return undefined;
    skip();
    const selfMatch = /^self(?![\w$.])/.exec(source.slice(i));
    if (selfMatch) {
      i += selfMatch[0].length;
      return { kind: "ref", id: "self" };
    }
    const id = /^([mb]\d+)(\.text)?/.exec(source.slice(i));
    if (id) {
      i += id[0].length;
      return id[2] ? { kind: "ref", id: id[1], field: "text" } : { kind: "ref", id: id[1] };
    }
    if (!eat("match") || !eat("(")) return undefined;
    const inner = expression(depth + 1);
    if (!inner || !eat(",") || !eat("/")) return undefined;
    const start = i;
    const closesRegex = regexDelimiter();
    while (i < source.length && !closesRegex(source.charCodeAt(i))) i++;
    if (i === source.length) return undefined;
    const pattern = source.slice(start, i);
    i++;
    const flags = /^[A-Za-z]*/.exec(source.slice(i))![0];
    i += flags.length;
    if (!eat(")")) return undefined;
    return { kind: "match", source: inner, pattern, flags };
  }
  const result = expression(0);
  skip();
  return i === source.length ? result : undefined;
}

/** Returns true when a parsed inline expression references the given target ID. */
export function exprReferencesId(expr: InlineExpr | undefined, targetId: string): boolean {
  if (!expr) return false;
  return expr.kind === "ref" ? expr.id === targetId : exprReferencesId(expr.source, targetId);
}

/** Return source offsets only; never serialize a Markdown AST or change unrelated bytes. */
export function parseInline(markdown: string): InlineToken[] {
  // micromark strips a leading BOM; keep source offsets in the original string.
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0;
  const input = markdown.slice(bom);
  const chunks = preprocess()(input, undefined, true);
  const events = postprocess(
    parse({ extensions: [extension] })
      .document()
      .write(chunks),
  );
  const tokens: InlineToken[] = [];
  for (const [event, token] of events) {
    if (event !== "enter" || token.type !== "dcpEmbed") continue;
    const start = token.start.offset + bom;
    const end = token.end.offset + bom;
    tokens.push({ start, end, expr: parseExpression(markdown.slice(start + 3, end - 2)) });
  }
  return tokens.sort((a, b) => a.start - b.start);
}
