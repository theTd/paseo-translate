import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  completeClaudeCatalog,
  parseClaudeCodeVersion,
  resolveClaudeModelCapabilities,
  supportsIndependentClaudeUltracode,
  type ClaudeDiscoveredModel,
} from "./claude-model-catalog";

const emptyConfigDir = join(tmpdir(), randomUUID());

describe("SDK-first Claude model discovery", () => {
  it("resolves aliases by SDK wire ID and honors explicit capabilities over the local manifest", () => {
    const sdkModel: ClaudeDiscoveredModel = {
      id: "fable",
      label: "Claude Fable (updated display name)",
      resolvedModel: "claude-fable-5-2",
      supportsFastMode: false,
      supportedEffortLevels: ["medium", "high"],
    };

    for (const id of ["fable", "claude-fable-5-2"]) {
      expect(resolveClaudeModelCapabilities(id, [sdkModel])).toMatchObject({
        id: "claude-fable-5-2",
        effortLevels: ["medium", "high"],
        supportsFastMode: false,
        contextWindowMaxTokens: 1_000_000,
      });
    }
    expect(resolveClaudeModelCapabilities(null, [{ ...sdkModel, id: "default" }])?.id).toBe("claude-fable-5-2");
  });

  it("uses the display-name fallback only when an old Fable row has no wire ID", () => {
    const oldRow = { id: "fable", label: "Fable 5.2" };
    expect(resolveClaudeModelCapabilities("fable", [oldRow])).toMatchObject({
      id: "claude-fable-5-2",
      supportsFastMode: true,
    });
    expect(resolveClaudeModelCapabilities("fable", [{ ...oldRow, resolvedModel: "claude-new" }])).toMatchObject({
      id: "claude-new",
      supportsFastMode: undefined,
    });
    expect(resolveClaudeModelCapabilities("unknown")).toBeNull();
  });

  it("uses SDK effort levels for both the alias and canonical picker rows", async () => {
    const models = await completeClaudeCatalog([{
      id: "opus",
      label: "Opus",
      resolvedModel: "claude-opus-5-5-20261101",
      supportsFastMode: false,
      supportedEffortLevels: ["low", "medium"],
    }], emptyConfigDir, "2.1.321");

    for (const id of ["opus", "claude-opus-5-5"]) {
      const model = models.find((entry) => entry.id === id);
      expect(model?.thinkingOptions?.map((option) => option.id)).toEqual(["low", "medium"]);
      expect(model?.defaultThinkingOptionId).toBe("medium");
      expect(model).not.toHaveProperty("resolvedModel");
      expect(model).not.toHaveProperty("supportedEffortLevels");
      expect(model).not.toHaveProperty("supportsFastMode");
    }
  });

  it.each([
    { version: "2.1.284-rc.1", independent: false },
    { version: "2.1.284", independent: true },
  ])("describes UltraCode exactly once for a newly discovered model on $version", async ({ version, independent }) => {
    const models = await completeClaudeCatalog([{
      id: "future-alias",
      label: "Future Claude",
      resolvedModel: "claude-future",
      supportedEffortLevels: ["high", "xhigh"],
    }], emptyConfigDir, version);
    const options = models.find((model) => model.id === "future-alias")?.thinkingOptions;
    expect(options?.map((option) => option.id)).toEqual(
      independent ? ["default", "high", "xhigh"] : ["default", "high", "xhigh", "ultracode"],
    );
    expect(options?.find((option) => option.id === "xhigh")?.metadata?.replacesThinkingOptionId)
      .toBe(independent ? "ultracode" : undefined);
  });
});

describe("Claude CLI version detection", () => {
  it.each([
    ["2.1.284 (Claude Code)", "2.1.284"],
    ["2.1.284-rc.2 (Claude Code)\r\n", "2.1.284-rc.2"],
    ["notice: loaded wrapper\n  v2.1.285+local.1\n", "2.1.285"],
    ["wrapper 2.1.284 could not start", undefined],
  ])("parses %j", (output, version) => {
    expect(parseClaudeCodeVersion(output)).toBe(version);
  });

  it("compares a prerelease with the stable UltraCode boundary", () => {
    expect(supportsIndependentClaudeUltracode("2.1.284-rc.2")).toBe(false);
    expect(supportsIndependentClaudeUltracode("2.1.284")).toBe(true);
    expect(supportsIndependentClaudeUltracode("2.1.285-rc.1")).toBe(true);
  });
});
