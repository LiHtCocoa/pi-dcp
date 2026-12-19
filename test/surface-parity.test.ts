import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import piDcpExtension from "../src/index.ts";
import { DEFAULT_PI_DCP_CONFIG, formatPressureNudge, type PiDcpConfig } from "../src/config.ts";
import { hasZeroInjectionLeak, LOCATOR_MODES, type LocatorMode } from "../src/locators/types.ts";
import {
  ADDRESSING_SPECS,
  resolveCompressBehavior,
  resolveCompressSurface,
  resolveSurfaceFromConfig,
  type CompressBehaviorConfigInput,
  type ReferenceBehavior,
} from "../src/surface.ts";
import { assistantMsg, msg, userMsg } from "./helpers.ts";

const REFERENCE_VARIANTS: readonly {
  readonly label: string;
  readonly config: PiDcpConfig["inlineReferences"];
  readonly expected: ReferenceBehavior;
}[] = [
  { label: "off", config: { enabled: false }, expected: { kind: "off" } },
  {
    label: "structured",
    config: { enabled: true, mode: "structured" },
    expected: { kind: "structured" },
  },
  {
    label: "inline(allowSelf=false)",
    config: { enabled: true, mode: "inline", allowSelf: false },
    expected: { kind: "inline", allowSelf: false },
  },
  {
    label: "inline(allowSelf=true)",
    config: { enabled: true, mode: "inline", allowSelf: true },
    expected: { kind: "inline", allowSelf: true },
  },
  {
    label: "inline(omitted allowSelf -> true)",
    config: { enabled: true, mode: "inline" },
    expected: { kind: "inline", allowSelf: true },
  },
];

describe("exhaustive compress behavior -> surface parity", () => {
  it("keeps tool schema, prompt, nudge, browser header, and zero-injection invariants in sync across all modes x reference variants", () => {
    const seqOffPrompt = resolveSurfaceFromConfig({
      locator: { mode: "seq" },
      inlineReferences: { enabled: false },
    }).systemPrompt;

    for (const mode of LOCATOR_MODES) {
      const spec = ADDRESSING_SPECS[mode];
      expect(spec).toBeDefined();

      for (const variant of REFERENCE_VARIANTS) {
        const config: CompressBehaviorConfigInput = {
          locator: { mode },
          inlineReferences: variant.config,
        };
        const behavior = resolveCompressBehavior(config);
        expect(behavior.addressing.mode).toBe(mode);
        expect(behavior.addressing.family).toBe(spec.family);
        expect(behavior.reference).toEqual(variant.expected);

        const surface = resolveCompressSurface(behavior);
        const props =
          (surface.tool.parameters as { properties?: Record<string, unknown> }).properties ?? {};
        const isInjected = spec.family === "injected-id";
        const isStructured = variant.expected.kind === "structured";
        const allowsSelf = variant.expected.kind === "inline" && variant.expected.allowSelf;

        // 1. Parameter schema matches addressing family + reference mode
        if (isInjected) {
          expect(props.startId, `${mode}/${variant.label}`).toBeDefined();
          expect(props.endId, `${mode}/${variant.label}`).toBeDefined();
          expect(props.start, `${mode}/${variant.label}`).toBeUndefined();
          expect(props.end, `${mode}/${variant.label}`).toBeUndefined();
        } else {
          expect(props.start, `${mode}/${variant.label}`).toBeDefined();
          expect(props.end, `${mode}/${variant.label}`).toBeDefined();
          expect(props.startId, `${mode}/${variant.label}`).toBeUndefined();
          expect(props.endId, `${mode}/${variant.label}`).toBeUndefined();
        }
        if (isStructured) {
          expect(props.excerpts, `${mode}/${variant.label}`).toBeDefined();
        } else {
          expect(props.excerpts, `${mode}/${variant.label}`).toBeUndefined();
        }

        // 2. ![[self]] appears in systemPrompt / description / nudge IFF inline && allowSelf
        const renderedNudge = formatPressureNudge({
          triggerKind: "soft",
          rawTokens: 100_000,
          softTarget: 100_000,
          ceiling: 200_000,
          idSpaceSnapshot: "",
          codemodeActive: true,
          behavior,
        });
        const surfaceTexts = [
          surface.systemPrompt,
          surface.tool.description,
          surface.tool.promptSnippet,
          surface.nudge.defaultAction,
          surface.nudge.codemodeTip(true),
          renderedNudge,
        ].join("\n");
        if (allowsSelf) {
          expect(surface.systemPrompt, `${mode}/${variant.label}`).toContain("![[self]]");
          expect(renderedNudge, `${mode}/${variant.label}`).toContain("![[self]]");
        } else {
          expect(surfaceTexts, `${mode}/${variant.label}`).not.toContain("![[self]]");
        }

        // 3. Zero-injection modes never leak @mN@ / #bK / startId / endId in any knowledge surface
        if (!isInjected) {
          expect(hasZeroInjectionLeak(surface.systemPrompt), `${mode}/${variant.label}`).toBe(
            false,
          );
          expect(hasZeroInjectionLeak(surface.tool.description), `${mode}/${variant.label}`).toBe(
            false,
          );
          expect(hasZeroInjectionLeak(renderedNudge), `${mode}/${variant.label}`).toBe(false);
          expect(surface.systemPrompt, `${mode}/${variant.label}`).not.toMatch(
            /\b(startId|endId)\b/,
          );
          expect(surface.browserHeaderLabel).toBe("Visible Timeline");
          expect(surface.snapshotHeading).toBe("--- Current Timeline ---");
        } else {
          expect(surface.browserHeaderLabel).toBe("ID Space");
        }

        // 4. Default mode prompt parity budget: line-prefix stays within +-15% of seq
        if (mode === "line-prefix" && variant.expected.kind === "off") {
          const delta =
            Math.abs(surface.systemPrompt.length - seqOffPrompt.length) / seqOffPrompt.length;
          expect(delta, `${mode} prompt budget delta ${delta.toFixed(3)}`).toBeLessThanOrEqual(
            0.15,
          );
        }
      }
    }
  });

  it("dynamically re-registers the compress tool on session_start and keeps schema, prompt, and runtime aligned", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-surface-sync-"));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = tmp;
      process.env.USERPROFILE = tmp;

      const projectDir = path.join(tmp, "proj");
      fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });

      const tools = new Map<string, any>();
      const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
      const sm = SessionManager.inMemory(projectDir);
      const api = {
        registerTool: (def: any) => {
          tools.set(def.name, def);
        },
        registerCommand: () => {},
        on: (event: string, fn: any) => {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        appendEntry: (type: string, data: unknown) => sm.appendCustomEntry(type, data),
        getActiveTools: () => ["compress"],
      } as unknown as ExtensionAPI;

      piDcpExtension(api);

      // Before session_start: defaults to line-prefix + off (start/end, no excerpts)
      expect(DEFAULT_PI_DCP_CONFIG.locator.mode).toBe("line-prefix");
      const initialProps = (tools.get("compress").parameters as any).properties;
      expect(initialProps.start).toBeDefined();
      expect(initialProps.startId).toBeUndefined();
      expect(initialProps.excerpts).toBeUndefined();

      const ctx = {
        cwd: projectDir,
        sessionManager: sm,
        hasUI: false,
      } as unknown as ExtensionContext;
      const runHook = async (name: string, ev: Record<string, unknown> = {}) => {
        const list = handlers.get(name) ?? [];
        let last: any;
        for (const fn of list) last = await fn({ type: name, ...ev }, ctx);
        return last;
      };

      const writeProjectConfig = (cfg: Record<string, unknown>) => {
        fs.writeFileSync(path.join(projectDir, ".pi", "pi-dcp.json"), JSON.stringify(cfg));
      };

      const getDcpPrompt = async () => {
        const sections: Record<string, string> = {};
        await runHook("before_agent_start", { systemPromptOptions: { sections } });
        return sections.dcp ?? "";
      };

      // Switch 1: project configures structured excerpts in default line-prefix
      writeProjectConfig({
        locator: { mode: "line-prefix" },
        inlineReferences: { enabled: true, mode: "structured" },
      });
      await runHook("session_start");
      const structuredProps = (tools.get("compress").parameters as any).properties;
      expect(structuredProps.start).toBeDefined();
      expect(structuredProps.startId).toBeUndefined();
      expect(structuredProps.excerpts).toBeDefined();
      const structuredPrompt = await getDcpPrompt();
      expect(structuredPrompt).toContain("excerpts");
      expect(structuredPrompt).not.toContain("![[self]]");

      // Switch 2: project switches to legacy seq + inlineReferences(allowSelf: false)
      writeProjectConfig({
        locator: { mode: "seq" },
        inlineReferences: { enabled: true, mode: "inline", allowSelf: false },
      });
      await runHook("session_start");
      const seqNoSelfProps = (tools.get("compress").parameters as any).properties;
      expect(seqNoSelfProps.startId).toBeDefined();
      expect(seqNoSelfProps.start).toBeUndefined();
      expect(seqNoSelfProps.excerpts).toBeUndefined();
      const seqNoSelfPrompt = await getDcpPrompt();
      expect(seqNoSelfPrompt).toContain("@mN@");
      expect(seqNoSelfPrompt).toContain("![[m12]]");
      expect(seqNoSelfPrompt).not.toContain("![[self]]");

      // Verify runtime rejects ![[self]] when allowSelf is false
      sm.appendMessage(
        userMsg("Alpha task request") as Parameters<SessionManager["appendMessage"]>[0],
      );
      sm.appendMessage(
        assistantMsg("Alpha task finished") as Parameters<SessionManager["appendMessage"]>[0],
      );
      sm.appendMessage(
        msg({
          role: "assistant",
          content: [
            { type: "text", text: "Draft summary before calling compress." },
            { type: "toolCall", id: "cmp_noself", name: "compress", arguments: {} },
          ],
        }) as Parameters<SessionManager["appendMessage"]>[0],
      );
      await runHook("context_with_system", { messages: sm.buildSessionContext().messages });
      const rejectedSelf = await tools
        .get("compress")
        .execute(
          "cmp_noself",
          { startId: "m1", endId: "m2", title: "Self blocked", summary: "Keep ![[self]]" },
          undefined,
          undefined,
          ctx,
        );
      expect(rejectedSelf.details?.ok).toBe(false);
      expect(rejectedSelf.content[0].text).toContain("allowSelf");

      // Switch 3: enable allowSelf=true -> prompt advertises ![[self]] AND runtime accepts it
      writeProjectConfig({
        locator: { mode: "seq" },
        inlineReferences: { enabled: true, mode: "inline", allowSelf: true },
      });
      await runHook("session_start");
      const seqSelfPrompt = await getDcpPrompt();
      expect(seqSelfPrompt).toContain("![[self]]");
      await runHook("context_with_system", { messages: sm.buildSessionContext().messages });
      const acceptedSelf = await tools
        .get("compress")
        .execute(
          "cmp_noself",
          { startId: "m1", endId: "m2", title: "Self allowed", summary: "Keep ![[self]]" },
          undefined,
          undefined,
          ctx,
        );
      expect(acceptedSelf.details?.ok).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
