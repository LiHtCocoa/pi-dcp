import type { LocatorMode, LocatorStrategy } from "./types.ts";
import { seqStrategy } from "./seq.ts";
import linePrefixStrategy from "./line-prefix.ts";

const STRATEGIES: Record<LocatorMode, LocatorStrategy> = {
  seq: seqStrategy,
  "line-prefix": linePrefixStrategy,
};

export const listStrategies = (): readonly LocatorStrategy[] => [seqStrategy, linePrefixStrategy];

export const isLocatorMode = (v: unknown): v is LocatorMode =>
  typeof v === "string" && Object.hasOwn(STRATEGIES, v);

export function getStrategy(mode: LocatorMode = "seq"): LocatorStrategy {
  return STRATEGIES[mode] ?? seqStrategy;
}

export function canonicalLocatorMode(mode: LocatorMode): LocatorMode {
  return mode;
}
