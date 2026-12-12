import { Worker } from "node:worker_threads";
import { parseInline, type InlineExpr } from "./inline-parser.ts";

export type InlineDiagnosticCode =
  | "unresolved"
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
export interface InlineResult {
  text: string;
  diagnostics: InlineDiagnostic[];
}

type Evaluation = { text: string } | { code: InlineDiagnosticCode };
const REGEX_TIMEOUT_MS = 500;
const EVALUATION_TIMEOUT_MS = 2_000;
// Bound enhancement allocation, never reject or truncate the authored summary.
const MAX_EXPANDED_CHARS = 2_000_000;
const MAX_DIAGNOSTICS = 64;

/** One isolated worker per regex-bearing compress; each request has a hard deadline. */
class RegexRunner {
  private worker?: Worker;
  private readonly deadline = Date.now() + EVALUATION_TIMEOUT_MS;

  constructor(private readonly signal?: AbortSignal) {}

  close(): void {
    const worker = this.worker;
    this.worker = undefined;
    if (worker) void worker.terminate().catch(() => {});
  }

  async match(
    source: string,
    pattern: string,
    flags: string,
    maxChars: number,
  ): Promise<Evaluation> {
    const timeout = Math.min(REGEX_TIMEOUT_MS, this.deadline - Date.now());
    if (timeout <= 0 || this.signal?.aborted) return { code: "timeout" };
    try {
      if (!this.worker) {
        const worker = new Worker(new URL("./regex-worker.mjs", import.meta.url), {
          resourceLimits: { maxOldGenerationSizeMb: 64 },
        });
        // Also cover an error emitted while idle or after timeout cleanup.
        worker.on("error", () => {});
        this.worker = worker;
      }
      const worker = this.worker;
      return await new Promise<Evaluation>((resolve) => {
        let settled = false;
        const finish = (result: Evaluation, terminate = false) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.off("message", onMessage);
          worker.off("error", onError);
          worker.off("exit", onExit);
          this.signal?.removeEventListener("abort", onAbort);
          if (terminate) this.close();
          resolve(result);
        };
        const onMessage = (result: Evaluation) => finish(result);
        const onError = () => finish({ code: "evaluation_failed" }, true);
        const onExit = () => finish({ code: "evaluation_failed" }, true);
        const onAbort = () => finish({ code: "timeout" }, true);
        const timer = setTimeout(onAbort, timeout);
        worker.once("message", onMessage);
        worker.once("error", onError);
        worker.once("exit", onExit);
        this.signal?.addEventListener("abort", onAbort, { once: true });
        if (this.signal?.aborted) {
          onAbort();
          return;
        }
        try {
          worker.postMessage({ source, pattern, flags, maxChars });
        } catch {
          onError();
        }
      });
    } catch {
      this.close();
      return { code: "evaluation_failed" };
    }
  }
}

function sourceId(expr: InlineExpr): string {
  if (expr.kind === "ref") return expr.field ? `${expr.id}.${expr.field}` : expr.id;
  return sourceId(expr.source);
}

async function evaluate(
  expr: InlineExpr,
  scope: ReadonlyMap<string, string>,
  runner: RegexRunner,
  maxChars: number,
): Promise<Evaluation> {
  if (expr.kind === "ref") {
    const key = expr.field ? `${expr.id}.${expr.field}` : expr.id;
    const text = scope.get(key);
    return text === undefined ? { code: "unresolved" } : { text };
  }
  const input = await evaluate(expr.source, scope, runner, maxChars);
  return "text" in input ? runner.match(input.text, expr.pattern, expr.flags, maxChars) : input;
}

/** Evaluate only the original Markdown's embeds. Inserted text is never re-parsed. */
export async function materializeSummary(
  markdown: string,
  scope: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<InlineResult> {
  const diagnostics: InlineDiagnostic[] = [];
  const note = (code: InlineDiagnosticCode, id?: string) => {
    if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push({ code, ...(id ? { id } : {}) });
  };
  const runner = new RegexRunner(signal);
  try {
    const tokens = parseInline(markdown);
    const parts: string[] = [];
    let cursor = 0;
    let expanded = 0;
    for (const token of tokens) {
      if (token.start < cursor) continue;
      const original = markdown.slice(token.start, token.end);
      parts.push(markdown.slice(cursor, token.start));
      cursor = token.end;
      if (!token.expr) {
        parts.push(original);
        note("invalid_expression");
        continue;
      }
      const id = sourceId(token.expr);
      const result = await evaluate(token.expr, scope, runner, MAX_EXPANDED_CHARS - expanded);
      if ("text" in result && result.text.length <= MAX_EXPANDED_CHARS - expanded) {
        parts.push(result.text);
        expanded += result.text.length;
      } else if ("code" in result && result.code === "no_match") {
        note(result.code, id);
      } else {
        parts.push(original);
        note("code" in result ? result.code : "output_limit", id);
      }
    }
    parts.push(markdown.slice(cursor));
    return { text: parts.join(""), diagnostics };
  } catch {
    return { text: markdown, diagnostics: [{ code: "evaluation_failed" }] };
  } finally {
    runner.close();
  }
}
