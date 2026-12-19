import { getStrategy } from "./locators/registry.ts";
import type {
  EffectiveInlineMode,
  LocatorMode,
  LocatorStrategy,
  StrategyReferenceOptions,
  ToolBuildResult,
} from "./locators/types.ts";

export function assertNever(value: never, context = "Unexpected variant"): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`);
}

export type InjectedAddressing = {
  readonly family: "injected-id";
  readonly mode: "seq";
};

export type ZeroInjectionAddressing = {
  readonly family: "zero-injection";
  readonly mode: "line-prefix";
  readonly rolePrefix: "optional";
};

export type AddressingBehavior = InjectedAddressing | ZeroInjectionAddressing;

export type ReferenceBehavior =
  | { readonly kind: "off" }
  | { readonly kind: "structured" }
  | { readonly kind: "inline"; readonly allowSelf: boolean };

export interface CompressBehavior {
  readonly addressing: AddressingBehavior;
  readonly reference: ReferenceBehavior;
}

export interface AddressingSpec {
  readonly family: AddressingBehavior["family"];
  readonly snapshotHeading: string;
  readonly browserHeaderLabel: string;
}

export const ADDRESSING_SPECS: Readonly<Record<LocatorMode, AddressingSpec>> = {
  seq: {
    family: "injected-id",
    snapshotHeading: "--- Current ID Space ---",
    browserHeaderLabel: "ID Space",
  },
  "line-prefix": {
    family: "zero-injection",
    snapshotHeading: "--- Current Timeline ---",
    browserHeaderLabel: "Visible Timeline",
  },
};

export function resolveAddressingBehavior(mode: LocatorMode): AddressingBehavior {
  switch (mode) {
    case "seq":
      return { family: "injected-id", mode: "seq" };
    case "line-prefix":
      return { family: "zero-injection", mode: "line-prefix", rolePrefix: "optional" };
    default:
      return assertNever(mode, "Unknown locator mode");
  }
}

export interface InlineReferenceInput {
  readonly enabled?: boolean;
  readonly mode?: EffectiveInlineMode;
  readonly allowSelf?: boolean;
}

export function resolveReferenceBehavior(ir?: InlineReferenceInput): ReferenceBehavior {
  if (!ir || ir.enabled === false || ir.mode === "off") return { kind: "off" };
  if (ir.mode === "structured") return { kind: "structured" };
  return { kind: "inline", allowSelf: ir.allowSelf !== false };
}

export function allowSelfFromReference(reference: ReferenceBehavior): boolean {
  switch (reference.kind) {
    case "inline":
      return reference.allowSelf;
    case "off":
    case "structured":
      return false;
    default:
      return assertNever(reference, "Unknown reference behavior");
  }
}

export function referenceToStrategyOptions(reference: ReferenceBehavior): StrategyReferenceOptions {
  switch (reference.kind) {
    case "off":
      return { inlineMode: "off", allowSelf: false };
    case "structured":
      return { inlineMode: "structured", allowSelf: false };
    case "inline":
      return { inlineMode: "inline", allowSelf: reference.allowSelf };
    default:
      return assertNever(reference, "Unknown reference behavior");
  }
}

export interface CompressBehaviorConfigInput {
  readonly locator?: { readonly mode?: LocatorMode };
  readonly inlineReferences?: InlineReferenceInput;
}

export function resolveCompressBehavior(
  input: CompressBehaviorConfigInput,
  defaultMode: LocatorMode = "line-prefix",
): CompressBehavior {
  const mode = input.locator?.mode ?? defaultMode;
  return {
    addressing: resolveAddressingBehavior(mode),
    reference: resolveReferenceBehavior(input.inlineReferences),
  };
}

export interface CompressSurface {
  readonly behavior: CompressBehavior;
  readonly strategy: LocatorStrategy;
  readonly allowSelf: boolean;
  readonly tool: ToolBuildResult & {
    readonly name: "compress";
    readonly label: "Compress Context";
  };
  readonly systemPrompt: string;
  readonly snapshotHeading: string;
  readonly browserHeaderLabel: string;
  readonly nudge: {
    readonly defaultAction: string;
    readonly snapshotHeading: string;
    readonly codemodeTip: (codemodeActive?: boolean) => string;
  };
}

const CODEMODE_SELF_TIP =
  '\nTip: In codemode, write your full summary as visible text right before calling `compress` and pass `summary: "![[self]]"`.';

export function resolveCompressSurface(behavior: CompressBehavior): CompressSurface {
  const mode = behavior.addressing.mode;
  const strategy = getStrategy(mode);
  const spec = ADDRESSING_SPECS[mode];
  const refOpts = referenceToStrategyOptions(behavior.reference);
  const allowSelf = allowSelfFromReference(behavior.reference);
  const toolSpec = strategy.buildToolSchema(refOpts);
  const systemPrompt = strategy.formatPrompt(refOpts);
  const defaultAction = strategy.formatNudgeAction();
  return {
    behavior,
    strategy,
    allowSelf,
    tool: {
      name: "compress",
      label: "Compress Context",
      ...toolSpec,
    },
    systemPrompt,
    snapshotHeading: spec.snapshotHeading,
    browserHeaderLabel: spec.browserHeaderLabel,
    nudge: {
      defaultAction,
      snapshotHeading: spec.snapshotHeading,
      codemodeTip(codemodeActive?: boolean) {
        return allowSelf && codemodeActive !== false ? CODEMODE_SELF_TIP : "";
      },
    },
  };
}

export function resolveSurfaceFromConfig(
  input: CompressBehaviorConfigInput,
  defaultMode: LocatorMode = "line-prefix",
): CompressSurface {
  return resolveCompressSurface(resolveCompressBehavior(input, defaultMode));
}
