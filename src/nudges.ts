import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { computeIdSpaceMetrics, renderIdSpaceSnapshot, type IdSpaceMetrics } from "./id-space.ts";
import { formatPressureNudge } from "./prompts.ts";
import { findActiveTurnStartSlotIdx, type ValidationOptions } from "./validator.ts";
import type { ContextLimitValue, DcpContextUsage, DcpRuntimeState, MessageContentBlock, PiDcpConfig, StandardAgentMessage } from "./types.ts";

export interface ResolvedContextLimits { min: number | undefined; max: number | undefined; }
export type PressureLevel = "none" | "soft" | "critical";
export type PressureTriggerKind = "none" | "soft" | "iteration" | "critical";
export interface NudgeBaseline { tokens: number; percent: number; topBlockCount: number; }
export interface PressureEvaluation {
  level: PressureLevel; triggerKind: PressureTriggerKind; rawTokens: number; effectiveTokensForMax: number;
  contextWindow: number; usagePercent: number; resolvedMin: number | undefined; resolvedMax: number | undefined;
  metrics: IdSpaceMetrics; gatedByLowYield: boolean;
}

export function resolveContextTokenLimit(value: ContextLimitValue | undefined, contextWindow: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)%$/);
  if (!match) return undefined;
  const pct = Number.parseFloat(match[1]);
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100 || !contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined;
  return Math.round((pct / 100) * contextWindow);
}

export function resolveContextLimits(limits: PiDcpConfig["contextLimits"], usage: DcpContextUsage | undefined, modelKey?: string): ResolvedContextLimits {
  const window = usage && Number.isFinite(usage.contextWindow) && usage.contextWindow > 0 ? usage.contextWindow : undefined;
  const resolveOne = (map: Record<string, ContextLimitValue>, absolute: ContextLimitValue | undefined, percent: number): number | undefined => {
    if (modelKey && map[modelKey] !== undefined) return resolveContextTokenLimit(map[modelKey], window);
    const abs = resolveContextTokenLimit(absolute, window);
    const pct = window && percent > 0 && percent <= 100 ? Math.round(window * percent / 100) : undefined;
    if (abs !== undefined && pct !== undefined) return Math.min(abs, pct);
    return abs ?? pct;
  };
  let min = resolveOne(limits.modelMinLimits, limits.minContextLimit, limits.minContextPercent);
  let max = resolveOne(limits.modelMaxLimits, limits.maxContextLimit, limits.maxContextPercent);
  if (min !== undefined && max !== undefined && min >= max && limits.maxContextPercent > 0) {
    min = Math.round(max * limits.minContextPercent / limits.maxContextPercent);
  }
  return { min, max };
}

export function estimateActiveSummaryTokens(state: DcpRuntimeState): number {
  let chars = 0;
  for (const slot of state.timelineSlots) if (slot.kind === "block") {
    const block = state.blocksById.get(slot.blockId);
    if (block) chars += block.title.length + block.summary.length + 64;
  }
  return Math.ceil(chars / 4);
}

export function evaluateContextThresholds(limits: PiDcpConfig["contextLimits"], state: DcpRuntimeState, usage: DcpContextUsage | undefined, modelKey?: string): { overMinLimit: boolean; overMaxLimit: boolean } {
  if (!limits.enabled || !usage || usage.tokens == null) return { overMinLimit: false, overMaxLimit: false };
  const { min, max } = resolveContextLimits(limits, usage, modelKey);
  const overMinLimit = min !== undefined && usage.tokens >= min;
  let effective = usage.tokens;
  if (limits.summaryBuffer && max !== undefined && effective >= max) effective = Math.max(0, effective - estimateActiveSummaryTokens(state));
  return { overMinLimit, overMaxLimit: max !== undefined && effective >= max };
}

export class DcpNudgeTracker {
  private baseline: NudgeBaseline | null = null;
  private lastIterationStepCount = 0;
  getBaseline(): NudgeBaseline | null { return this.baseline ? { ...this.baseline } : null; }
  recordTrigger(usage: DcpContextUsage, topBlockCount: number, assistantSteps = 0): void {
    this.baseline = { tokens: usage.tokens ?? 0, percent: usage.percent ?? (usage.contextWindow ? (usage.tokens ?? 0) / usage.contextWindow * 100 : 0), topBlockCount };
    this.lastIterationStepCount = assistantSteps;
  }
  syncWithState(usage: DcpContextUsage, topBlockCount: number, resolvedMin: number | undefined): void {
    if (!this.baseline) return;
    const tokens = usage.tokens ?? 0;
    if (topBlockCount !== this.baseline.topBlockCount || (resolvedMin !== undefined && tokens < resolvedMin) ||
      (this.baseline.tokens > 0 && tokens < this.baseline.tokens * 0.9)) {
      this.baseline = null;
      this.lastIterationStepCount = 0;
    }
  }
  hasIterationAdvanced(steps: number): boolean { return steps > this.lastIterationStepCount; }
  clear(): void { this.baseline = null; this.lastIterationStepCount = 0; }
}

export interface NudgeCandidateItem { kind: "synthetic_block" | "active_message" | "passthrough"; entryId?: string; message: AgentMessage; }
function hasExistingNudge(message: AgentMessage): boolean {
  if (!("content" in message)) return false;
  const content = (message as StandardAgentMessage).content;
  if (typeof content === "string") return content.includes("<dcp-system-reminder>");
  return Array.isArray(content) && content.some((p) => p && typeof p === "object" && p.type === "text" &&
    typeof (p as {text?: unknown}).text === "string" && (p as {text:string}).text.includes("<dcp-system-reminder>"));
}
export function appendNudgeToMessage(message: StandardAgentMessage, nudgeText: string): StandardAgentMessage {
  const cloned = structuredClone(message);
  if (typeof cloned.content === "string") return { ...cloned, content: `${cloned.content}\n\n${nudgeText}` } as StandardAgentMessage;
  if (!Array.isArray(cloned.content)) return cloned;
  const blocks = [...(cloned.content as MessageContentBlock[])];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block?.type === "text" && typeof (block as {text?:unknown}).text === "string") {
      blocks[i] = { ...block, text: `${(block as {text:string}).text}\n\n${nudgeText}` } as MessageContentBlock;
      return { ...cloned, content: blocks } as StandardAgentMessage;
    }
  }
  blocks.push({ type: "text", text: nudgeText });
  return { ...cloned, content: blocks } as StandardAgentMessage;
}

export function evaluateContextPressure(
  limits: PiDcpConfig["contextLimits"], state: DcpRuntimeState, usage: DcpContextUsage | undefined,
  tracker: DcpNudgeTracker, assistantStepsSinceUser: number, modelKey?: string, validationOptions: ValidationOptions = {}
): PressureEvaluation {
  const emptyMetrics = computeIdSpaceMetrics(state, validationOptions);
  const empty: PressureEvaluation = { level: "none", triggerKind: "none", rawTokens: usage?.tokens ?? 0,
    effectiveTokensForMax: usage?.tokens ?? 0, contextWindow: usage?.contextWindow ?? 0,
    usagePercent: usage?.percent ?? 0, resolvedMin: undefined, resolvedMax: undefined, metrics: emptyMetrics, gatedByLowYield: false };
  if (!limits.enabled || !usage || usage.tokens == null || !Number.isFinite(usage.tokens)) return empty;
  const { min, max } = resolveContextLimits(limits, usage, modelKey);
  const rawTokens = usage.tokens;
  const usagePercent = usage.percent ?? (usage.contextWindow > 0 ? rawTokens / usage.contextWindow * 100 : 0);
  const metrics = computeIdSpaceMetrics(state, validationOptions);
  tracker.syncWithState(usage, metrics.topBlockCount, min);
  let effectiveTokensForMax = rawTokens;
  if (limits.summaryBuffer && max !== undefined) effectiveTokensForMax = Math.max(0, rawTokens - estimateActiveSummaryTokens(state));
  const gatedByLowYield = metrics.compressibleActiveChars < limits.minCompressibleChars && metrics.topBlockCount < 2;
  const base: PressureEvaluation = { level: "none", triggerKind: "none", rawTokens, effectiveTokensForMax,
    contextWindow: usage.contextWindow, usagePercent, resolvedMin: min, resolvedMax: max, metrics, gatedByLowYield };
  if (gatedByLowYield) return base;
  const critical = max !== undefined && effectiveTokensForMax >= max;
  const soft = min !== undefined && rawTokens >= min;
  if (critical) return { ...base, level: "critical", triggerKind: "critical" };
  if (!soft) return base;
  const baseline = tracker.getBaseline();
  if (assistantStepsSinceUser >= limits.iterationNudgeThreshold && tracker.hasIterationAdvanced(assistantStepsSinceUser)) {
    return { ...base, level: "soft", triggerKind: "iteration" };
  }
  if (!baseline) return { ...base, level: "soft", triggerKind: "soft" };
  const deltaTokens = rawTokens - baseline.tokens;
  const deltaPercent = usagePercent - baseline.percent;
  const tokenStep = limits.nudgeStepTokens ?? 0;
  const percentStep = limits.nudgeStepPercent ?? 0;
  if ((tokenStep > 0 && deltaTokens >= tokenStep) || (percentStep > 0 && deltaPercent >= percentStep)) {
    return { ...base, level: "soft", triggerKind: "soft" };
  }
  return base;
}

export function applyAnchoredNudges<T extends NudgeCandidateItem>(
  items: T[], state: DcpRuntimeState, config: PiDcpConfig, tracker: DcpNudgeTracker,
  contextUsage: DcpContextUsage | undefined, modelKey?: string
): T[] {
  if (!config.contextLimits.enabled || !contextUsage || contextUsage.tokens == null || items.length === 0) return items;
  let tailIdx = -1;
  let assistantStepsSinceUser = 0;
  let seenUser = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind !== "active_message") continue;
    if (item.message.role === "user") { seenUser = true; break; }
    if (item.message.role === "assistant") assistantStepsSinceUser++;
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "active_message" && item.entryId &&
      (item.message.role === "user" || item.message.role === "assistant")) { tailIdx = i; break; }
  }
  if (tailIdx < 0) return items;
  const evaluation = evaluateContextPressure(config.contextLimits, state, contextUsage, tracker,
    assistantStepsSinceUser, modelKey, { activeTurnStartSlotIdx: findActiveTurnStartSlotIdx(state) });
  if (evaluation.triggerKind === "none") return items;
  const tail = items[tailIdx];
  let targetIdx = tailIdx;
  if (evaluation.triggerKind === "soft" && config.contextLimits.nudgeForce === "soft" && tail.message.role === "user") {
    for (let i = tailIdx - 1; i >= 0; i--) {
      if (items[i].kind === "active_message" && items[i].message.role === "assistant") { targetIdx = i; break; }
    }
  }
  const target = items[targetIdx];
  if (hasExistingNudge(target.message)) return items;
  const snapshot = renderIdSpaceSnapshot(state, { includePriority: true, activeTurnStartSlotIdx: findActiveTurnStartSlotIdx(state) });
  const nudge = formatPressureNudge({ triggerKind: evaluation.triggerKind as Exclude<PressureTriggerKind, "none">,
    rawTokens: evaluation.rawTokens, contextWindow: evaluation.contextWindow, usagePercent: evaluation.usagePercent, idSpaceSnapshot: snapshot });
  tracker.recordTrigger(contextUsage, evaluation.metrics.topBlockCount, assistantStepsSinceUser);
  const result = [...items];
  result[targetIdx] = { ...target, message: appendNudgeToMessage(target.message as StandardAgentMessage, nudge) };
  return result;
}
