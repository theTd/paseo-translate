import { expect, it, vi } from "vitest";
import { GOOGLE_NMT_URL, googleLanguagePair, translateSettings, translationLlmModel } from "../shared/translate";
import { translateGoogle } from "./google-nmt";
import { createTranslator } from "./translate";
import { createTranslationContextManager } from "./translation-context";
import { createMemoryTranslationCacheStore } from "./translation-cache-store";

const pair = { source: "en", target: "zh-CN" };
const llm = { baseUrl: "https://primary.example", apiKey: "primary", model: "m", protocol: "responses" as const };
const backup = { baseUrl: GOOGLE_NMT_URL, protocol: "google-nmt" as const, model: "nmt", apiKey: "google" };
const answer = (texts: string[]) => Response.json({ data: { translations: texts.map(translatedText => ({ translatedText })) } });
const run = (texts: string[], fetchFn: typeof fetch) =>
  translateGoogle({ texts, pair }, backup, Date.now() + 3000, undefined, fetchFn);

it("protects local literals, whitespace and fenced code, accepting reordered identifiers", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(answer(["在 __PT0_1__ 中运行 __PT0_0__"]));
  const text = "  - Run `npm test` in /repo  \r\n```ts\nconst value = false;\n```";
  expect(await run([text], fetchFn)).toEqual(["  - 在 /repo 中运行 `npm test`  \r\n```ts\nconst value = false;\n```"]);
  const [url, init] = fetchFn.mock.calls[0]!;
  expect(url).toBe(GOOGLE_NMT_URL);
  expect(init?.headers).toEqual({ "content-type": "application/json", "x-goog-api-key": "google" });
  expect(init?.redirect).toBe("manual");
  expect(JSON.parse(String(init?.body))).toEqual({ ...pair, q: ["Run __PT0_0__ in __PT0_1__"], format: "text", model: "nmt" });
});

it("round trips source tokens and preserves links", async () => {
  const text = "See __PT0_0__ and [test](https://example.com) --flag";
  expect(await run([text], async (_, init) => answer(JSON.parse(String(init?.body)).q))).toEqual([text]);
});

it.each(["missing", "__PT0_0__ __PT0_0__", "__PT0_0__ __PT0_2__", "", "extra\nline"])(
  "refuses damaged content %s", async value => {
    await expect(run(["Read `input`"], async () => answer([value]))).rejects.toThrow("structure");
  });

it("bounds chunks and fails the entire result if a later chunk is incomplete", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(async (_, init) => {
    const { q } = JSON.parse(String(init?.body));
    expect(q).toHaveLength(128);
    return answer(q);
  }).mockResolvedValueOnce(answer([]));
  await expect(run(Array(129).fill("short"), fetchFn)).rejects.toThrow("structure");
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it("enforces byte limits before any billable call", async () => {
  const fetchFn = vi.fn<typeof fetch>();
  await expect(run(["test", "文".repeat(32000)], fetchFn)).rejects.toThrow("limit");
  expect(fetchFn).not.toHaveBeenCalled();
});

it("keeps legacy aliases and accepts distinct language codes without a provider list", () => {
  expect(googleLanguagePair({ source: "English", target: "中文" })).toEqual(pair);
  expect(googleLanguagePair({ source: " zh_TW ", target: "pt-BR" })).toEqual({ source: "zh-TW", target: "pt-BR" });
  for (const [source, target] of [["fr", "FR"], ["中文", "zh-CN"], ["", "ja"], ["ja", " "]]) {
    expect(googleLanguagePair({ source, target })).toBeUndefined();
  }
});

it("retains the English region on a supported Translation LLM request", async () => {
  const model = translationLlmModel("demo-project");
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(answer(["The colour of the centre."]));
  await translateGoogle({ pair: { source: "fr", target: "en_GB" }, texts: ["La couleur du centre."] },
    { apiKey: "key", model }, Date.now() + 3000, undefined, fetchFn);
  expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toMatchObject({ source: "fr", target: "en-GB", model });
});

it.each(["nmt", translationLlmModel("demo-project")])("never bills %s for same-language localization", async model => {
  const fetchFn = vi.fn<typeof fetch>();
  const input = { pair: { source: "en-US", target: "en-GB" }, texts: ["Color"] };
  await expect(translateGoogle(input, { apiKey: "key", model }, Date.now() + 3000, undefined, fetchFn))
    .rejects.toThrow("Invalid Google Cloud Translation settings");
  expect(fetchFn).not.toHaveBeenCalled();
});

it("restricts the Google model, URL and credentials", () => {
  for (const change of [{ baseUrl: "https://other.example" }, { model: "other" }, { apiKey: "" }]) {
    expect(translateSettings.schema.safeParse({endpoints:[{...backup,...change}]}).success).toBe(false);
  }
});

it("isolates NMT results by producing endpoint, survives reordering and skips compaction history", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:true,
    endpoints:[llm, backup]});
  const loadConfig = async () => settings;
  const context = createTranslationContextManager({loadConfig, sweepIntervalMs:0});
  const cacheStore = createMemoryTranslationCacheStore();
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async url =>
    url === GOOGLE_NMT_URL ? answer(["Test it"]) : new Response("",{status:402}));
  const make = (allow:boolean) => createTranslator({loadConfig, fetchFn, cacheStore, context, providerFor: () => allow ? "translate-claude" : undefined});
  const tr = make(true);
  const opts = {contextKey:"agent"};
  const input = "请测试";
  expect(await tr.translate(input, "user-to-agent",opts)).toBe("Test it");
  expect(context.snapshot("agent","user-to-agent",{hardCapChars:1000}).turns).toEqual([]);
  await tr.rememberPromptDisplay([{original:input,translated:"Test it"}],opts);
  expect(await make(false).restorePromptDisplay(input,opts)).toBeUndefined();
  expect(make(false).restoreOriginalFragment("Test it")).toBeUndefined();
  expect(tr.restoreOriginalFragment("Test it","agent")).toBe(input);
  settings.endpoints.unshift({...llm,protocol:"chat-completions",baseUrl:"https://other.example"});
  expect(await tr.translate(input,"user-to-agent",opts)).toBe("Test it");
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(await tr.restorePromptDisplay(input,opts)).toBe("Test it");
  settings.endpoints.pop();
  expect(await tr.restorePromptDisplay(input,opts)).toBeUndefined();
  expect(await tr.getCachedTranslation(input,"user-to-agent",opts)).toBeUndefined();
});

it("sends raw batch items only and caches every item in the NMT namespace", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpoints:[llm, backup]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("",{status:429})).mockResolvedValueOnce(answer(["一","二"]));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,providerFor: () => "translate-claude"});
  expect(await tr.translateMany(["one","two"],"agent-to-user")).toEqual(["一","二"]);
  expect(JSON.parse(String(fetchFn.mock.calls[1]?.[1]?.body)).q).toEqual(["one","two"]);
  settings.endpoints = [llm];
  for(const text of ["one","two"]) expect(await tr.getCachedTranslation(text,"agent-to-user")).toBeUndefined();
});

it("sends a new uncached prompt to the first service after reordering", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpoints:[backup, llm]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(["Run the tests."]))
    .mockResolvedValueOnce(Response.json({output:[{type:"message",content:[{type:"output_text",text:"Fix it."}]}]}));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,providerFor: () => "translate-claude"});
  expect(await tr.translate("请测试","user-to-agent")).toBe("Run the tests.");
  settings.endpoints.reverse();
  expect(await tr.translate("请修复","user-to-agent")).toBe("Fix it.");
  expect(fetchFn.mock.calls.map(c=>c[0])).toEqual([GOOGLE_NMT_URL,"https://primary.example/responses"]);
  settings.endpoints = [llm];
  expect(await tr.getCachedTranslation("请测试","user-to-agent")).toBeUndefined();
  expect(await tr.getCachedTranslation("请修复","user-to-agent")).toBe("Fix it.");
});

it("translates nested prose outside code blocks", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(["Fix login","Keep API"]));
  const result = await translateGoogle({texts:["1. 修复登录\n    - 保留接口\n\n          const a = 42;"],pair:{source:"zh-CN",target:"en"}},
    backup,Date.now()+2000,undefined,fetchFn);
  expect(result).toEqual(["1. Fix login\n    - Keep API\n\n          const a = 42;"]);
});

it("keeps a valid sibling on a damaged NMT batch without replaying paid calls", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpoints:[llm, backup]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("",{status:402}))
    .mockResolvedValueOnce(answer(["一","损坏"]));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,providerFor: () => "translate-claude"});
  await expect(tr.translateMany(["one","run `foo`"],"agent-to-user")).rejects.toThrow("structure");
  expect(await tr.translate("one","agent-to-user")).toBe("一");
  expect(await tr.getCachedTranslation("run `foo`","agent-to-user")).toBeUndefined();
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

it("sends only damaged items to the next configured service", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpoints:[backup, llm]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(["一","损坏"]))
    .mockResolvedValueOnce(Response.json({output:[{type:"message",content:[{type:"output_text",text:"执行 `foo`"}]}]}));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,providerFor: () => "translate-claude"});
  expect(await tr.translateMany(["one","run `foo`"],"agent-to-user")).toEqual(["一","执行 `foo`"]);
  expect(fetchFn).toHaveBeenCalledTimes(2);
  settings.endpoints = [llm];
  expect(await tr.getCachedTranslation("run `foo`","agent-to-user")).toBe("执行 `foo`");
  expect(await tr.getCachedTranslation("one","agent-to-user")).toBeUndefined();
});

it.each([
  [{ message: "Daily Limit Exceeded" }, true],
  [{ message: "User Rate Limit Exceeded" }, true],
  [{ errors: [{ reason: "userRateLimitExceeded" }] }, true],
  [{ message: "Permission denied", status: "PERMISSION_DENIED" }, false],
] as const)("Google-first 403 distinguishes quota from access denial: %o", async (error, quota) => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpoints:[backup, llm]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({error},{status:403}))
    .mockResolvedValueOnce(Response.json({output:[{type:"message",content:[{type:"output_text",text:"检查"}]}]}));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,providerFor: () => "translate-claude"});
  const result = tr.translate("Note (important): restart", "agent-to-user");
  if (quota) await expect(result).resolves.toBe("检查");
  else await expect(result).rejects.toThrow("403");
  expect(fetchFn).toHaveBeenCalledTimes(quota ? 2 : 1);
});

it("keeps a sibling translation when an oversized item cannot be sent", async () => {
  const settings = translateSettings.schema.parse({userLanguage:"zh-CN",agentLanguage:"en",translationContextEnabled:false,
    endpoints:[llm, backup]});
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("",{status:402})).mockResolvedValueOnce(answer(["OK"]));
  const tr = createTranslator({loadConfig:async()=>settings,fetchFn,providerFor: () => "translate-claude"});
  await expect(tr.translateMany(["好的","文".repeat(32000)],"user-to-agent")).rejects.toThrow();
  expect(await tr.getCachedTranslation("好的","user-to-agent")).toBe("OK");
  expect(JSON.parse(String(fetchFn.mock.calls[1][1]?.body)).q).toEqual(["好的"]);
});

const resource = "projects/demo-project/locations/us-central1/models/general/translation-llm";

it("limits Google resources to the configured service, region and model", () => {
  const accepts = (model: string) => translateSettings.schema.safeParse({
    endpoints: [{ ...backup, model }],
  }).success;
  expect(accepts(resource)).toBe(true);
  expect(accepts(resource.replace("demo-project", "123456789012"))).toBe(true);
  for (const model of ["translation-llm", resource + "?key=bad", resource.replace("us-central1", "global"),
    resource.replace("demo-project", ""), resource.replace("demo-project", "x/y"), resource.replace("general", "custom")]) {
    expect(accepts(model)).toBe(false);
  }
});

it("routes a quota failure to Translation LLM, accepts a short name and separates cached models", async () => {
  const settings = translateSettings.schema.parse({
    userLanguage: "zh-CN", agentLanguage: "en", translationContextEnabled: false,
    endpoints: [backup, { ...backup, model: resource }],
  });
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("", { status: 429 }))
    .mockResolvedValueOnce(Response.json({ data: { translations: [
      { translatedText: "检查 __PT0_0__", model: "translation-llm" },
    ] } }))
    .mockResolvedValueOnce(answer(["查看 __PT0_0__"]));
  const tr = createTranslator({ loadConfig: async () => settings, fetchFn,
    cacheStore: createMemoryTranslationCacheStore(), providerFor: () => "translate-codex" });
  const input = "Check `README`";
  const translate = () => tr.translate(input, "agent-to-user", { contextKey: "agent" });
  expect(await translate()).toBe("检查 `README`");
  expect(await translate()).toBe("检查 `README`");
  settings.endpoints.pop();
  expect(await translate()).toBe("查看 `README`");
  expect(fetchFn.mock.calls.map(([url, init]) => {
    expect(url).toBe(GOOGLE_NMT_URL);
    expect(init?.headers).toMatchObject({ "x-goog-api-key": "google" });
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({ ...pair, model: body.model, q: ["Check __PT0_0__"], format: "text" });
    return body.model;
  })).toEqual(["nmt", resource, "nmt"]);
});

it("counts Unicode code points across a Translation LLM chunk without reducing NMT capacity", async () => {
  const fetchFn = vi.fn<typeof fetch>(async (_, init) => answer(JSON.parse(String(init?.body)).q));
  const llm = { ...backup, model: resource };
  const edge = "a".repeat(29_999) + "😀";
  const request = (texts: string[]) => translateGoogle({ texts, pair }, llm, Date.now() + 5000, undefined, fetchFn);
  await expect(request([edge + "x"])).rejects.toThrow("limit");
  expect(fetchFn).not.toHaveBeenCalled();
  await expect(request([edge, "next"])).resolves.toEqual([edge, "next"]);
  expect(fetchFn).toHaveBeenCalledTimes(2);
  await expect(run([edge + "x"], fetchFn)).resolves.toEqual([edge + "x"]);
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

it("tolerates outer line breaks while preserving source line endings and rejecting inserted lines", async () => {
  const google = (translated: string) => translateGoogle({ texts: ["  Read `x`  \r\n"], pair },
    { ...backup, model: resource }, Date.now() + 3000, undefined, async () => answer([translated]));
  await expect(google("阅读 __PT0_0__\r\n")).resolves.toEqual(["  阅读 `x`  \r\n"]);
  await expect(google("阅读\n__PT0_0__\n")).rejects.toThrow("structure");
  await expect(google("\r\n")).rejects.toThrow("structure");
});

it.each(["nmt", resource])("uses the configured languages in both directions with %s", async model => {
  const settings = translateSettings.schema.parse({
    userLanguage: "ja", agentLanguage: "fr", translationContextEnabled: false,
    endpoints: [{ ...backup, model }],
  });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(["Bonjour"]))
    .mockResolvedValueOnce(answer(["こんにちは"]));
  const tr = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-claude" });
  expect(await tr.translate("こんにちは", "user-to-agent")).toBe("Bonjour");
  expect(await tr.translate("Bonjour", "agent-to-user")).toBe("こんにちは");
  expect(fetchFn.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { source: "ja", target: "fr", format: "text", model, q: ["こんにちは"] },
    { source: "fr", target: "ja", format: "text", model, q: ["Bonjour"] },
  ]);
});

it.each(["nmt", resource])("uses a sole Google %s service for uncached prompts and batched display", async model => {
  const settings = translateSettings.schema.parse({
    userLanguage: "fr", agentLanguage: "en", endpoints: [{ ...backup, model }],
  });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(answer(["Hello"])).mockResolvedValueOnce(answer(["Un", "Deux"]));
  const context = createTranslationContextManager({ loadConfig: async () => settings, fetchFn, sweepIntervalMs: 0 });
  const tr = createTranslator({ loadConfig: async () => settings, fetchFn, context, providerFor: () => "translate-acp" });
  const options = { contextKey: "agent" };
  expect(await tr.translate("Bonjour", "user-to-agent", options)).toBe("Hello");
  expect(await tr.translateMany(["One", "Two"], "agent-to-user", options)).toEqual(["Un", "Deux"]);
  expect(await tr.getCachedTranslation("Two", "agent-to-user", options)).toBe("Deux");
  expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([GOOGLE_NMT_URL, GOOGLE_NMT_URL]);
  for (const direction of ["user-to-agent", "agent-to-user"] as const) {
    expect(context.snapshot("agent", direction, { hardCapChars: 1000 }).turns).toEqual([]);
  }
});

it("checks authorization again before sending another Google chunk", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_, init) =>
    answer(JSON.parse(String(init?.body)).q));
  await expect(translateGoogle({ texts: Array(129).fill("text"), pair }, backup, Date.now() + 2000,
    undefined, fetchFn, async () => false)).rejects.toThrow("settings changed");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("keeps an unreadable Google 403 from forwarding the text to a backup", async () => {
  const settings = translateSettings.schema.parse({ endpoints: [backup, llm] });
  const denied = new Response(new ReadableStream({
    start(controller) { controller.error(new Error("lost response body")); },
  }) as unknown as ConstructorParameters<typeof Response>[0], { status: 403 });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(denied);
  const tr = createTranslator({ loadConfig: async () => settings, fetchFn, providerFor: () => "translate-codex" });
  await expect(tr.translate("Private text", "user-to-agent")).rejects.toThrow("HTTP 403");
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("preserves a local batch refusal when a sibling encounters quota exhaustion", async () => {
  const batch = { messages: () => [], accept: () => {} };
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("", { status: 429 }));
  const [large, sibling] = await translateGoogle({ texts: ["intro\n" + "文".repeat(32000) + "\nend", "hello"], pair, batch },
    backup, Date.now() + 3000, undefined, fetchFn);
  expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body)).q).toEqual(["hello"]);
  expect(large).toMatchObject({ message: expect.stringContaining("request limit") });
  expect(sibling).toMatchObject({ message: expect.stringContaining("429") });
});
