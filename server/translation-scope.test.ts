import { describe, expect, it, vi } from "vitest";
import { TRANSLATE_PROVIDER_IDS, translateSettings } from "../shared/translate";
import { createTranslationScope } from "./translation-scope";
import { createTranslationContextManager } from "./translation-context";
import { createTranslator } from "./translate";

const original = "https://original.example/v1";
const extra = "https://extra.example/v1";

function settings() {
  return translateSettings.schema.parse({
    endpointBaseUrl: original, endpointProtocol: "chat-completions", endpointModel: "base",
    fallbackEndpoints: [{ baseUrl: extra, apiKey: "extra-key", model: "other", protocol: "chat-completions" }],
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: true,
  });
}

function translated() {
  return Response.json({ choices: [{ message: { content: "translated" } }] });
}

describe("agent translation order", () => {
  it.each(TRANSLATE_PROVIDER_IDS)("shares the order for %s prompts and replies, including a reordered first choice", async provider => {
    const values = settings();
    const scope = createTranslationScope();
    scope.record("host-agent", provider);
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async url =>
      String(url).startsWith(original) ? new Response("", { status: 402 }) : translated());
    const deps = { loadConfig: async () => values, fetchFn };
    const prompt = createTranslator({ ...deps, providerFor: () => provider });
    const display = createTranslator({ ...deps, providerFor: scope.providerFor });
    const input = { contextKey: "inner-session-id", priority: true };
    const reply = { contextKey: "host-agent" };
    expect(await prompt.translate("执行测试", "user-to-agent", input)).toBe("translated");
    expect(await display.translateStream("Run tests", "agent-to-user", () => {}, reply)).toBe("translated");
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([original, extra, original, extra].map(s => s + "/chat/completions"));

    values.primaryPosition = 1;
    fetchFn.mockClear();
    expect(await prompt.translate("修复问题", "user-to-agent", input)).toBe("translated");
    expect(await display.translate("Fix it", "agent-to-user", reply)).toBe("translated");
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(extra + "/chat/completions"));
  });

  it("never selects additional services for native, unverified or closed agents", async () => {
    const scope = createTranslationScope();
    scope.record("native", "codex");
    scope.record("closed", "translate-claude");
    scope.close("closed");
    const values = { ...settings(), primaryPosition: 1 };
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => translated());
    const tr = createTranslator({ providerFor: scope.providerFor, loadConfig: async () => values, fetchFn });
    for (const id of ["native", "closed", "unknown"]) {
      await tr.translate("Reply " + id, "agent-to-user", { contextKey: id });
    }
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(original + "/chat/completions"));
  });

  it("does not forward to a service after the session closes while the primary is in flight", async () => {
    const values = settings();
    const scope = createTranslationScope();
    scope.record("live", "translate-codex");
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      scope.close("live");
      return new Response("", { status: 429 });
    });
    const tr = createTranslator({ loadConfig: async () => values, fetchFn, providerFor: scope.providerFor });
    await expect(tr.translate("Try once", "agent-to-user", { contextKey: "live" })).rejects.toThrow("settings changed");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("never sends a summary to a service removed during a failed compaction request", async () => {
    let now = 1000;
    const values = { ...settings(), translationContextIdleMinutes: 1, translationContextMaxChars: 5 };
    const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      values.fallbackEndpoints = [];
      return new Response("", { status: 429 });
    }).mockResolvedValueOnce(translated());
    const context = createTranslationContextManager({
      loadConfig: async () => values, fetchFn, now: () => now, sweepIntervalMs: 0,
    });
    context.record("session", "user-to-agent", "hello", "你好", "translate-codex");
    now += 61_000;
    await context.sweep();
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([original + "/chat/completions"]);
  });

  it.each([...TRANSLATE_PROVIDER_IDS, "native"])("uses the recorded %s owner for compaction", async provider => {
    let now = 500;
    const values = { ...settings(), translationContextIdleMinutes: 1, translationContextMaxChars: 5, primaryPosition: 1 };
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => translated());
    const loadConfig = async () => values;
    const context = createTranslationContextManager({ loadConfig, fetchFn, now: () => now, sweepIntervalMs: 0 });
    const tr = createTranslator({ loadConfig, fetchFn, context, providerFor: () => provider });
    await tr.translate("A long sentence", "agent-to-user", { contextKey: "inner" });
    now += 61000;
    await context.sweep();
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(
      Array(2).fill((provider === "native" ? original : extra) + "/chat/completions"));
  });
});

it("does not resend a refused stream to an endpoint after it was removed", async () => {
  const values = { ...settings(), primaryPosition: 1 };
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    values.fallbackEndpoints = [];
    return new Response("stream not supported", { status: 400 });
  }).mockResolvedValueOnce(translated());
  const tr = createTranslator({ loadConfig: async () => values, fetchFn, providerFor: () => "translate-acp" });
  await expect(tr.translateStream("Review", "agent-to-user", () => {})).resolves.toBe("translated");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([extra, original].map(s => s + "/chat/completions"));
});
