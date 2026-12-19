import { Worker } from "node:worker_threads";
import { parse, postprocess, preprocess } from "micromark";
import type { Extension, State, Tokenizer } from "micromark-util-types";
import type { LocatorMode } from "./config.ts";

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
export type InlineDiagnosticCode =
  | "unresolved"
  | "ambiguous"
  | "invalid_expression"
  | "invalid_regex"
  | "no_match"
  | "timeout"
  | "output_limit"
  | "evaluation_failed";
export interface InlineDiagnostic {
  code: InlineDiagnosticCode;
  id?: string;
}

type Eval = { text: string } | { code: InlineDiagnosticCode };
const MAX_EXPANDED = 2_000_000;
export const MAX_DIAGNOSTICS = 64;

function regexEnd() {
  let esc = false;
  let cls = false;
  return (c: number) => {
    if (esc) esc = false;
    else if (c === 92) esc = true;
    else if (c === 91) cls = true;
    else if (c === 93) cls = false;
    else return c === 47 && !cls;
    return false;
  };
}

const tokenizeEmbed: Tokenizer = function (effects, ok, nok) {
  let size = 0;
  let brackets = 0;
  let inRe: ReturnType<typeof regexEnd> | undefined;
  const start: State = (c) => {
    if (c !== 33) return nok(c);
    effects.enter("dcpEmbed");
    effects.consume(c);
    return open;
  };
  const open: State = (c) => {
    if (c !== 91) return nok(c);
    effects.consume(c);
    brackets++;
    return brackets === 2 ? body : open;
  };
  const body: State = (c) => {
    if (++size > 16_384 || c === null || (c >= -5 && c <= -3)) return nok(c);
    if (inRe) {
      if (inRe(c)) inRe = undefined;
      effects.consume(c);
      return body;
    }
    if (c === 47) inRe = regexEnd();
    if (c === 33 || c === 91) return nok(c);
    effects.consume(c);
    return c === 93 ? close : body;
  };
  const close: State = (c) => {
    if (c !== 93) return nok(c);
    effects.consume(c);
    effects.exit("dcpEmbed");
    return ok;
  };
  return start;
};

const ext: Extension = {
  text: { 33: { name: "dcpEmbed", tokenize: tokenizeEmbed, add: "before" } },
};

export function parseExpression(
  src: string,
  idMode: LocatorMode = "seq",
  opts: { allowSelf?: boolean } = {},
): InlineExpr | undefined {
  let i = 0;
  const skip = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };
  const eat = (s: string) => {
    skip();
    if (!src.startsWith(s, i)) return false;
    i += s.length;
    return true;
  };
  function expr(depth: number, stopAtRegex = false): InlineExpr | undefined {
    if (depth > 32) return;
    skip();
    const rest = src.slice(i);
    const self = /^self(?![\w$.])/.exec(rest);
    if (self) {
      i += self[0].length;
      if (opts.allowSelf === false) return undefined;
      return { kind: "ref", id: "self" };
    }
    if (rest.startsWith("quote:")) {
      let end = rest.length;
      if (stopAtRegex) {
        const boundary = /,\s*\//.exec(rest);
        if (!boundary) return undefined;
        end = boundary.index;
      }
      const raw = rest.slice(0, end).trimEnd();
      const textMatch = /\.text$/.exec(raw);
      const field: "text" | undefined = textMatch ? "text" : undefined;
      const anchorRaw = textMatch ? raw.slice(0, -textMatch[0].length).trimEnd() : raw;
      const anchor = anchorRaw.replace(/^quote:\s*/, "").trim();
      if (!anchor) return undefined;
      i += raw.length;
      return field
        ? { kind: "ref", id: `quote:${anchor}`, field }
        : { kind: "ref", id: `quote:${anchor}` };
    }
    if (idMode === "seq") {
      const id = /^([mb]\d+)(\.text)?/.exec(rest);
      if (id) {
        i += id[0].length;
        return id[2] ? { kind: "ref", id: id[1], field: "text" } : { kind: "ref", id: id[1] };
      }
    }
    if (!eat("match") || !eat("(")) return;
    const inner = expr(depth + 1, true);
    if (!inner || !eat(",") || !eat("/")) return;
    const start = i;
    const closes = regexEnd();
    while (i < src.length && !closes(src.charCodeAt(i))) i++;
    if (i === src.length) return;
    const pattern = src.slice(start, i++);
    const flags = /^[A-Za-z]*/.exec(src.slice(i))![0];
    i += flags.length;
    return eat(")") ? { kind: "match", source: inner, pattern, flags } : undefined;
  }
  const out = expr(0);
  skip();
  return i === src.length ? out : undefined;
}

export const exprReferencesId = (e: InlineExpr | undefined, id: string): boolean =>
  !!e && (e.kind === "ref" ? e.id === id : exprReferencesId(e.source, id));

export function parseInline(
  md: string,
  idMode: LocatorMode = "seq",
  opts: { allowSelf?: boolean } = {},
): InlineToken[] {
  const bom = md.charCodeAt(0) === 0xfeff ? 1 : 0;
  const chunks = preprocess()(md.slice(bom), undefined, true);
  const events = postprocess(
    parse({ extensions: [ext] })
      .document()
      .write(chunks),
  );
  const tokens: InlineToken[] = [];
  for (const [ev, tok] of events) {
    if (ev !== "enter" || tok.type !== "dcpEmbed") continue;
    const [start, end] = [tok.start.offset + bom, tok.end.offset + bom];
    tokens.push({ start, end, expr: parseExpression(md.slice(start + 3, end - 2), idMode, opts) });
  }
  return tokens.sort((a, b) => a.start - b.start);
}

export async function runScopedRegex(
  source: string,
  pattern: string,
  flags = "gm",
  signal?: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; code: InlineDiagnosticCode }> {
  const runner = new RegexRunner(signal);
  try {
    const res = await runner.match(source, pattern, flags, MAX_EXPANDED);
    return "text" in res ? { ok: true, text: res.text } : { ok: false, code: res.code };
  } finally {
    runner.close();
  }
}

class RegexRunner {
  private worker?: Worker;
  private readonly deadline = Date.now() + 2_000;
  private readonly signal?: AbortSignal;
  constructor(signal?: AbortSignal) {
    this.signal = signal;
  }

  close() {
    void this.worker?.terminate().catch(() => {});
    this.worker = undefined;
  }

  async match(source: string, pattern: string, flags: string, maxChars: number): Promise<Eval> {
    const ms = Math.min(500, this.deadline - Date.now());
    if (ms <= 0 || this.signal?.aborted) return { code: "timeout" };
    try {
      if (!this.worker) {
        this.worker = new Worker(new URL("./regex-worker.mjs", import.meta.url), {
          resourceLimits: { maxOldGenerationSizeMb: 64 },
        });
        this.worker.on("error", () => {});
      }
      const w = this.worker;
      return await new Promise<Eval>((resolve) => {
        let done = false;
        const finish = (res: Eval, kill = false) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          w.off("message", onMsg).off("error", onErr).off("exit", onErr);
          this.signal?.removeEventListener("abort", onAbort);
          if (kill) this.close();
          resolve(res);
        };
        const onMsg = (r: Eval) => finish(r);
        const onErr = () => finish({ code: "evaluation_failed" }, true);
        const onAbort = () => finish({ code: "timeout" }, true);
        const timer = setTimeout(onAbort, ms);
        w.once("message", onMsg).once("error", onErr).once("exit", onErr);
        this.signal?.addEventListener("abort", onAbort, { once: true });
        if (this.signal?.aborted) return onAbort();
        try {
          w.postMessage({ source, pattern, flags, maxChars });
        } catch {
          onErr();
        }
      });
    } catch {
      this.close();
      return { code: "evaluation_failed" };
    }
  }
}

const sourceId = (e: InlineExpr): string => {
  if (e.kind !== "ref") return sourceId(e.source);
  return e.field ? `${e.id}.${e.field}` : e.id;
};

async function evaluate(
  e: InlineExpr,
  scope: ReadonlyMap<string, string>,
  runner: RegexRunner,
  maxChars: number,
): Promise<Eval> {
  if (e.kind === "ref") {
    const text = scope.get(sourceId(e));
    return text === undefined ? { code: "unresolved" } : { text };
  }
  const input = await evaluate(e.source, scope, runner, maxChars);
  return "text" in input ? runner.match(input.text, e.pattern, e.flags, maxChars) : input;
}

export async function materializeSummary(
  md: string,
  scope: ReadonlyMap<string, string>,
  signal?: AbortSignal,
  parsed?: readonly InlineToken[],
  idMode: LocatorMode = "seq",
): Promise<{ text: string; diagnostics: InlineDiagnostic[] }> {
  const diagnostics: InlineDiagnostic[] = [];
  const note = (code: InlineDiagnosticCode, id?: string) => {
    if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push(id ? { code, id } : { code });
  };
  const runner = new RegexRunner(signal);
  try {
    const parts: string[] = [];
    let [cursor, expanded] = [0, 0];
    for (const tok of parsed ?? parseInline(md, idMode)) {
      if (tok.start < cursor) continue;
      const orig = md.slice(tok.start, tok.end);
      parts.push(md.slice(cursor, tok.start));
      cursor = tok.end;
      if (!tok.expr) {
        parts.push(orig);
        note("invalid_expression");
        continue;
      }
      const id = sourceId(tok.expr);
      const res = await evaluate(tok.expr, scope, runner, MAX_EXPANDED - expanded);
      if ("text" in res && res.text.length <= MAX_EXPANDED - expanded) {
        parts.push(res.text);
        expanded += res.text.length;
      } else if ("code" in res && res.code === "no_match") {
        note(res.code, id);
      } else {
        parts.push(orig);
        note("code" in res ? res.code : "output_limit", id);
      }
    }
    parts.push(md.slice(cursor));
    return { text: parts.join(""), diagnostics };
  } catch {
    return { text: md, diagnostics: [{ code: "evaluation_failed" }] };
  } finally {
    runner.close();
  }
}
