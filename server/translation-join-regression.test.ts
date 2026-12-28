import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { resolveLanguagePair, resolveTranslationSystemPrompt, translateSettings } from "../shared/translate";
import { createTranslator } from "./translate";
import { createMemoryTranslationCacheStore } from "./translation-cache-store";
import { createTranslationContextManager } from "./translation-context";
import { createTranslationInflightRegistry } from "./translation-inflight";

const primary = { baseUrl: "https://a.example/v1", model: "a", protocol: "chat-completions" as const, apiKey: "old-key" };
const backup = { ...primary, baseUrl: "https://b.example/v1", model: "b", apiKey: "backup-key" };
const config = (endpoints = [primary]) => translateSettings.schema.parse({
  endpoints, userLanguage: "en", agentLanguage: "de", translationContextEnabled: false,
});
const answer = (content: string) => Response.json({ choices: [{ message: { content } }] });
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it.each(["unary", "stream", "batch"])("restores a %s waiter's original across provider namespaces", async mode => {
  const hold = gate();
  const values = config();
  const inflight = createTranslationInflightRegistry();
  const join = vi.spyOn(inflight, "join");
  const fetchFn = vi.fn(async () => { await hold.wait; return answer("Hallo"); });
  const deps = { loadConfig: async () => values, cacheStore: createMemoryTranslationCacheStore(), inflight, fetchFn };
  const claude = createTranslator({ ...deps, providerFor: () => "translate-claude" });
  const codex = createTranslator({ ...deps, providerFor: () => "translate-codex" });
  const first = claude.translate("Hello", "user-to-agent");
  await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  join.mockClear();
  const next = mode === "batch" ? codex.translateMany(["Hello"], "user-to-agent").then(rows => rows[0])
    : mode === "stream" ? codex.translateStream("Hello", "user-to-agent", () => {})
    : codex.translate("Hello", "user-to-agent");
  await vi.waitFor(() => expect(join).toHaveBeenCalled());
  hold.release();
  await expect(Promise.all([first, next])).resolves.toEqual(["Hallo", "Hallo"]);
  expect(fetchFn).toHaveBeenCalledOnce();
  expect(claude.restoreOriginalFragment("Hallo")).toBe("Hello");
  expect(codex.restoreOriginalFragment("Hallo")).toBe("Hello");
});

it("does not make a removed backup's display available by replaying its transcript", async () => {
  let values = config([primary, backup]);
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(answer("Hallo"));
  const tr = createTranslator({ loadConfig: async () => values, providerFor: () => "translate-claude", fetchFn });
  const translated = await tr.translate("Hello", "user-to-agent");
  const fragments = [{ original: "Hello", translated }];
  await tr.rememberPromptDisplay(fragments);
  expect(await tr.restorePromptDisplay("Hello")).toBe("Hallo");
  values = config();
  expect(await tr.restorePromptDisplay("Hello")).toBeUndefined();
  await tr.rememberPromptDisplay(fragments, { fromTranscript: true });
  expect(await tr.restorePromptDisplay("Hello")).toBeUndefined();
  values = config([primary, backup]);
  expect(await tr.restorePromptDisplay("Hello")).toBe("Hallo");
});

it("never substitutes an unrelated ACP mirror for a revoked session display", async () => {
  let values = { ...config([primary, backup]), translationContextEnabled: true };
  const loadConfig = async () => values;
  const context = createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(answer("Hallo")).mockResolvedValueOnce(answer("Guten Tag"));
  const tr = createTranslator({ loadConfig, context, providerFor: () => "translate-acp", fetchFn });
  for (const contextKey of ["first", "second"]) {
    const translated = await tr.translate("Hello", "user-to-agent", { contextKey });
    await tr.rememberPromptDisplay([{ original: "Hello", translated }], { contextKey });
  }
  values = { ...values, endpoints: [primary] };
  expect(await tr.restorePromptDisplay("Hello", { contextKey: "first" })).toBeUndefined();
  expect(await tr.restorePromptDisplay("Hello", { contextKey: "unmapped" })).toBe("Guten Tag");
  context.dispose();
});

it("prefers the routed v1 display to a stale plain ACP mirror and never revives the latter", async () => {
  let values = config([primary, backup]);
  const pair = resolveLanguagePair(values, "user-to-agent");
  const key = "prompt-display:v1:" + JSON.stringify({
    direction: "user-to-agent", source: pair.source, target: pair.target,
    baseUrl: digest(primary.baseUrl), model: digest(primary.model), protocol: primary.protocol, effort: "default",
    prompt: digest(resolveTranslationSystemPrompt(values, pair)), text: digest("Hello"),
  });
  const cacheStore = createMemoryTranslationCacheStore();
  const prefix = "claude:backup:" + digest(JSON.stringify([backup.baseUrl, backup.model, backup.protocol])) + ":";
  cacheStore.set(key, "stale");
  cacheStore.set("routed:" + key, JSON.stringify({ providers: [prefix], display: "current" }));
  const tr = createTranslator({ loadConfig: async () => values, cacheStore, providerFor: () => "translate-acp" });
  values = config();
  await tr.rememberPromptDisplay([{ original: "Hello", translated: "current" }], { fromTranscript: true });
  expect(await tr.restorePromptDisplay("Hello")).toBeUndefined();
  values = config([primary, backup]);
  expect(await tr.restorePromptDisplay("Hello")).toBe("current");
  values = config();
  expect(await tr.restorePromptDisplay("Hello")).toBeUndefined();
});

it("does not join work authorized with a previous credential or persist key fingerprints", async () => {
  const hold = gate();
  let values = config();
  const cacheStore = createMemoryTranslationCacheStore();
  const writes = vi.spyOn(cacheStore, "set");
  const inflight = createTranslationInflightRegistry();
  const starts = vi.spyOn(inflight, "start");
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    await hold.wait;
    return answer("old");
  }).mockResolvedValueOnce(answer("fresh"));
  const tr = createTranslator({ loadConfig: async () => values, inflight, cacheStore, fetchFn });
  const first = tr.translate("Hello", "user-to-agent");
  await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  values = config([{ ...primary, apiKey: "new-key" }]);
  const second = tr.translate("Hello", "user-to-agent");
  try {
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2));
  } finally { hold.release(); }
  await expect(Promise.all([first, second])).resolves.toEqual(["old", "fresh"]);
  expect(fetchFn.mock.calls[1]?.[1]?.headers).toMatchObject({ authorization: "Bearer new-key" });
  for (const [identity] of starts.mock.calls) {
    const [, fingerprints] = JSON.parse(identity);
    for (const fingerprint of fingerprints) expect(JSON.stringify(writes.mock.calls)).not.toContain(fingerprint);
  }
  for (const key of ["old-key", "new-key"]) {
    expect(JSON.stringify(starts.mock.calls)).not.toContain(key);
    expect(JSON.stringify(writes.mock.calls)).not.toContain(key);
    expect(JSON.stringify(writes.mock.calls)).not.toContain(digest(key));
  }
});

it("does not invent a provider for an unverified transcript after cache eviction", async () => {
  const tr = createTranslator({ loadConfig: async () => config(), providerFor: () => "translate-claude" });
  await tr.rememberPromptDisplay([{ original: "Hello", translated: "Hallo" }], { fromTranscript: true });
  expect(await tr.restorePromptDisplay("Hello")).toBeUndefined();
});

it("shares unchanged ACP text across scopes without accepting an unverified translation", async () => {
  const loadConfig = async () => ({ ...config(), translationContextEnabled: true });
  const context = createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 });
  const fetchFn = vi.fn<typeof fetch>();
  const tr = createTranslator({ loadConfig, context, fetchFn, providerFor: () => "translate-acp" });
  await tr.rememberPromptDisplay([{ original: "Hello", translated: "Hello" }], { contextKey: "inner" });
  expect(await tr.restorePromptDisplay("Hello", { contextKey: "agent" })).toBe("Hello");
  expect(fetchFn).not.toHaveBeenCalled();
  context.dispose();
});
