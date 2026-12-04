import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, expect, it, vi } from "vitest";
import {
  loadInheritedClaudeFeatures,
  presentClaudeFeatures,
  readClaudeFeatureOverrides,
  serializeClaudeFeatureOverrides,
} from "./claude-feature-options";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ resolveSettings: vi.fn() }));

afterEach(() => vi.resetAllMocks());

it("gives modern values and clears priority over legacy settings", () => {
  expect(readClaudeFeatureOverrides(
    { fast_mode: true, ultracode: true },
    { fast_mode: false, ultracode: null },
  )).toEqual({ fast_mode: false });
  expect(readClaudeFeatureOverrides({ fast_mode: true, ultracode: false }, {}))
    .toEqual({ fast_mode: true, ultracode: false });
});

it("round-trips inherited display values without turning them into overrides", () => {
  const options = presentClaudeFeatures({ fast_mode: false }, { fast_mode: true, ultracode: true });
  expect(options).toEqual({
    fast_mode: false,
    ultracode: true,
    translateClaudeInheritedOptions: { ultracode: true },
  });
  expect(readClaudeFeatureOverrides({ ultracode: true }, options)).toEqual({ fast_mode: false });
  expect(readClaudeFeatureOverrides(undefined, { ...options, ultracode: false }))
    .toEqual({ fast_mode: false, ultracode: false });
});

it("persists the same explicit values in both option generations", () => {
  expect(serializeClaudeFeatureOverrides(
    { fast_mode: true, ultracode: true, retained: "legacy" },
    { fast_mode: true, ultracode: false, translateClaudeInheritedOptions: { ultracode: false }, retained: "modern" },
    { fast_mode: false },
  )).toEqual({
    settings: { fast_mode: false, retained: "legacy" },
    providerOptions: { fast_mode: false, retained: "modern" },
  });
});

it("uses the session user directory below the SDK layers and inline settings", async () => {
  const customDir = await mkdtemp(join(tmpdir(), "translate-claude-feature-settings-"));
  try {
    await writeFile(join(customDir, "settings.json"), JSON.stringify({ fastMode: true, ultracode: true }));
    vi.mocked(resolveSettings).mockResolvedValue({
      effective: { ultracode: false }, provenance: {}, sources: [],
    });
    const config = { cwd: customDir, env: { CLAUDE_CONFIG_DIR: customDir } };
    await expect(loadInheritedClaudeFeatures(config)).resolves.toEqual({ fast_mode: true, ultracode: false });
    await expect(loadInheritedClaudeFeatures({
      ...config, providerOptions: { settings: { fastMode: false, ultracode: true } },
    })).resolves.toEqual({ fast_mode: false, ultracode: true });
    expect(resolveSettings).toHaveBeenCalledWith({ cwd: customDir, settingSources: ["project", "local"] });
  } finally {
    await rm(customDir, { recursive: true, force: true });
  }
});

it("keeps inline booleans when Claude settings resolution fails", async () => {
  vi.mocked(resolveSettings).mockRejectedValue(new Error("settings not readable"));
  await expect(loadInheritedClaudeFeatures({
    cwd: process.cwd(), env: {}, providerOptions: { settings: { ultracode: false } },
  })).resolves.toEqual({ ultracode: false });
});

it("keeps the custom user settings when SDK resolution fails", async () => {
  const customDir = await mkdtemp(join(tmpdir(), "translate-claude-feature-settings-"));
  try {
    await writeFile(join(customDir, "settings.json"), JSON.stringify({ fastMode: true, ultracode: true }));
    vi.mocked(resolveSettings).mockRejectedValue(new Error("settings not readable"));
    const config = { cwd: customDir, env: { CLAUDE_CONFIG_DIR: customDir } };
    await expect(loadInheritedClaudeFeatures(config)).resolves.toEqual({ fast_mode: true, ultracode: true });
    await expect(loadInheritedClaudeFeatures({
      ...config, providerOptions: { settings: { ultracode: false } },
    })).resolves.toEqual({ fast_mode: true, ultracode: false });
  } finally {
    await rm(customDir, { recursive: true, force: true });
  }
});

it("retains managed feature values over conflicting inline settings", async () => {
  vi.mocked(resolveSettings).mockResolvedValue({
    effective: { fastMode: false, ultracode: true },
    provenance: { fastMode: { source: "managed" }, ultracode: { source: "managed" } },
    sources: [],
  });
  await expect(loadInheritedClaudeFeatures({
    cwd: process.cwd(), env: {}, providerOptions: { settings: { fastMode: true, ultracode: false } },
  })).resolves.toEqual({ fast_mode: false, ultracode: true });
});
