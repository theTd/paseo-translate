import { expect, it, vi } from "vitest";
import { runDisplayTranslationChain } from "../shared/display-translation-chain";
import { GOOGLE_NMT_URL, translateSettings } from "../shared/translate";
import { classifyTranslationError, routeExhausted } from "../shared/translation-retry";
import { completeStreamFirst, InvalidCompletionError } from "./llm-client";
import { createTranslationInflightRegistry } from "./translation-inflight";
import { createTranslationClient } from "./translation-fallback";

const services = ["one", "two", "three", "four"].map(model => ({
  baseUrl: `https://${model}.example`, model, protocol: "chat-completions" as const, apiKey: "fixture",
}));
const delta = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
const headers = { "content-type": "text/event-stream" };

it.each([{ apiKey: "changed" }, { baseUrl: "https://new.example" }])(
  "rechecks a later destination when its configuration changes during the first request: %j", async patch => {
    const current = translateSettings.schema.parse({ endpoints: services.slice(0, 2) });
    const fetchFn = vi.fn<typeof fetch>(async () => {
      Object.assign(current.endpoints[1], patch);
      return new Response("", { status: 429 });
    });
    const client = createTranslationClient(current.endpoints, {
      timeoutMs: 1000, fetchFn, currentSettings: async () => current,
    });
    await expect(client.complete([])).rejects.toThrow("settings changed");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

it("keeps the successful Google chunk and marks failed rows exhausted after the last service", async () => {
  const google = { baseUrl: GOOGLE_NMT_URL, model: "nmt", protocol: "google-nmt" as const, apiKey: "fixture" };
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(Response.json({ data: { translations: Array(128).fill({ translatedText: "bonjour" }) } }))
    .mockResolvedValueOnce(new Response("", { status: 429 }));
  const client = createTranslationClient([services[0], google], { timeoutMs: 1000, fetchFn });
  const accept = vi.fn();
  await client.complete([], { translationSource: {
    pair: { source: "en", target: "fr" }, texts: Array(129).fill("hello"), batch: { messages: () => [], accept },
  } });
  const [rows] = accept.mock.calls[0];
  expect(rows.slice(0, 128)).toEqual(Array(128).fill("bonjour"));
  expect(routeExhausted(rows[128])).toBe(true);
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

it.each([false, true])("uses the reduced startup budget only until visible text (buffered: %s)", async buffered => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(delta));
          const timer = setTimeout(() => {
            controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
            controller.close();
          }, 800);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            controller.error(new DOMException("timeout", "AbortError"));
          });
        },
      }) as unknown as ConstructorParameters<typeof Response>[0], { headers }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "next" } }] }));
    const client = createTranslationClient(services, { timeoutMs: 1000, fetchFn });
    const result = completeStreamFirst(client, [], undefined, { buffered }).catch(error => error);
    // 800ms exceeds the second service's initial 2000/3ms slice but fits its usual idle bound.
    await vi.advanceTimersByTimeAsync(850);
    expect(await result).toBe(buffered ? "next" : "hello");
    expect(fetchFn).toHaveBeenCalledTimes(buffered ? 3 : 2);
  } finally { vi.useRealTimers(); }
});

it("keeps a malformed frame fatal after visible text and does not switch services", async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(delta + "data: corrupted\n\n", { headers }));
  const client = createTranslationClient(services, { timeoutMs: 1000, fetchFn });
  const visible = vi.fn();
  const error = await completeStreamFirst(client, [], visible).catch(error => error);
  expect(visible).toHaveBeenCalledWith("hello");
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(InvalidCompletionError);
  expect(classifyTranslationError(error)).toBe("fatal");
});

it("retries an exhausted HTTP 402 only on a fresh display attempt", async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response("", { status: 402 }));
  const client = createTranslationClient(services.slice(0, 2), { timeoutMs: 1000, fetchFn });
  const outcome = await runDisplayTranslationChain({
    startStream: async () => "job",
    pollStream: async () => ({ done: true, text: await completeStreamFirst(client, []) }),
    translateUnary: () => client.complete([]),
  }, { onPartial: vi.fn(), sleep: async () => true, now: Date.now, isCancelled: () => false, random: () => 0 });
  expect(fetchFn).toHaveBeenCalledTimes(2);
  if (outcome.status !== "failed") throw new Error("expected a route error");
  expect(routeExhausted(outcome.error)).toBe(true);
  expect(classifyTranslationError(String(outcome.error))).toBe("retryable");
  expect(classifyTranslationError("Translation endpoint returned HTTP 402")).toBe("fatal");
});

it("does not classify the final failure from an earlier HTTP status", async () => {
  const current = translateSettings.schema.parse({ endpoints: services.slice(0, 2) });
  const currentSettings = vi.fn().mockResolvedValueOnce(current).mockRejectedValueOnce(new Error("EBUSY"));
  const client = createTranslationClient(current.endpoints, {
    timeoutMs: 1000, currentSettings, fetchFn: async () => new Response("", { status: 402 }),
  });
  const error = await client.complete([]).catch(error => error);
  expect(error.message).toContain("HTTP 402");
  expect(classifyTranslationError(error)).toBe("retryable");
});

it("keeps a single-service authentication refusal fatal and identifies the service", async () => {
  const client = createTranslationClient(services.slice(0, 1), {
    timeoutMs: 1000, fetchFn: async () => new Response("private", { status: 401 }),
  });
  const error = await client.complete([]).catch(error => error);
  expect(error.message).toContain("#1 chat-completions: HTTP 401 authentication failed");
  expect(error.message).not.toContain("private");
  expect(classifyTranslationError(error)).toBe("fatal");
});

it("cancels when the final settings check races with an abort", async () => {
  const controller = new AbortController();
  const fetchFn = vi.fn<typeof fetch>();
  const client = createTranslationClient(services, {
    timeoutMs: 1000, fetchFn, currentSettings: async () => {
      controller.abort();
      return undefined;
    },
  });
  await expect(client.complete([], { signal: controller.signal })).rejects.toMatchObject({ name: "LlmRequestCanceledError" });
  expect(fetchFn).not.toHaveBeenCalled();
});

it("includes the stream refusal and unary retry before the last denial", async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("stream unsupported", { status: 400 }))
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(new Response("", { status: 401 }));
  const client = createTranslationClient(services.slice(0, 2), { timeoutMs: 1000, fetchFn });
  await expect(completeStreamFirst(client, [])).rejects.toThrow(/stream refused.*#1 .*503.*#2 .*401/);
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

it("records a rejected settings check before any fetch", async () => {
  const fetchFn = vi.fn<typeof fetch>();
  const client = createTranslationClient(services, {
    timeoutMs: 1000, fetchFn, currentSettings: async () => { throw new Error("EBUSY"); },
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const registry = createTranslationInflightRegistry();
    await expect(registry.start("test", () => client.complete([]))).rejects.toThrow("#1 chat-completions: settings check failed");
    expect(fetchFn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("settings check failed");
    expect(warn.mock.calls[0][0]).not.toContain("EBUSY");
  } finally { warn.mockRestore(); }
});
