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
    userLanguage: "zh-CN", agentLanguage: "en",
    endpoints: [
      { baseUrl: "https://other.example", apiKey: "test", model: "two", protocol: "chat-completions" },
      { baseUrl: "https://base.example", apiKey: "", model: "one", protocol: "responses" },
    ],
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
      expect(deps.providerFor?.(provider.id + "-inner")).toBe(provider.id);
      expect(preview.providerFor?.(provider.id + "-host")).toBe(provider.id);
      const fetchFn = vi.fn<typeof fetch>().mockImplementation(async url =>
        String(url).startsWith("https://other.example")
          ? new Response("", { status: 429 })
          : Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }));
      await createTranslator({ ...deps, fetchFn }).translate("请验证输入", "user-to-agent", { contextKey: provider.id + "-inner" });
      await createTranslator({ ...preview, fetchFn }).translate("Finished", "agent-to-user", { contextKey: provider.id + "-host" });
      const route = ["https://other.example/chat/completions", "https://base.example/responses"];
      expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([...route, ...route]);
    }
  } finally { dispose(); }
});
