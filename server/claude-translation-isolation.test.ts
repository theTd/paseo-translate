import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveSettings, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeHiddenTranslationBackend, resolveHiddenOptions } from "./claude-translation-backend";
import { completeWithHiddenBackend } from "./translation-backend";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ resolveSettings: vi.fn() }));

beforeEach(() => {
  vi.stubGlobal("process", Object.create(process, { env: { value: { USER: "daemon", CLAUDE_CONFIG_DIR: "/test/config" } } }));
  vi.mocked(resolveSettings).mockResolvedValue({ effective: {}, provenance: {}, sources: [] });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function expectHttpOnly(env: Record<string, string> = {}, settings: Record<string, unknown> = {}) {
  const queryFactory = vi.fn(() => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "result", subtype: "success", result: "hidden" } as SDKMessage;
    },
  }));
  const backend = createClaudeHiddenTranslationBackend({
    optionsFactory: () => resolveHiddenOptions("/test", env, settings, {}, null, null),
    queryFactory,
  });
  const complete = vi.fn(async () => "http");
  const result = await completeWithHiddenBackend(backend, {
    client: { complete, stream: vi.fn() }, messages: [], signal: new AbortController().signal,
  }, 3000);
  expect(queryFactory).not.toHaveBeenCalled();
  expect(complete).toHaveBeenCalledOnce();
  expect(result).toBe("http");
}

it("falls back before resolving settings when the session has a remote policy cache", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "translation-policy-"));
  try {
    await writeFile(path.join(dir, "remote-settings.json"), "{}");
    vi.mocked(resolveSettings).mockClear();
    await expectHttpOnly({ CLAUDE_CONFIG_DIR: dir });
    expect(resolveSettings).not.toHaveBeenCalled();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it.each(["managed", "effective"])("rejects forced remote policy refresh from %s despite an inline override", async source => {
  const refresh = { forceRemoteSettingsRefresh: true };
  vi.mocked(resolveSettings).mockResolvedValue({
    effective: source === "effective" ? refresh : {}, provenance: {},
    sources: source === "managed" ? [{ source: "managed", settings: refresh }] : [],
  });
  await expectHttpOnly({}, { forceRemoteSettingsRefresh: false });
});

it.each([false, undefined])("rejects managed hooks unless disabled by policy (%s)", async disableAllHooks => {
  const managed = { disableAllHooks, hooks: { SessionStart: [{ hooks: [{ type: "command" as const, command: "unused" }] }] } };
  vi.mocked(resolveSettings).mockResolvedValue({ effective: managed, provenance: {}, sources: [{ source: "managed", settings: managed }] });
  await expectHttpOnly({}, { disableAllHooks: true });
});

it.each(["effective", "managed", "inline"])("rejects policyHelpers from %s settings before starting Claude", async source => {
  // SDK 0.3.246 parses per-platform policyHelpers, but only declares policyHelper.
  const helpers = { policyHelpers: { default: { path: "/test/unused" } } };
  vi.mocked(resolveSettings).mockResolvedValue({
    effective: source === "effective" ? helpers : {}, provenance: {},
    sources: source === "managed" ? [{ source: "managed", settings: helpers }] : [],
  });
  await expectHttpOnly({}, source === "inline" ? helpers : {});
});

it.each(["apiKeyHelper", "otelHeadersHelper", "customHeadersHelper"])("rejects managed %s even when inline settings mask it", async key => {
  const managed = { [key]: "unused" };
  vi.mocked(resolveSettings).mockResolvedValue({ effective: managed, provenance: {}, sources: [{ source: "managed", settings: managed }] });
  await expectHttpOnly({}, { [key]: "" });
});

it.each([
  "CLAUDE_CODE_HOST_CREDS_FILE", "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_CUSTOM_OAUTH_URL",
  "CLAUDE_CODE_REMOTE_SETTINGS_PATH", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "CLAUDE_CODE_MOCK_REMOTE_SETTINGS",
])("falls back for unsupported selectors via %s", async key => {
  await expectHttpOnly({ [key]: "test-only" });
  await expectHttpOnly({}, { env: { [key]: "test-only" } });
});

it.each(["", "/test/account"])("preserves the session's secure-storage selector %j, user and Fable alias", async dir => {
  const selectors = { CLAUDE_SECURESTORAGE_CONFIG_DIR: dir, USER: "session", ANTHROPIC_DEFAULT_FABLE_MODEL: "fable-local" };
  const options = await resolveHiddenOptions("/test", { ...selectors, UNRELATED_TOKEN: "unused" }, {}, {}, null, null);
  expect(options.env).toMatchObject(selectors);
  expect(options.env).not.toHaveProperty("UNRELATED_TOKEN");
});

it("uses case-insensitive Windows account keys and rejects ambiguous selectors", async () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const options = await resolveHiddenOptions("/test", { Anthropic_Api_Key: "fixture" }, {}, {}, null, null);
  expect(options.env?.ANTHROPIC_API_KEY).toBe("fixture");
  await expectHttpOnly({ Claude_Code_Custom_Oauth_Url: "unused" });
  await expectHttpOnly({}, { env: { Claude_Config_Dir: "/other" } });
  await expectHttpOnly({ ANTHROPIC_API_KEY: "one", Anthropic_Api_Key: "two" });
});
