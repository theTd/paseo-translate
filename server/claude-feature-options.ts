import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderSessionConfig } from "@getpaseo/plugin/server/provider";
import { resolveClaudeConfigDir } from "./claude-project-dir";
import { withTimeout } from "./with-timeout";

const SETTINGS_TIMEOUT_MS = 2_500;

export const CLAUDE_FEATURE_KEYS = ["fast_mode", "ultracode"] as const;
export type ClaudeFeatureKey = (typeof CLAUDE_FEATURE_KEYS)[number];
export type ClaudeFeatureValues = Partial<Record<ClaudeFeatureKey, boolean>>;

// Paseo persists the same option values it displays. Mark values supplied by
// Claude settings so reopening the agent still inherits them.
const INHERITED_OPTIONS = "translateClaudeInheritedOptions";
type OptionsRecord = Readonly<Record<string, unknown>> | undefined;

export function readClaudeFeatureOverrides(
  settings: OptionsRecord,
  providerOptions: OptionsRecord,
): ClaudeFeatureValues {
  const inherited = asRecord(providerOptions?.[INHERITED_OPTIONS]);
  const overrides: ClaudeFeatureValues = {};
  for (const key of CLAUDE_FEATURE_KEYS) {
    if (providerOptions && Object.hasOwn(providerOptions, key)) {
      const value = providerOptions[key];
      if (typeof value === "boolean" && value !== inherited?.[key]) overrides[key] = value;
    } else if (typeof settings?.[key] === "boolean") {
      overrides[key] = settings[key];
    }
  }
  return overrides;
}

export function presentClaudeFeatures(
  overrides: ClaudeFeatureValues,
  inherited: ClaudeFeatureValues,
): ClaudeFeatureValues & { [INHERITED_OPTIONS]?: ClaudeFeatureValues } {
  const options: ClaudeFeatureValues = {};
  const derived: ClaudeFeatureValues = {};
  for (const key of CLAUDE_FEATURE_KEYS) {
    const override = overrides[key];
    const value = override ?? inherited[key];
    if (value === undefined) continue;
    options[key] = value;
    if (override === undefined) derived[key] = value;
  }
  return Object.keys(derived).length > 0 ? { ...options, [INHERITED_OPTIONS]: derived } : options;
}

export function serializeClaudeFeatureOverrides(
  settings: ProviderSessionConfig["settings"],
  providerOptions: ProviderSessionConfig["providerOptions"],
  overrides: ClaudeFeatureValues,
): Pick<ProviderSessionConfig, "settings" | "providerOptions"> {
  const legacy = { ...settings };
  const modern = { ...providerOptions };
  delete legacy[INHERITED_OPTIONS];
  delete modern[INHERITED_OPTIONS];
  for (const key of CLAUDE_FEATURE_KEYS) {
    const value = overrides[key];
    if (value === undefined) {
      delete legacy[key];
      delete modern[key];
    } else {
      legacy[key] = value;
      modern[key] = value;
    }
  }
  return { settings: legacy, providerOptions: Object.keys(modern).length > 0 ? modern : undefined };
}

export async function loadInheritedClaudeFeatures(
  config: Pick<ProviderSessionConfig, "cwd" | "env" | "providerOptions">,
): Promise<ClaudeFeatureValues> {
  const inline = readSdkFeatures(config.providerOptions?.settings);
  const processConfigDir = resolve(resolveClaudeConfigDir());
  const launchConfigDir = resolve(config.cwd, config.env.CLAUDE_CONFIG_DIR || resolveClaudeConfigDir());
  const customUserSettings = launchConfigDir !== processConfigDir;
  // The SDK resolves project, local and managed settings without changing the
  // daemon environment. Supply the user layer separately for a custom home.
  const [user, resolved] = await Promise.all([
    customUserSettings ? withTimeout(readUserFeatures(launchConfigDir), SETTINGS_TIMEOUT_MS,
      "Claude user settings timed out").catch(() => ({})) : {},
    withTimeout(resolveSettings({
      cwd: config.cwd,
      ...(customUserSettings ? { settingSources: ["project", "local"] } : {}),
    }), SETTINGS_TIMEOUT_MS, "Claude settings resolution timed out").catch(() => undefined),
  ]);
  const sdk = readSdkFeatures(resolved?.effective);
  const inherited = { ...user, ...sdk, ...inline };
  // Managed settings still take precedence over SDK launch flags.
  if (resolved?.provenance.fastMode?.source === "managed" && sdk.fast_mode !== undefined) {
    inherited.fast_mode = sdk.fast_mode;
  }
  if (resolved?.provenance.ultracode?.source === "managed" && sdk.ultracode !== undefined) {
    inherited.ultracode = sdk.ultracode;
  }
  return inherited;
}

async function readUserFeatures(configDir: string): Promise<ClaudeFeatureValues> {
  try {
    return readSdkFeatures(JSON.parse(await readFile(join(configDir, "settings.json"), "utf8")));
  } catch {
    return {};
  }
}

function readSdkFeatures(value: unknown): ClaudeFeatureValues {
  const settings = asRecord(value);
  return {
    ...(typeof settings?.fastMode === "boolean" ? { fast_mode: settings.fastMode } : {}),
    ...(typeof settings?.ultracode === "boolean" ? { ultracode: settings.ultracode } : {}),
  };
}

function asRecord(value: unknown): OptionsRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}
