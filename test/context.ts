import { planContextProjection as plan, type ProjectContextOptions } from "../src/session.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy, type PiDcpConfig } from "../src/config.ts";
import type { DcpRuntimeState } from "../src/history.ts";
import type { DcpContextUsage } from "../src/protocol.ts";
import { ranges } from "../src/ranges.ts";
import { project } from "../src/projection.ts";
import { decidePressure, type NudgeWatermark } from "../src/pressure.ts";

export function projectContextMessages(
  input: AgentMessage[],
  history: DcpRuntimeState,
  config: PiDcpConfig,
) {
  return project(input, history, resolvePolicy(config)).messages;
}

export function evaluateContextPressure(
  contextLimits: PiDcpConfig["contextLimits"],
  state: DcpRuntimeState,
  usage: DcpContextUsage | undefined,
  watermark: NudgeWatermark,
  assistantSteps: number,
  modelKey?: string,
  options?: { currentToolCallId?: string },
) {
  const policy = resolvePolicy(
    { ...DEFAULT_PI_DCP_CONFIG, contextLimits },
    modelKey,
    usage?.contextWindow,
  );
  return decidePressure(
    policy.pressure,
    { usage, assistantSteps, ...ranges(state, options?.currentToolCallId).volumes },
    watermark,
  );
}

export function planContextProjection(
  input: AgentMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  options: ProjectContextOptions & { modelKey?: string } = {},
) {
  return plan(
    input,
    state,
    resolvePolicy(config, options.modelKey, options.contextUsage?.contextWindow),
    options,
  );
}
