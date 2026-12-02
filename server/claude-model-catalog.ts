import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderModel } from "@getpaseo/plugin/server/provider";
import { CLAUDE_MODEL_MANIFEST, findClaudeModel, type ClaudeManifestModel } from "./claude-model-manifest";
import { resolveClaudeConfigDir } from "./claude-project-dir";

const MODEL_ENV_KEYS = ["ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL"];

export interface ClaudeDiscoveredModel extends ProviderModel {
  resolvedModel?: string;
  supportsFastMode?: boolean;
  supportedEffortLevels?: readonly string[];
  supportsEffort?: boolean;
  supportsAdaptiveThinking?: boolean;
}

export interface ClaudeModelCapabilities extends Omit<ClaudeManifestModel, "effortLevels" | "defaultThinkingOption"> {
  effortLevels?: readonly string[];
  defaultThinkingOption?: string;
}

/** Older CLIs exposed only a display name for the Fable alias. */
export function findDiscoveredFableModel(model: ClaudeDiscoveredModel | undefined) {
  if (model?.id !== "fable") return null;
  if (model.resolvedModel) return findClaudeModel(model.resolvedModel);
  return CLAUDE_MODEL_MANIFEST.find((entry) =>
    entry.id.startsWith("claude-fable-") && entry.label === model.label,
  ) ?? null;
}

function findManifestFallback(modelId: string, model?: ClaudeDiscoveredModel): ClaudeManifestModel | null {
  if (model?.resolvedModel) return findClaudeModel(model.resolvedModel);
  return findClaudeModel(modelId) ?? findDiscoveredFableModel(model);
}

function findDiscoveredModel(id: string, discovered: readonly ClaudeDiscoveredModel[]): ClaudeDiscoveredModel | undefined {
  return discovered.find((entry) => entry.id === id)
    ?? discovered.find((entry) => entry.resolvedModel === id)
    ?? discovered.find((entry) => findManifestFallback(entry.id, entry)?.id === id);
}

/** Resolve either a selected alias or the canonical model reported by the SDK. */
export function resolveClaudeModelCapabilities(
  modelId: string | null | undefined,
  discovered: readonly ClaudeDiscoveredModel[] = [],
): ClaudeModelCapabilities | null {
  const id = modelId?.trim() || "default";
  const model = findDiscoveredModel(id, discovered);
  const manifest = findManifestFallback(id, model);
  if (!model && !manifest) return null;
  return {
    ...manifest,
    id: model?.resolvedModel ?? manifest?.id ?? id,
    label: model?.label ?? manifest?.label ?? id,
    description: model?.description ?? manifest?.description ?? "",
    contextWindowMaxTokens: model?.contextWindowMaxTokens ?? manifest?.contextWindowMaxTokens,
    effortLevels: model?.supportsEffort === false
      ? []
      : model?.supportedEffortLevels ?? manifest?.effortLevels,
    supportsFastMode: model?.supportsFastMode ?? (manifest ? manifest.supportsFastMode === true : undefined),
  };
}

export function supportsIndependentClaudeUltracode(version: string | undefined): boolean {
  // Match the native provider for launchers that do not report the CLI version.
  return version === undefined || supportsVersion(version, "2.1.284");
}

/** Discovery supplements the curated catalog; failure must not erase model choices. */
export async function completeClaudeCatalog(
  discovered: readonly ClaudeDiscoveredModel[],
  configDir = resolveClaudeConfigDir(),
  version?: string,
): Promise<ProviderModel[]> {
  const independentUltracode = supportsIndependentClaudeUltracode(version);
  const observed = new Set(discovered.map((model) => findManifestFallback(model.id, model)?.id ?? model.resolvedModel ?? model.id));
  const models = new Map<string, ProviderModel>();
  models.set("default", { id: "default", label: "Claude (CLI default)", isDefault: true });
  for (const entry of CLAUDE_MODEL_MANIFEST) {
    if (version && entry.minimumClaudeCodeVersion && !supportsVersion(version, entry.minimumClaudeCodeVersion)) continue;
    if (entry.requiresDiscovery && !observed.has(entry.id)) continue;
    const sdkModel = findDiscoveredModel(entry.id, discovered);
    models.set(entry.id, {
      id: entry.id, label: entry.label, description: entry.description,
      aliases: entry.aliases ? [...entry.aliases] : undefined,
      contextWindowMaxTokens: entry.contextWindowMaxTokens,
      ...thinkingOptionsFor(
        sdkModel ? resolveClaudeModelCapabilities(entry.id, [sdkModel]) : entry,
        sdkModel,
        independentUltracode,
      ),
    });
  }
  for (const sdkModel of discovered) {
    const known = findManifestFallback(sdkModel.id, sdkModel);
    if (version && known?.minimumClaudeCodeVersion && !supportsVersion(version, known.minimumClaudeCodeVersion)) continue;
    const {
      resolvedModel: _resolvedModel,
      supportsFastMode: _supportsFastMode,
      supportedEffortLevels: _supportedEffortLevels,
      supportsEffort: _supportsEffort,
      supportsAdaptiveThinking: _supportsAdaptiveThinking,
      ...model
    } = sdkModel;
    const curated = models.get(model.id) ?? (known ? models.get(known.id) : undefined);
    const capabilities = resolveClaudeModelCapabilities(model.id, [sdkModel]);
    models.set(model.id, {
      ...curated,
      ...model,
      ...thinkingOptionsFor(capabilities, sdkModel, independentUltracode),
    });
  }
  let settings: { model?: unknown; env?: Record<string, unknown> } | undefined;
  try { settings = JSON.parse(await readFile(join(configDir, "settings.json"), "utf8")); }
  catch { /* An absent or malformed settings file leaves the curated catalog available. */ }
  const configured = [settings?.model, ...MODEL_ENV_KEYS.map((key) => settings?.env?.[key])];
  for (const value of configured) {
    if (typeof value !== "string" || !value.trim() || models.has(value.trim())) continue;
    const id = value.trim();
    models.set(id, { id, label: id, description: "From Claude settings.json" });
  }
  return [...models.values()];
}

function thinkingOptionsFor(
  capabilities: ClaudeModelCapabilities | null,
  model: ClaudeDiscoveredModel | undefined,
  independentUltracode: boolean,
): Pick<ProviderModel, "thinkingOptions" | "defaultThinkingOptionId"> {
  const levels = capabilities?.effortLevels;
  const manifest = findClaudeModel(capabilities?.id);
  const defaultEffort = capabilities?.defaultThinkingOption ?? (manifest?.effortLevels ? "high" : undefined);
  const discoveredDefault = model?.defaultThinkingOptionId ?? "default";
  const defaultThinkingOptionId = defaultEffort && levels?.includes(defaultEffort) ? defaultEffort : discoveredDefault;
  let options: NonNullable<ProviderModel["thinkingOptions"]>;
  if (levels !== undefined || model?.supportsAdaptiveThinking === true) {
    options = [
      ...(defaultThinkingOptionId === "default" ? [{ id: "default", label: "Default" }] : []),
      ...(capabilities?.supportsThinkingDisabled ? [{ id: "off", label: "Off" }] : []),
      ...(model?.supportsAdaptiveThinking ? [{ id: "adaptive", label: "Adaptive" }] : []),
      ...Array.from(new Set(levels ?? []), (id) => ({
        id,
        label: id === "xhigh" ? "Extra high" : id.charAt(0).toUpperCase() + id.slice(1),
      })),
    ];
    const actualDefault = options.some((option) => option.id === defaultThinkingOptionId)
      ? defaultThinkingOptionId
      : "default";
    if (!options.some((option) => option.id === actualDefault)) {
      options.unshift({ id: "default", label: "Default" });
    }
    options = options.map((option) =>
      option.id === actualDefault ? { ...option, isDefault: true } : option);
  } else if (model?.thinkingOptions) {
    options = model.thinkingOptions;
  } else {
    return {};
  }
  const thinkingOptions = options.filter(({ id }) => id !== "ultracode").map((option) =>
    independentUltracode && option.id === "xhigh"
      ? { ...option, metadata: { ...option.metadata, replacesThinkingOptionId: "ultracode" } }
      : option);
  if (!independentUltracode && thinkingOptions.some(({ id }) => id === "xhigh")) {
    thinkingOptions.push({ id: "ultracode", label: "Ultra Code" });
  }
  return {
    thinkingOptions,
    defaultThinkingOptionId: thinkingOptions.find((option) => option.isDefault)?.id
      ?? model?.defaultThinkingOptionId,
  };
}

export function parseClaudeCodeVersion(output: string): string | undefined {
  return /^[ \t]*v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?[ \t]*(?:\(Claude Code\))?[ \t]*$/im.exec(output)?.[1];
}

function supportsVersion(version: string, minimum: string): boolean {
  const normalized = parseClaudeCodeVersion(version);
  if (!normalized) return false;
  const [release, prerelease] = normalized.split("-");
  const actual = release.split(".").map(Number);
  const required = minimum.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    if (actual[index] !== required[index]) return actual[index] > required[index];
  }
  return prerelease === undefined;
}
