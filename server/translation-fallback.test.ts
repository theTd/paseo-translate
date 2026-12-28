import { expect, it, vi } from "vitest";
import { GOOGLE_NMT_URL, isSecureEndpointUrl, translateSettings, unwrapTranslationInput } from "../shared/translate";
import { classifyTranslationError, routeExhausted } from "../shared/translation-retry";
import { completeStreamFirst, isTranslationCanceled } from "./llm-client";
import { createTranslationClient } from "./translation-fallback";
import { createTranslator } from "./translate";
import { createHttpTranslationBackend } from "./translation-backend";
import { createTranslationContextManager } from "./translation-context";

const primary = {
  baseUrl: "https://primary.example/v1", apiKey: "first", model: "model-a",
  protocol: "responses" as const, fastMode: true,
  reasoningEffort: "none" as const,
};
const backup = {
  baseUrl: "https://backup.example/v1beta/openai", apiKey: "second", model: "model-b",
  protocol: "chat-completions" as const,
};
const ok = () => Response.json({ choices: [{ message: { content: "translated" } }] });
const messages = [{ role: "user" as const, content: "source" }];

it.each([402, 408, 429, 500, 503, 504, 400])("routes HTTP %i once with independent credentials", async status => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: "insufficient_quota" } }, { status }))
    .mockResolvedValueOnce(ok());
  const client = createTranslationClient([primary, backup], { timeoutMs: 3000, promptCacheKey: "session", fetchFn });
  expect(await client.complete(messages)).toBe("translated");
  expect(fetchFn).toHaveBeenCalledTimes(2);
  const [url, init] = fetchFn.mock.calls[1]!;
  expect(url).toBe(backup.baseUrl + "/chat/completions");
  expect(init?.headers).toMatchObject({ authorization: "Bearer second" });
  expect(JSON.parse(String(init?.body))).toEqual({ messages, model: backup.model, stream: false });
});

it.each([400, 401, 403, 404, 405, 413, 422])("does not forward a permanent HTTP %i error", async status => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status }));
  await expect(createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn }).complete(messages)).rejects.toThrow("HTTP");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it.each([400, 401, 403, 404, 405, 422])("treats a final HTTP %i as exhaustion only after a failed first service", async status => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response("private", { status }));
  const client = createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn });
  const error = await completeStreamFirst(client, messages).catch(error => error);
  expect(routeExhausted(error)).toBe(true);
  expect(classifyTranslationError(error)).toBe("retryable");
  expect(String(error)).not.toContain("private");
  expect(fetchFn).toHaveBeenCalledTimes(2);

  fetchFn.mockClear().mockResolvedValueOnce(new Response("", { status }));
  const denial = await client.complete(messages).catch(error => error);
  expect(routeExhausted(denial)).toBe(false);
  expect(classifyTranslationError(denial)).toBe("fatal");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("keeps translated Google rows when its final chunk is denied after a primary failure", async () => {
  const google = { protocol: "google-nmt" as const, baseUrl: GOOGLE_NMT_URL, apiKey: "test", model: "nmt" };
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockImplementationOnce(async (_, init) => {
      const { q } = JSON.parse(String(init?.body));
      return Response.json({ data: { translations: q.map(() => ({ translatedText: "完成" })) } });
    })
    .mockResolvedValueOnce(new Response("", { status: 403 }));
  const accept = vi.fn();
  const client = createTranslationClient([primary, google], { timeoutMs: 3000, fetchFn });
  await client.complete(messages, { translationSource: {
    pair: { source: "en", target: "zh-CN" },
    texts: ["Done", Array(128).fill("Next").join("\n")],
    batch: { messages: () => messages, accept },
  } });
  expect(fetchFn).toHaveBeenCalledTimes(3);
  const [success, error] = accept.mock.calls[0][0];
  expect(success).toBe("完成");
  expect(routeExhausted(error)).toBe(true);
  expect(classifyTranslationError(error)).toBe("retryable");
});

it("respects priority through network failures and stops at the first success", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(ok());
  const client = createTranslationClient([primary, backup, { ...backup, baseUrl: "https://third.example" }, backup], { timeoutMs: 3000, fetchFn });
  expect(await completeStreamFirst(client, messages)).toBe("translated");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
    primary.baseUrl + "/responses", backup.baseUrl + "/chat/completions", "https://third.example/chat/completions",
  ]);
});

it("reserves time for a backup if the primary hangs", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout")))))
    .mockResolvedValueOnce(ok());
  expect(await createTranslationClient([primary, backup], { timeoutMs: 200, fetchFn }).complete(messages))
    .toBe("translated");
});

it("never retries a canceled call", async () => {
  const controller = new AbortController();
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
    controller.abort();
    throw new Error("canceled");
  });
  const client = createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn });
  expect(await completeStreamFirst(client, messages, undefined, { signal: controller.signal }).catch(isTranslationCanceled)).toBe(true);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("does not replay an interrupted stream after delivering output", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(
    'data: {"type":"response.output_text.delta","delta":"hello"}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  const client = createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn });
  const delta = vi.fn(() => { throw new Error("consumer failed"); });
  await expect(completeStreamFirst(client, messages, delta)).rejects.toThrow("stream interrupted");
  expect(delta).toHaveBeenCalledWith("hello");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("does not repeat an exhausted HTTP chain through the session backend or the renderer", async () => {
  const loadConfig = async () => translateSettings.schema.parse({
    endpoints: [primary, backup],
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: true,
  });
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response("secret", { status: 503 }));
  const translator = createTranslator({
    loadConfig, fetchFn, providerFor: key => key === "claude" ? "translate-claude" : undefined,
    context: createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 }),
    backendFactory: { create: createHttpTranslationBackend },
  });
  const error = await translator.translateStream("hello world", "agent-to-user", () => {}, { contextKey: "claude" })
    .catch((err: Error) => err);
  expect(routeExhausted(error)).toBe(true);
  expect(classifyTranslationError(error)).toBe("retryable");
  expect(String(error)).not.toContain("secret");
  expect(fetchFn).toHaveBeenCalledTimes(2);
  fetchFn.mockClear();
  await expect(translator.translate("你好", "user-to-agent", { contextKey: "other" })).rejects.toThrow("503");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("distinguishes saved LAN URLs from new secure endpoint destinations", () => {
  expect(isSecureEndpointUrl("http://remote.example")).toBe(false);
  expect(isSecureEndpointUrl("http://127.0.0.1:8080")).toBe(true);
});

it.each(["https://user:pass@host", "https://host?key=value", "https://host/#secret"])(
  "rejects unsafe service URLs: %s", baseUrl => {
    expect(translateSettings.schema.safeParse({ endpoints: [{ ...backup, baseUrl }] }).success).toBe(false);
  },
);

it("checks the host provider for historical sessions after reload", async () => {
  const { createTranslationScope } = await import("./translation-scope");
  const scope = createTranslationScope();
  const context = { paseo: { agents: { ref: (id: string) => ({
    refresh: async () => {
      if (id === "unknown") throw new Error("offline");
      return { agent: { provider: id === "history" ? "translate-claude" : "translate-codex" } };
    },
  }) } } } as unknown as Parameters<typeof scope.resolve>[1];
  for (const id of ["history", "other", "unknown"]) await scope.resolve(id, context);
  expect(scope.providerFor("history")).toBe("translate-claude");
  expect(scope.providerFor("other")).toBe("translate-codex");
  expect(scope.providerFor("unknown")).toBe(undefined);
});

it.each(["disconnect", "stall"])("keeps a backup available before the first translated token: %s", async mode => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'));
        if (mode === "disconnect") controller.error(new TypeError("terminated"));
        else init?.signal?.addEventListener("abort", () => controller.error(new DOMException("timeout", "AbortError")));
      },
    }) as unknown as ConstructorParameters<typeof Response>[0], { headers: { "content-type": "text/event-stream" } },
  )).mockResolvedValueOnce(ok());
  const client = createTranslationClient([primary, backup], { timeoutMs: 500, fetchFn });
  expect(await completeStreamFirst(client, messages)).toBe("translated");
  expect(fetchFn.mock.calls[1]?.[0]).toBe(backup.baseUrl + "/chat/completions");
});

it("compacts Claude context through the backup when primary quota runs out", async () => {
  const settings = translateSettings.schema.parse({ endpoints: [primary, backup],
    translationContextEnabled: true });
  let now = 1000;
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 429 })).mockResolvedValueOnce(ok());
  const context = createTranslationContextManager({
    loadConfig: async () => ({ ...settings, translationContextIdleMinutes: 1, translationContextMaxChars: 5 }),
    fetchFn, now: () => now, sweepIntervalMs: 0,
  });
  context.record("claude", "user-to-agent", "hello", "你好", "translate-claude");
  now += 61000;
  await context.sweep();
  expect(fetchFn.mock.calls[1]?.[0]).toBe(backup.baseUrl + "/chat/completions");
  expect(context.snapshot("claude", "user-to-agent", { hardCapChars: 100 }).memory).toBe("translated");
});

it("preserves completed translations and the prompt cache epoch after adding or moving backups", async () => {
  const { createTranslationSessionManager } = await import("./translation-session");
  const sessionManager = createTranslationSessionManager();
  const settings = translateSettings.schema.parse({ endpoints: [primary],
    translationContextEnabled: true, agentLanguage: "en", userLanguage: "zh-CN" });
  const loadConfig = async () => settings;
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }] }));
  const translator = createTranslator({ loadConfig, fetchFn, sessionManager, providerFor: () => "translate-claude",
    context: createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 }) });
  const request = () => translator.translate("review this", "agent-to-user", { contextKey: "agent" });
  expect(await request()).toBe("done");
  const epoch = sessionManager.getOrCreate("agent").cacheEpoch;
  settings.endpoints.push(backup, { ...backup, model: "another" });
  expect(await request()).toBe("done");
  settings.endpoints.splice(1, 2, settings.endpoints[2], settings.endpoints[1]);
  expect(await request()).toBe("done");
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(sessionManager.getOrCreate("agent").cacheEpoch).toBe(epoch);
});

it("keeps a live session authorized after more than 512 other agents", async () => {
  const { createTranslationScope } = await import("./translation-scope");
  const scope = createTranslationScope();
  scope.record("live", "translate-claude");
  for (let i = 0; i < 550; i++) scope.record(String(i), "translate-claude");
  expect(scope.providerFor("live")).toBe("translate-claude");
  scope.close("live");
  expect(scope.providerFor("live")).toBe(undefined);
});

it("switches after a buffered partial but never commits a failed stream", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(
    'data: {"type":"response.output_text.delta","delta":"partial"}\n\ndata: {"type":"response.failed","response":{"error":{"code":"insufficient_quota"}}}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  )).mockResolvedValueOnce(ok());
  const client = createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn });
  expect(await completeStreamFirst(client, messages, undefined, { buffered: true })).toBe("translated");
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it("does not replay malformed JSON through a second pass", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
  const error = await completeStreamFirst(createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn }), messages)
    .catch((err: Error) => err);
  expect(classifyTranslationError(error)).toBe("fatal");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("does not cut a healthy primary's timeout when four backups are configured", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_, init) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
      setTimeout(() => resolve(Response.json({ output: [{ type: "message",
        content: [{ type: "output_text", text: "slow success" }] }] })), 2500);
    }));
    const client = createTranslationClient([primary, ...Array(4).fill(backup)], { timeoutMs: 3000, fetchFn });
    const result = client.complete(messages);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await result).toBe("slow success");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("never joins another provider's in-flight fallback route when context is off", async () => {
  const { createTranslationInflightRegistry } = await import("./translation-inflight");
  const inflight = createTranslationInflightRegistry();
  const loadConfig = async () => translateSettings.schema.parse({
    endpoints: [primary, backup],
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: false,
  });
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async url =>
    String(url).includes("backup.example") ? ok() : new Response("", { status: 429 }));
  const tr = createTranslator({ inflight, loadConfig, fetchFn, providerFor: key => key === "claude" ? "translate-claude" : undefined });
  const [a,b] = await Promise.allSettled(["claude","other"].map(contextKey =>
    tr.translate("hello there", "agent-to-user", { contextKey })));
  expect(a.status).toBe("fulfilled");
  expect(b.status).toBe("rejected");
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

it("reuses cached fallback translations after renaming or changing only trailing slashes", async () => {
  const settings = translateSettings.schema.parse({ endpoints: [backup, { ...primary, baseUrl: primary.baseUrl + "/" }],
    translationContextEnabled: false, userLanguage: "zh-CN", agentLanguage: "en" });
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => ok());
  const tr = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-claude" });
  const request = () => tr.translate("Read this", "agent-to-user", { contextKey: "agent" });
  await request();
  settings.endpoints[1].baseUrl = primary.baseUrl;
  settings.endpoints[0] = { ...backup, name: "Docs", baseUrl: backup.baseUrl + "///" };
  expect(await request()).toBe("translated");
  expect(fetchFn).toHaveBeenCalledTimes(1);
  settings.endpoints[0].baseUrl = backup.baseUrl + "/other";
  await request();
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(fetchFn.mock.calls[1][0]).toBe(backup.baseUrl + "/other/chat/completions");
});

it("uses every service's own options and only sends the session hint to the first", async () => {
  const selected = { ...backup, fastMode: true, reasoningEffort: "low" as const };
  const services = [{ ...primary, fastMode: false }, selected];
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(ok());
  const onSuccess = vi.fn();
  const client = createTranslationClient(services, { timeoutMs: 2000, promptCacheKey: "private", fetchFn, onSuccess });
  expect(await client.complete(messages)).toBe("translated");
  expect(onSuccess).toHaveBeenCalledExactlyOnceWith(selected);
  const [a, b] = fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(a).toMatchObject({ prompt_cache_key: "private", reasoning: { effort: "none" } });
  expect(a).not.toHaveProperty("service_tier");
  expect(b).toEqual({ model: selected.model, messages, stream: false, reasoning_effort: "low", service_tier: "fast" });
});

it.each([{ fastMode: false }, { reasoningEffort: "high" as const }, { apiKey: "replacement" }])(
  "rechecks first service settings before retrying a refused stream after %j", async patch => {
    const current = translateSettings.schema.parse({ endpoints: [primary, backup] });
    const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      Object.assign(current.endpoints[0], patch);
      return new Response("stream not supported", { status: 400 });
    }).mockResolvedValueOnce(ok());
    const client = createTranslationClient(current.endpoints, {
      timeoutMs: 2000, fetchFn, currentSettings: async () => current,
    });
    expect(await completeStreamFirst(client, messages)).toBe("translated");
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      primary.baseUrl + "/responses", backup.baseUrl + "/chat/completions",
    ]);
  });

it("does not broaden the authentication policy after skipping a revoked first service", async () => {
  const other = { ...backup, baseUrl: "https://third.example" };
  const current = translateSettings.schema.parse({ endpoints: [backup, other] });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 401 }));
  const client = createTranslationClient([primary, backup, other], {
    timeoutMs: 2000, fetchFn, currentSettings: async () => current,
  });
  await expect(client.complete(messages)).rejects.toThrow("HTTP 401");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([backup.baseUrl + "/chat/completions"]);
});

it("records the single LLM producer in both completion paths and accepts clean EOF", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(ok()).mockResolvedValueOnce(new Response(
    'data: {"choices":[{"delta":{"content":"streamed"}}]}\n\n',
    { headers: { "content-type": "text/event-stream" } },
  ));
  const onSuccess = vi.fn();
  const client = createTranslationClient([backup], { timeoutMs: 1000, fetchFn, onSuccess });
  expect(await client.complete(messages)).toBe("translated");
  expect(await client.stream(messages, vi.fn())).toBe("streamed");
  expect(onSuccess.mock.calls).toEqual([[backup], [backup]]);
});

it("does not contact a sole service revoked before a queued call starts", async () => {
  const current = translateSettings.schema.parse({ endpoints: [backup] });
  const fetchFn = vi.fn<typeof fetch>();
  const client = createTranslationClient(current.endpoints, {
    timeoutMs: 1000, fetchFn, currentSettings: async () => current,
  });
  current.endpoints[0].apiKey = "replacement";
  await expect(client.complete(messages)).rejects.toThrow("settings changed");
  expect(fetchFn).not.toHaveBeenCalled();
});

it("retries only damaged Google rows as one tagged pack and caches by producer", async () => {
  const google = { protocol: "google-nmt", baseUrl: GOOGLE_NMT_URL, apiKey: "test", model: "nmt" };
  const settings = translateSettings.schema.parse({
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: false, endpoints: [google, backup],
  });
  const texts = ["run `a`", "done", "run `b`", "run `c`"];
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: {
      translations: ["lost", "完成", "lost", "lost"].map(translatedText => ({ translatedText })),
    } }))
    .mockImplementation(async (_, init) => {
      const content = unwrapTranslationInput(JSON.parse(String(init?.body)).messages.at(-1).content).replaceAll("run ", "执行 ");
      return Response.json({ choices: [{ message: { content } }] });
    });
  const translator = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-claude" });
  expect(await translator.translateMany(texts, "agent-to-user")).toEqual(["执行 `a`", "完成", "执行 `b`", "执行 `c`"]);
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(String(fetchFn.mock.calls[1][1]?.body)).not.toContain("done");
  settings.endpoints = [backup];
  expect(await translator.getCachedTranslation("done", "agent-to-user")).toBeUndefined();
  expect(await translator.getCachedTranslation("run `c`", "agent-to-user")).toBe("执行 `c`");
});

it("maps a Google backup's remaining miss to the original message", async () => {
  const google = { protocol: "google-nmt", baseUrl: GOOGLE_NMT_URL, apiKey: "test", model: "nmt" };
  const model = "projects/demo-project/locations/us-central1/models/general/translation-llm";
  const settings = translateSettings.schema.parse({
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: false,
    endpoints: [google, { ...google, model }, backup],
  });
  const reply = (...texts: string[]) => Response.json({
    data: { translations: texts.map(translatedText => ({ translatedText })) },
  });
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(reply("完成", "", ""))
    .mockResolvedValueOnce(reply("第二", ""))
    .mockResolvedValueOnce(ok());
  const translator = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-claude" });
  expect(await translator.translateMany(["done", "second", "third"], "agent-to-user")).toEqual(["完成", "第二", "translated"]);
  expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body)).q).toEqual(["second", "third"]);
  expect(unwrapTranslationInput(JSON.parse(String(fetchFn.mock.calls[2][1]?.body)).messages.at(-1).content)).toBe("third");
});

it("keeps quota and local limit errors separate even when every Google row fails", async () => {
  const google = { protocol: "google-nmt" as const, baseUrl: GOOGLE_NMT_URL, apiKey: "test", model: "nmt" };
  const accept = vi.fn();
  const client = createTranslationClient([google], {
    timeoutMs: 1000, fetchFn: async () => new Response("", { status: 429 }),
    source: { texts: ["hello", "文".repeat(32000)], pair: { source: "en", target: "zh-CN" },
      batch: { messages: () => [], accept } },
  });
  await client.complete(messages);
  expect(accept.mock.calls[0][0].map((row: Error) => row.message)).toEqual([
    expect.stringContaining("429"), expect.stringContaining("request limit"),
  ]);
});

it("recovers missing subset tags at the responding backup without replaying earlier services", async () => {
  const google = { protocol: "google-nmt", baseUrl: GOOGLE_NMT_URL, apiKey: "test", model: "nmt" };
  const settings = translateSettings.schema.parse({
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: false,
    endpoints: [google, primary, backup],
  });
  const chat = (content: string) => Response.json({ choices: [{ message: { content } }] });
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: {
      translations: ["", "完成", ""].map(translatedText => ({ translatedText })),
    } }))
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(chat("no tags"))
    .mockResolvedValueOnce(chat("第一"))
    .mockResolvedValueOnce(chat("第三"));
  const translator = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-claude" });
  const texts = ["first", "done", "third"];
  expect(await translator.translateMany(texts, "agent-to-user")).toEqual(["第一", "完成", "第三"]);
  const url = backup.baseUrl + "/chat/completions";
  expect(fetchFn.mock.calls.map(([u]) => u)).toEqual([GOOGLE_NMT_URL, primary.baseUrl + "/responses", url, url, url]);
  expect(fetchFn.mock.calls.slice(3).map(([, init]) =>
    unwrapTranslationInput(JSON.parse(String(init?.body)).messages.at(-1).content))).toEqual(["first", "third"]);
  settings.endpoints = [backup];
  expect(await Promise.all(texts.map(text => translator.getCachedTranslation(text, "agent-to-user"))))
    .toEqual(["第一", undefined, "第三"]);
});

it.each([405, 422])("continues past a backup-only HTTP %i refusal", async status => {
  const third = { ...backup, baseUrl: "https://third.example/v1" };
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response("", { status }))
    .mockResolvedValueOnce(ok());
  const client = createTranslationClient([primary, backup, third], { timeoutMs: 3000, fetchFn });
  expect(await client.complete(messages)).toBe("translated");
  expect(fetchFn.mock.calls[2][0]).toBe(third.baseUrl + "/chat/completions");
});

it("retries an untagged backup pack without timing out the primary again", async () => {
  const settings = translateSettings.schema.parse({
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: false, endpoints: [primary, backup],
  });
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    if (String(url).startsWith(primary.baseUrl)) return new Response("", { status: 408 });
    const input = unwrapTranslationInput(JSON.parse(String(init?.body)).messages.at(-1).content);
    const content = input.includes("<ti n=") ? "no tags" : "译文 " + input;
    return Response.json({ choices: [{ message: { content } }] });
  });
  const translator = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-claude" });
  const texts = ["first", "second"];
  expect(await translator.translateMany(texts, "agent-to-user")).toEqual(["译文 first", "译文 second"]);
  const url = backup.baseUrl + "/chat/completions";
  expect(fetchFn.mock.calls.map(([u]) => u)).toEqual([primary.baseUrl + "/responses", url, url, url]);
  settings.endpoints = [backup];
  expect(await translator.getCachedTranslation("first", "agent-to-user")).toBe("译文 first");
});

it("does not refresh the pack deadline for untagged backup recovery", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 408 }))
      .mockResolvedValueOnce(ok())
      .mockImplementationOnce(async () => {
        now.mockReturnValue(1101);
        return ok();
      });
    const accept = vi.fn();
    const client = createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn });
    await client.complete(messages, {
      deadline: 1100,
      translationSource: {
        texts: ["first", "second"], pair: { source: "en", target: "zh-CN" },
        batch: { nonce: "test", messages: () => messages, accept },
      },
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(accept.mock.calls[0][0][0]).toBe("translated");
    expect(routeExhausted(accept.mock.calls[0][0][1])).toBe(true);
  } finally {
    now.mockRestore();
  }
});

it.each([primary, backup, { protocol: "google-nmt" as const, model: "nmt", baseUrl: GOOGLE_NMT_URL }])(
  "blocks a malformed saved $protocol key before sending text or advancing to another service", async service => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response("", { status: 503 }));
    const { endpoints } = translateSettings.schema.parse({ endpoints: [{ ...service, apiKey: "private\nkey" }, backup] });
    const client = createTranslationClient(endpoints, {
      timeoutMs: 3000, fetchFn, source: { texts: ["Translate this."], pair: { source: "en", target: "ja" } },
    });
    const error = await completeStreamFirst(client, messages).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).not.toContain("private");
    expect(classifyTranslationError(error)).toBe("fatal");
    expect(fetchFn).not.toHaveBeenCalled();
  });
