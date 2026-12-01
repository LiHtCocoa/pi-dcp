import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PiDcpConfig } from "./types.ts";

export const DEFAULT_PI_DCP_CONFIG: PiDcpConfig = {
  passivePruning: {
    enabled: false,
    deduplicateTools: true,
    supersedeWrites: true,
    purgeErrors: true,
    purgeErrorAfterTurns: 4,
    protectedRecentTurns: 4,
  },
  recall: {
    maxInlineChars: 20_000,
    overflowSnippetRadius: 1_500,
    tempFileRetentionDays: 7,
  },
  ui: {
    showStatusBar: true,
  },
};

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function asBool(val: unknown, fallback: boolean): boolean {
  return typeof val === "boolean" ? val : fallback;
}

function asPositiveInt(val: unknown, fallback: number, min = 0): number {
  if (typeof val === "number" && Number.isFinite(val) && val >= min) {
    return Math.floor(val);
  }
  return fallback;
}

function mergeConfigLayer(base: PiDcpConfig, override: Record<string, unknown> | null): PiDcpConfig {
  if (!override) return base;

  const pp =
    override.passivePruning && typeof override.passivePruning === "object"
      ? (override.passivePruning as Record<string, unknown>)
      : {};
  const rc =
    override.recall && typeof override.recall === "object"
      ? (override.recall as Record<string, unknown>)
      : {};
  const ui =
    override.ui && typeof override.ui === "object"
      ? (override.ui as Record<string, unknown>)
      : {};

  return {
    passivePruning: {
      enabled: asBool(pp.enabled, base.passivePruning.enabled),
      deduplicateTools: asBool(pp.deduplicateTools, base.passivePruning.deduplicateTools),
      supersedeWrites: asBool(pp.supersedeWrites, base.passivePruning.supersedeWrites),
      purgeErrors: asBool(pp.purgeErrors, base.passivePruning.purgeErrors),
      purgeErrorAfterTurns: asPositiveInt(
        pp.purgeErrorAfterTurns,
        base.passivePruning.purgeErrorAfterTurns,
        1
      ),
      protectedRecentTurns: asPositiveInt(
        pp.protectedRecentTurns,
        base.passivePruning.protectedRecentTurns,
        0
      ),
    },
    recall: {
      maxInlineChars: asPositiveInt(rc.maxInlineChars, base.recall.maxInlineChars, 500),
      overflowSnippetRadius: asPositiveInt(
        rc.overflowSnippetRadius,
        base.recall.overflowSnippetRadius,
        100
      ),
      tempFileRetentionDays: asPositiveInt(
        rc.tempFileRetentionDays,
        base.recall.tempFileRetentionDays,
        1
      ),
    },
    ui: {
      showStatusBar: asBool(ui.showStatusBar, base.ui.showStatusBar),
    },
  };
}

export interface LoadConfigOptions {
  cwd?: string;
  globalConfigPath?: string;
  projectConfigPath?: string;
}

/**
 * Loads PiDcpConfig with two-level override precedence:
 * defaults <- ~/.pi/agent/pi-dcp.json <- <cwd>/.pi/pi-dcp.json
 */
export function loadPiDcpConfig(options: LoadConfigOptions = {}): PiDcpConfig {
  const globalPath =
    options.globalConfigPath ?? path.join(os.homedir(), ".pi", "agent", "pi-dcp.json");
  const projectPath =
    options.projectConfigPath ??
    (options.cwd ? path.join(options.cwd, ".pi", "pi-dcp.json") : undefined);

  let config = mergeConfigLayer(DEFAULT_PI_DCP_CONFIG, readJsonObject(globalPath));
  if (projectPath) {
    config = mergeConfigLayer(config, readJsonObject(projectPath));
  }
  return config;
}
