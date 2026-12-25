import { expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { TRANSLATE_PROVIDER_IDS, translateSettings } from "../shared/translate";
import { createTranslator, type TranslatorDeps } from "./translate";
import { withNotificationTranslation } from "./notification-provider";

// Intercept the boundary to each external SDK. Exercise the real plugin
// registration, settings reader, scheduler and translator without launching agents.
vi.mock("./provider", () => ({ createTranslateProvider: (deps: TranslatorDeps) => ({ id: "translate-acp", deps }) }));
vi.mock("./codex-provider", () => ({ createTranslateCodexProvider: (deps: TranslatorDeps) => ({ id: "translate-codex", deps }) }));
vi.mock("./claude-provider.dist.cjs", () => ({ createTranslateClaudeProvider: (deps: TranslatorDeps) => ({ id: "translate-claude", deps }) }));
vi.mock("./notification-provider", () => ({ withNotificationTranslation: vi.fn((inner: unknown) => inner) }));
vi.mock("./translation-cache-store", async original => {
  const store = await original<typeof import("./translation-cache-store")>();
  return { ...store, createPersistentTranslationCacheStore: () => ({
    ...store.createMemoryTranslationCacheStore(), loaded: async () => {}, flush: async () => {},
  }) };
});
vi.mock("./claude-cache-preferences", () => ({ createClaudeCachePreferenceStore: () => ({}) }));

it("routes each registered agent and its previews without relying on host IDs for inner sessions", async () => {
  const values = translateSettings.schema.parse({
    endpointBaseUrl: "https://base.example", endpointModel: "one", primaryPosition: 1,
    userLanguage: "zh-CN", agentLanguage: "en",
    fallbackEndpoints: [{ baseUrl: "https://other.example", apiKey: "test", model: "two", protocol: "chat-completions" }],
  });
  const host = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} }),
    registerProvider: vi.fn(), before: () => () => {}, on: () => () => {}, handle: vi.fn(),
  };
  const dispose = contribute(host as unknown as PluginServerContext);
  try {
    const registrations = vi.mocked(withNotificationTranslation).mock.calls;
    expect(registrations.map(([provider]) => provider.id).sort()).toEqual([...TRANSLATE_PROVIDER_IDS].sort());
    for (const [provider, preview] of registrations) {
      const { deps } = provider as unknown as { deps: TranslatorDeps };
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () =>
        Response.json({ choices: [{ message: { content: "ok" } }] }));
      await createTranslator({ ...deps, fetchFn }).translate("请验证输入", "user-to-agent", { contextKey: provider.id + "-inner" });
      await createTranslator({ ...preview, fetchFn }).translate("Finished", "agent-to-user", { contextKey: provider.id + "-host" });
      expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("https://other.example/chat/completions"));
    }
  } finally { dispose(); }
});
