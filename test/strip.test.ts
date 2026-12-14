import { describe, expect, it } from "vitest";
import { assistantMsg, blocksOf, msg, textOf, toolResultMsg, userMsg } from "./helpers.ts";
import { stripAssistantMessageEcho, stripDcpEchoFromString } from "../src/messages.ts";

describe("strip: closed-loop assistant echo ID & reminder filtering", () => {
  it("strips standalone compact marker lines while preserving line boundaries", () => {
    expect(stripDcpEchoFromString("Done.\n@m12@")).toBe("Done.\n");
    expect(stripDcpEchoFromString("Done.\n@m12:3@")).toBe("Done.\n");
    expect(stripDcpEchoFromString("First\n  @m7@  \nLast")).toBe("First\n\nLast");
    expect(stripDcpEchoFromString("First\r\n@m7@\r\nLast")).toBe("First\r\n\r\nLast");
  });

  it("strips truncated compact marker lines (streaming cutoff / malformed echo)", () => {
    expect(stripDcpEchoFromString("Line 1\n@m9\nLine 2")).toBe("Line 1\n\nLine 2");
    expect(stripDcpEchoFromString("Line 1\n@m9:\nLine 2")).toBe("Line 1\n\nLine 2");
    expect(stripDcpEchoFromString("Line 1\n@m9:2\nLine 2")).toBe("Line 1\n\nLine 2");
  });

  it("preserves inline markers, emails, @mentions, and non-standalone lines", () => {
    expect(stripDcpEchoFromString("Use @m1@ as startId")).toBe("Use @m1@ as startId");
    expect(stripDcpEchoFromString("Contact person@m1@example.com")).toBe(
      "Contact person@m1@example.com",
    );
    expect(stripDcpEchoFromString("person@m1@example.com")).toBe("person@m1@example.com");
    expect(stripDcpEchoFromString("@mention")).toBe("@mention");
    expect(stripDcpEchoFromString("@m1@ trailing text")).toBe("@m1@ trailing text");
  });

  it("strips complete, truncated, unpaired, and partial <dcp-system-reminder> tags", () => {
    expect(
      stripDcpEchoFromString("Answer\n<dcp-system-reminder>compress now</dcp-system-reminder>"),
    ).toBe("Answer\n");
    expect(
      stripDcpEchoFromString("Answer <dcp-system-reminder>compress</dcp-system-reminder"),
    ).toBe("Answer ");
    expect(stripDcpEchoFromString("Answer </dcp-system-reminder> more")).toBe("Answer  more");
    expect(stripDcpEchoFromString("Answer <dcp-system-reminder")).toBe("Answer ");
  });

  it("only transforms assistant text blocks, preserves toolCalls, and keeps reference when unchanged", () => {
    const clean = assistantMsg("Clean reply");
    expect(stripAssistantMessageEcho(clean)).toBe(clean);

    const userWithMarker = userMsg("Hello\n@m1@");
    expect(stripAssistantMessageEcho(userWithMarker)).toBe(userWithMarker);

    const toolRes = toolResultMsg({ toolCallId: "tc1", toolName: "read", text: "code\n@m1@" });
    expect(stripAssistantMessageEcho(toolRes)).toBe(toolRes);

    const mixed = msg({
      role: "assistant",
      content: [
        { type: "text", text: "Checking file\n@m42@" },
        { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.ts" } },
        { type: "text", text: "Done <dcp-system-reminder>echo</dcp-system-reminder>" },
      ],
    });

    const stripped = stripAssistantMessageEcho(mixed);
    expect(stripped).not.toBe(mixed);
    const blocks = blocksOf(stripped);
    expect(blocks[0].text).toBe("Checking file\n");
    expect(blocks[1].type).toBe("toolCall");
    expect(blocks[2].text).toBe("Done ");
    expect(textOf(mixed)).toContain("@m42@"); // input not mutated
  });
});
