import { describe, expect, it, vi } from "vitest";
import { TRANSLATE_PROVIDER_IDS, translateSettings } from "../shared/translate";
import { createTranslationInflightRegistry } from "./translation-inflight";
import { createTranslationScope } from "./translation-scope";
import { createTranslationContextManager } from "./translation-context";
import { createTranslateStreamManager, createTranslator } from "./translate";

const original = "https://original.example/v1";
const extra = "https://extra.example/v1";

function settings() {
  return translateSettings.schema.parse({
    endpoints: [
      { baseUrl: original, apiKey: "", model: "base", protocol: "chat-completions" },
      { baseUrl: extra, apiKey: "extra-key", model: "other", protocol: "chat-completions" },
    ],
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

    values.endpoints.reverse();
    fetchFn.mockClear();
    expect(await prompt.translate("修复问题", "user-to-agent", input)).toBe("translated");
    expect(await display.translate("Fix it", "agent-to-user", reply)).toBe("translated");
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(extra + "/chat/completions"));
  });

  it("skips a paused primary for Translate without promoting a backup for native agents", async () => {
    const values = settings();
    values.endpoints[0].enabled = false;
    const scope = createTranslationScope();
    scope.record("live", "translate-claude");
    scope.record("native", "claude");
    const fetchFn = vi.fn<typeof fetch>(async () => translated());
    const tr = createTranslator({ loadConfig: async () => translateSettings.schema.parse(values), fetchFn, providerFor: scope.providerFor });

    await expect(tr.translate("First", "agent-to-user", { contextKey: "live" })).resolves.toBe("translated");
    await expect(tr.translate("Private", "agent-to-user", { contextKey: "native" })).rejects.toThrow(/No translation service|paused/i);
    values.endpoints[0].enabled = true;
    await expect(tr.translate("Next", "agent-to-user", { contextKey: "live" })).resolves.toBe("translated");
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([extra, original].map(s => s + "/chat/completions"));
  });

  it("does not contact a backup paused while the primary was in flight", async () => {
    const values = settings();
    const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      values.endpoints[1].enabled = false;
      return new Response("", { status: 429 });
    }).mockResolvedValueOnce(translated());
    const tr = createTranslator({ loadConfig: async () => values, fetchFn, providerFor: () => "translate-codex" });
    await expect(tr.translate("Try once", "agent-to-user")).rejects.toThrow("settings changed");
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([original + "/chat/completions"]);
  });

  it("never selects additional services for native, unverified or closed agents", async () => {
    const scope = createTranslationScope();
    scope.record("native", "codex");
    scope.record("closed", "translate-claude");
    scope.close("closed");
    const values = settings();
    values.endpoints.reverse();
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => translated());
    const tr = createTranslator({ providerFor: scope.providerFor, loadConfig: async () => values, fetchFn });
    for (const id of ["native", "closed", "unknown"]) {
      await tr.translate("Reply " + id, "agent-to-user", { contextKey: id });
    }
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(Array(3).fill(extra + "/chat/completions"));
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
      values.endpoints.pop();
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
    const values = { ...settings(), translationContextIdleMinutes: 1, translationContextMaxChars: 5 };
    values.endpoints.reverse();
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => translated());
    const loadConfig = async () => values;
    const context = createTranslationContextManager({ loadConfig, fetchFn, now: () => now, sweepIntervalMs: 0 });
    const tr = createTranslator({ loadConfig, fetchFn, context, providerFor: () => provider });
    await tr.translate("A long sentence", "agent-to-user", { contextKey: "inner" });
    now += 61000;
    await context.sweep();
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual(
      Array(2).fill(extra + "/chat/completions"));
  });
});

it("does not resend a refused stream to an endpoint after it was removed", async () => {
  const values = settings();
  values.endpoints.reverse();
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    values.endpoints.shift();
    return new Response("stream not supported", { status: 400 });
  }).mockResolvedValueOnce(translated());
  const tr = createTranslator({ loadConfig: async () => values, fetchFn, providerFor: () => "translate-acp" });
  await expect(tr.translateStream("Review", "agent-to-user", () => {})).resolves.toBe("translated");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([extra, original].map(s => s + "/chat/completions"));
});

it.each([{ userLanguage: "fr" }, { agentLanguage: "de" }, { translateResponses: false }, { translationContextEnabled: false }, { translationExtraRules: "Updated" }])(
  "does not retry a pending translation after translation settings change %o", async change => {
    let current = settings();
    const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      current = { ...current, ...change };
      return new Response("", { status: 429 });
    }).mockResolvedValueOnce(translated());
    const loadConfig = async () => current;
    const context = createTranslationContextManager({ loadConfig, fetchFn, sweepIntervalMs: 0 });
    const tr = createTranslator({ loadConfig, fetchFn, context, providerFor: () => "translate-claude" });
    await expect(tr.translate("First attempt", "agent-to-user", { contextKey: "live" })).rejects.toThrow("settings changed");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

it("shares a pending host lookup per agent, then retries a failed lookup", async () => {
  const scope = createTranslationScope();
  const refresh = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ agent: { provider: "translate-codex" } });
  const context = { paseo: { agents: { ref: () => ({ refresh }) } } } as unknown as Parameters<typeof scope.resolve>[1];
  await Promise.all(["a", "a", "b"].map(id => scope.resolve(id, context)));
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(scope.providerFor("a")).toBeUndefined();
  expect(scope.providerFor("b")).toBe("translate-codex");
  await scope.resolve("a", context);
  expect(scope.providerFor("a")).toBe("translate-codex");
});

it("ignores a historical lookup superseded by a live session that has since closed", async () => {
  const scope = createTranslationScope();
  const refresh = async () => ({ agent: { provider: "translate-claude" } });
  const context = { paseo: { agents: { ref: () => ({ refresh }) } } } as unknown as Parameters<typeof scope.resolve>[1];
  const lookup = scope.resolve("a", context);
  scope.record("a", "claude");
  scope.close("a");
  await lookup;
  expect(scope.providerFor("a")).toBeUndefined();
});

it("revokes history-only access on close before a pending call can use a backup", async () => {
  const scope = createTranslationScope();
  const refresh = async () => ({ agent: { provider: "translate-claude" } });
  await scope.resolve("past", { paseo: { agents: { ref: () => ({ refresh }) } } } as unknown as Parameters<typeof scope.resolve>[1]);
  expect(scope.providerFor("past")).toBe("translate-claude");
  const fetchFn = vi.fn<typeof fetch>(async () => {
    scope.close("past");
    return new Response("", { status: 503 });
  });
  const tr = createTranslator({ loadConfig: async () => settings(), fetchFn, providerFor: scope.providerFor });
  await expect(tr.translate("Recall", "agent-to-user", { contextKey: "past" })).rejects.toThrow("settings changed");
  expect(fetchFn).toHaveBeenCalledOnce();
});

it("keeps an older route revoked when a new RPC resolves the same agent after close", async () => {
  const scope = createTranslationScope();
  scope.record("live", "translate-codex");
  const refresh = async () => ({ agent: { provider: "translate-codex" } });
  const context = { paseo: { agents: { ref: () => ({ refresh }) } } } as unknown as Parameters<typeof scope.resolve>[1];
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    scope.close("live");
    await scope.resolve("live", context);
    return new Response("", { status: 503 });
  }).mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(translated());
  const tr = createTranslator({ ...scope, loadConfig: async () => settings(), fetchFn });
  const request = () => tr.translate("Review", "agent-to-user", { contextKey: "live" });
  await expect(request()).rejects.toThrow("settings changed");
  expect(fetchFn).toHaveBeenCalledOnce();
  await expect(request()).resolves.toBe("translated");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([original, original, extra].map(s => s + "/chat/completions"));
});

it("separates display jobs queued before and after a session reopens", async () => {
  vi.useFakeTimers();
  try {
    const scope = createTranslationScope();
    const fetchFn = vi.fn<typeof fetch>(async () => translated());
    const manager = createTranslateStreamManager({ ...scope, loadConfig: async () => settings(), fetchFn }, { coalesceDelayMs: 10 });
    const start = () => manager.start({ text: "Review", direction: "agent-to-user", sessionKey: "live" });
    scope.record("live", "translate-codex");
    const before = await start();
    scope.close("live");
    scope.record("live", "translate-codex");
    const after = await start();
    await vi.advanceTimersByTimeAsync(11);
    await expect(manager.poll(before)).rejects.toThrow("settings changed");
    await expect(manager.poll(after)).resolves.toEqual({ text: "translated", done: true });
    expect(fetchFn).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("shares context-free prompt and display work across same-provider promotion", async () => {
  const scope = createTranslationScope();
  const refresh = async () => ({ agent: { provider: "translate-codex" } });
  await scope.resolve("agent", { paseo: { agents: { ref: () => ({ refresh }) } } } as unknown as Parameters<typeof scope.resolve>[1]);
  const values = { ...settings(), translationContextEnabled: false };
  const inflight = createTranslationInflightRegistry();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetchFn = vi.fn<typeof fetch>(async () => {
    await gate;
    return translated();
  });
  const deps = { ...scope, loadConfig: async () => values, fetchFn, inflight };
  const display = createTranslator(deps);
  const prompt = createTranslator({ ...deps, providerFor: () => "translate-codex" });
  const options = { contextKey: "agent" };
  const first = display.translate("检查文件", "user-to-agent", options);
  await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  scope.record("agent", "translate-codex");
  scope.record("agent", "translate-codex");
  const second = prompt.translate("检查文件", "user-to-agent", { ...options, priority: true });
  release();
  await expect(Promise.all([first, second])).resolves.toEqual(["translated", "translated"]);
  expect(fetchFn).toHaveBeenCalledOnce();
});

it("revokes a pending route when the host changes provider without closing first", async () => {
  const scope = createTranslationScope();
  scope.record("live", "translate-codex");
  const fetchFn = vi.fn<typeof fetch>(async () => {
    scope.record("live", "translate-claude");
    return new Response("", { status: 503 });
  });
  const tr = createTranslator({ ...scope, loadConfig: async () => settings(), fetchFn });
  await expect(tr.translate("Review", "agent-to-user", { contextKey: "live" })).rejects.toThrow("settings changed");
  expect(fetchFn).toHaveBeenCalledOnce();
});

it("keeps the original settings positions in errors after pausing the primary", async () => {
  const values = settings();
  values.endpoints[0].enabled = false;
  const fetchFn = vi.fn<typeof fetch>(async () => new Response("", { status: 401 }));
  const tr = createTranslator({ loadConfig: async () => values, fetchFn, providerFor: () => "translate-codex" });
  await expect(tr.translate("Test", "agent-to-user")).rejects.toThrow("#2 chat-completions: HTTP 401");
  values.endpoints[1].enabled = false;
  await expect(tr.translate("新问题", "user-to-agent")).rejects.toThrow("All translation services are paused");
  await expect(tr.translate("Already English", "user-to-agent")).resolves.toBe("Already English");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});
