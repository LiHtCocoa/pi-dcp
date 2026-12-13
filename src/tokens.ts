/**
 * Token estimation and display helpers.
 *
 * Zero-dependency leaf module: safe to import from `config.ts`, `display.ts`, `pressure.ts`,
 * `prompts.ts` and `index.ts` without introducing a cycle.
 *
 * Nothing here is persisted. `DcpBlockRecord.estimatedSavedChars` and
 * `BranchMessageNode.textLength` keep storing characters so existing session JSONL stays
 * byte-compatible; the conversion happens only at display and gating time.
 */

/** Rough characters-per-token ratio used for every estimate in this package. */
export const CHARS_PER_TOKEN_ESTIMATE = 4;

/** `4000` -> `1000`. Non-finite or non-positive input yields `0`. */
export function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE);
}

/** `79_400` -> `"79.4k"`, `128_000` -> `"128.0k"`, `640` -> `"640"`. */
export function formatTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  return safe >= 1000 ? `${(safe / 1000).toFixed(1)}k` : `${safe}`;
}
