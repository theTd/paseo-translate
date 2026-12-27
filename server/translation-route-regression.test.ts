import { expect, it, vi } from "vitest";
import { runDisplayTranslationChain } from "../shared/display-translation-chain";
import { GOOGLE_NMT_URL, translateSettings } from "../shared/translate";
import { classifyTranslationError, routeExhausted } from "../shared/translation-retry";
import { completeStreamFirst, InvalidCompletionError } from "./llm-client";
import { createTranslationInflightRegistry } from "./translation-inflight";
import { createTranslationClient } from "./translation-fallback";
import { createTranslateHandler, createTranslateStreamManager } from "./translate";
import { createMemoryTranslationCacheStore } from "./translation-cache-store";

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

// The real stream manager, router and unary handler behind the renderer's
// chain. Only fetch is fake: each step answers one endpoint request in order.
type Step = (seen: Promise<void>) => Response;
const frame = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const status = (code: number): Step => () => new Response("", { status: code });
const answered: Step = () => new Response(frame("bon") + frame("jour") + "data: [DONE]\n\n", { headers });

/** Shows "par", waits until the renderer has it, then ends the stream. */
const partialThen = (end: (controller: ReadableStreamDefaultController<Uint8Array>) => void): Step => seen =>
  new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(frame("par")));
      await seen;
      end(controller);
    },
  }) as unknown as ConstructorParameters<typeof Response>[0], { headers });
const reset = partialThen(controller => controller.error(new TypeError("terminated")));
const cleanEof = partialThen(controller => controller.close());
const sends = (text: string) => partialThen(controller => {
  controller.enqueue(new TextEncoder().encode(text));
  controller.close();
});

async function renderThroughRoute(steps: Step[], cancelOnPartial = false) {
  const config = translateSettings.schema.parse({
    endpoints: services.slice(0, 2), userLanguage: "fr", agentLanguage: "en",
  });
  let shown!: () => void;
  let cancelled = false;
  const requests: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    const step = steps[requests.length];
    requests.push(new URL(String(url)).hostname.split(".")[0] + (JSON.parse(String(init?.body)).stream ? "" : ":unary"));
    if (!step) throw new Error("unexpected request");
    return step(new Promise<void>(resolve => { shown = resolve; }));
  };
  // Backups are only offered to sessions of a translating provider.
  const deps = { loadConfig: async () => config, fetchFn, providerFor: () => "translate-claude",
    cache: createMemoryTranslationCacheStore(), inflight: createTranslationInflightRegistry() };
  const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
  const unary = createTranslateHandler(deps);
  const input = { text: "Good morning", direction: "agent-to-user" as const, sessionKey: "agent" };
  const partials: string[] = [];
  const render = () => {
    let jobId = "";
    return runDisplayTranslationChain({
      startStream: async () => ({ jobId } = await manager.start(input)).jobId,
      pollStream: id => manager.poll({ jobId: id }),
      translateUnary: async () => (await unary(input)).text,
    }, {
      onPartial(text) {
        if (partials.at(-1) !== text) partials.push(text);
        if (text !== "par") return;
        if (cancelOnPartial) {
          cancelled = true;
          manager.cancel({ jobId });
        }
        shown();
      },
      sleep: async () => { await new Promise(resolve => setTimeout(resolve, 1)); return true; },
      now: () => 0, isCancelled: () => cancelled, random: () => 0,
    });
  };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    return { outcome: await render(), requests, partials, render };
  } finally { warn.mockRestore(); }
}

it.each([["connection reset", reset], ["truncated stream", cleanEof]])(
  "restarts the whole display job after a %s and keeps only the complete translation", async (_, broken) => {
    const { outcome, requests, partials, render } = await renderThroughRoute([broken, status(503), answered]);
    expect(outcome).toEqual({ status: "translated", text: "bonjour" });
    // No switch inside the broken stream: the new job starts over at the first service.
    expect(requests).toEqual(["one", "one", "two"]);
    expect(partials.filter(text => text.includes("par"))).toEqual(["par"]);
    expect(partials.at(-1)).toBe("bonjour");
    // Only the complete text was cached, so another view costs no request.
    expect(await render()).toEqual({ status: "translated", text: "bonjour" });
    expect(requests).toHaveLength(3);
  });

it("stops at the first exhausted route after an interruption", async () => {
  const { outcome, requests } = await renderThroughRoute([reset, status(503), status(503)]);
  expect(outcome.status).toBe("failed");
  expect(routeExhausted("error" in outcome && outcome.error)).toBe(true);
  expect(requests).toEqual(["one", "one", "two"]);
});

it("keeps repeated interruptions inside the existing attempt limits", async () => {
  const { outcome, requests } = await renderThroughRoute([reset, reset, reset,
    () => Response.json({ choices: [{ message: { content: "bonjour" } }] })]);
  expect(outcome).toEqual({ status: "translated", text: "bonjour" });
  expect(requests).toEqual(["one", "one", "one", "one:unary"]);
});

it.each([
  ["billing refusal", 'data: {"error":{"code":"insufficient_quota"}}\n\n'],
  ["service failure", 'data: {"error":{"code":"server_error"}}\n\n'],
  ["malformed frame", "data: corrupted\n\n"],
])("does not restart after visible text ends in a %s", async (_, text) => {
  const { outcome, requests } = await renderThroughRoute([sends(text)]);
  expect(outcome.status).toBe("failed");
  expect(requests).toEqual(["one"]);
});

it("does not restart a visible stream the user canceled", async () => {
  const { outcome, requests } = await renderThroughRoute([reset], true);
  expect(outcome).toEqual({ status: "cancelled" });
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(requests).toEqual(["one"]);
});
