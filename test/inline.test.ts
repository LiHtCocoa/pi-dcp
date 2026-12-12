import { describe, expect, it } from "vitest";
import { parseInline, parseExpression } from "../src/inline-parser.ts";
import { materializeSummary } from "../src/inline.ts";
import { buildInlineScope } from "../src/index.ts";

const scope = new Map([
  ["m1", "source ![[m2]]"],
  ["m2", "line one\nFAIL x\nFAIL y\nliteral ]] /"],
  ["b1", "block note"],
]);

describe("CommonMark inline embeds", () => {
  it("honors code spans, fences, indentation, escapes, nesting and CRLF offsets", async () => {
    const source = [
      "😀 ![[m1]]",
      "",
      "\\![[m2]] and " + "\x60![[m2]]\x60",
      "",
      "    ![[m2]]",
      "",
      "\x60\x60\x60md",
      "![[m2]]",
      "\x60\x60\x60",
      "",
      "> **![[b1]]**",
      "",
      "- ![[m1]]",
      "",
      "[[m2]]",
    ].join("\r\n");
    expect(parseInline(source).map((t) => source.slice(t.start, t.end))).toEqual([
      "![[m1]]",
      "![[b1]]",
      "![[m1]]",
    ]);
    const result = await materializeSummary(source, scope);
    expect(result.text).toBe(
      source
        .replace("😀 ![[m1]]", "😀 source ![[m2]]")
        .replace("> **![[b1]]**", "> **block note**")
        .replace("- ![[m1]]", "- source ![[m2]]"),
    );
    expect(result.diagnostics).toEqual([]);
  });

  it("does not parse inserted text or mutate unresolved and malformed references", async () => {
    const input = "![[m1]] | ![[b1]] | ![[m1]] | ![[m999]] | ![[unknown(m1)]] | ![[m2";
    const result = await materializeSummary(input, scope);
    expect(result.text).toBe(
      "source ![[m2]] | block note | source ![[m2]] | ![[m999]] | ![[unknown(m1)]] | ![[m2",
    );
    expect(result.diagnostics).toEqual([
      { code: "unresolved", id: "m999" },
      { code: "invalid_expression" },
    ]);
  });

  it("keeps regex punctuation opaque to Markdown and supports nested matching", async () => {
    const source = String.raw`![[match(m2, /\]\] \//)]] | ![[match(match(m2, /^FAIL.*$/gm), /x|y/g)]]`;
    expect((await materializeSummary(source, scope)).text).toBe("]] / | x\ny");
    expect(parseExpression("match(m1, /[a/b]+/gi)")).toMatchObject({
      pattern: "[a/b]+",
      flags: "gi",
    });
  });

  it("uses first/full/global matches, and distinguishes no-match from errors", async () => {
    const source =
      "![[match(m2, /^FAIL.*$/m)]] | ![[match(m2, /^FAIL.*$/gm)]] | ![[match(m2, /missing/)]] | ![[match(m2, /(/)]] | ![[m1]]";
    const result = await materializeSummary(source, scope);
    expect(result.text).toBe("FAIL x | FAIL x\nFAIL y |  | ![[match(m2, /(/)]] | source ![[m2]]");
    expect(result.diagnostics).toEqual([
      { code: "no_match", id: "m2" },
      { code: "invalid_regex", id: "m2" },
    ]);
  });

  it("bounds pathological regex execution and continues materializing other embeds", async () => {
    const source = "![[match(m1, /(a+)+$/)]] ![[b1]]";
    const result = await materializeSummary(
      source,
      new Map([
        ["m1", "a".repeat(80_000) + "!"],
        ["b1", "still works"],
      ]),
    );
    expect(result.text).toBe("![[match(m1, /(a+)+$/)]] still works");
    expect(result.diagnostics).toContainEqual({ code: "timeout", id: "m1" });
  }, 5_000);

  it("retains an oversized embed rather than failing or truncating the summary", async () => {
    const result = await materializeSummary(
      "![[m1]] tail",
      new Map([["m1", "x".repeat(2_000_001)]]),
    );
    expect(result.text).toBe("![[m1]] tail");
    expect(result.diagnostics).toEqual([{ code: "output_limit", id: "m1" }]);
  });

  it("checks immutable identities as well as aliases when intersecting scope", () => {
    const visible = new Map([
      ["m1", { kind: "message" as const, id: "entry-one", text: "visible" }],
      ["m2", { kind: "message" as const, id: "old-branch", text: "stale" }],
      ["b1", { kind: "block" as const, id: "block-one", text: "outside" }],
    ]);
    const scope = buildInlineScope(visible, [
      { kind: "message", alias: "m1", entryId: "entry-one", msgIdx: 0 },
      { kind: "message", alias: "m2", entryId: "new-branch", msgIdx: 1 },
    ]);
    expect([...scope]).toEqual([["m1", "visible"]]);

    // When proseText is present, buildInlineScope exposes `${alias}.text` alongside `${alias}`
    const withProse = new Map([
      [
        "m1",
        {
          kind: "message" as const,
          id: "entry-one",
          text: 'note\n[toolCall:bash] {"cmd":"ls"}',
          proseText: "note",
        },
      ],
      ["m2", { kind: "message" as const, id: "entry-two", text: '[toolCall:bash] {"cmd":"pwd"}' }],
    ]);
    const proseScope = buildInlineScope(withProse, [
      { kind: "message", alias: "m1", entryId: "entry-one", msgIdx: 0 },
      { kind: "message", alias: "m2", entryId: "entry-two", msgIdx: 1 },
    ]);
    expect([...proseScope]).toEqual([
      ["m1", 'note\n[toolCall:bash] {"cmd":"ls"}'],
      ["m1.text", "note"],
      ["m2", '[toolCall:bash] {"cmd":"pwd"}'],
    ]);
  });

  it("supports .text prose projection and self expressions while rejecting unknown suffixes", async () => {
    expect(parseExpression("m12.text")).toEqual({ kind: "ref", id: "m12", field: "text" });
    expect(parseExpression("b3.text")).toEqual({ kind: "ref", id: "b3", field: "text" });
    expect(parseExpression("self")).toEqual({ kind: "ref", id: "self" });
    expect(parseExpression("match(self, /^Keep.*$/gm)")).toEqual({
      kind: "match",
      source: { kind: "ref", id: "self" },
      pattern: "^Keep.*$",
      flags: "gm",
    });
    expect(parseExpression("m12.unknown")).toBeUndefined();
    expect(parseExpression("self.text")).toBeUndefined();
    expect(parseExpression("self2")).toBeUndefined();

    const proseScope = new Map([
      ["m1", 'FAIL alpha\n[toolCall:bash] {"cmd":"FAIL beta"}'],
      ["m1.text", "FAIL alpha"],
      ["m2", '[toolCall:bash] {"cmd":"pwd"}'],
      ["self", "Drop preamble\nKeep line"],
    ]);
    const res = await materializeSummary(
      "![[m1.text]] | ![[match(m1.text, /^FAIL.*$/gm)]] | ![[match(self, /^Keep.*$/m)]] | ![[m2.text]] | ![[m1.other]]",
      proseScope,
    );
    expect(res.text).toBe("FAIL alpha | FAIL alpha | Keep line | ![[m2.text]] | ![[m1.other]]");
    expect(res.diagnostics).toEqual([
      { code: "unresolved", id: "m2.text" },
      { code: "invalid_expression" },
    ]);
  });
});
