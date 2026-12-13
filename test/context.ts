import { planContextProjection as plan, type NudgeWatermark } from "../src/session.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { DEFAULT_PI_DCP_CONFIG, resolvePolicy, type PiDcpConfig } from "../src/config.ts";
import type { DcpRuntimeState } from "../src/history.ts";
import type { DcpContextUsage } from "../src/protocol.ts";
import { project } from "../src/projection.ts";

export function projectContextMessages(
  input: AgentMessage[],
  history: DcpRuntimeState,
  config: PiDcpConfig,
) {
  return project(input, history, resolvePolicy(config)).messages;
}

export function planContextProjection(
  input: AgentMessage[],
  state: DcpRuntimeState,
  config: PiDcpConfig,
  options: Parameters<typeof plan>[3] & {
    modelKey?: string;
    watermark?: NudgeWatermark;
    contextUsage?: DcpContextUsage;
  } = {},
) {
  return plan(
    input,
    state,
    resolvePolicy(config, options.modelKey, options.contextUsage?.contextWindow),
    options,
  );
}
