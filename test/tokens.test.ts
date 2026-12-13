import { describe, expect, it } from "vitest";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateTokensFromChars,
  formatTokenCount,
} from "../src/messages.ts";

describe("tokens", () => {
  it("estimates tokens from characters with a single ceil", () => {
    expect(CHARS_PER_TOKEN_ESTIMATE).toBe(4);
    expect(estimateTokensFromChars(4_000)).toBe(1_000);
    expect(estimateTokensFromChars(4_001)).toBe(1_001);
    expect(estimateTokensFromChars(1)).toBe(1);
    expect(estimateTokensFromChars(0)).toBe(0);
    // Defensive: non-positive and non-finite inputs never produce a bogus gate value
    expect(estimateTokensFromChars(-10)).toBe(0);
    expect(estimateTokensFromChars(Number.NaN)).toBe(0);
    expect(estimateTokensFromChars(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("formats token counts compactly", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(640)).toBe("640");
    expect(formatTokenCount(1_000)).toBe("1.0k");
    expect(formatTokenCount(79_400)).toBe("79.4k");
    expect(formatTokenCount(128_000)).toBe("128.0k");
    // Rounded and clamped so a negative estimate never renders as "-1.0k"
    expect(formatTokenCount(-5)).toBe("0");
    expect(formatTokenCount(1_234.6)).toBe("1.2k");
  });
});
