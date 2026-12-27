import { createUpstreamGate } from "./translation-upstream";
import { expect, it, vi } from "vitest";
import { endpointTestRpc } from "../shared/endpoint-test";
import { GOOGLE_NMT_URL, translationLlmModel } from "../shared/translate";
import { createEndpointTests, testEndpoint } from "./endpoint-test";

const endpoint = { protocol: "chat-completions" as const, baseUrl: "http://127.0.0.1:11434/v1/", model: "demo", apiKey: "" };
const sample = "Check the tests.";
const pair = { source: "en", target: "fr" };
const input = endpointTestRpc.input.parse({ id: "test", endpoint, pair, sample });

it("measures the complete body, never returns provider text and never reuses a previous sample", async () => {
  let elapsed = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
    pull(controller) {
      elapsed += 30;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ choices: [{ message: { content: "private reply" } }] })));
      controller.close();
    },
  }, { highWaterMark: 0 }) as unknown as ConstructorParameters<typeof Response>[0]));
  try {
    for (let i = 0; i < 2; i++) expect(await testEndpoint(input, fetchFn)).toEqual({ ms: 30 });
  } finally { clock.mockRestore(); }
  expect(fetchFn).toHaveBeenCalledTimes(2);
  const [url, init] = fetchFn.mock.calls[0];
  expect(url).toBe("http://127.0.0.1:11434/v1/chat/completions");
  expect(init?.headers).not.toHaveProperty("authorization");
  expect(init?.redirect).toBe("manual");
  const body = JSON.parse(String(init?.body));
  expect(body.messages).toHaveLength(2);
  expect(body.messages[1].content).toContain(sample);
  expect(body.stream).toBe(false);
  expect(body).not.toHaveProperty("prompt_cache_key");
});

it("uses the exact Responses model, credential and processing options without sending the display label", async () => {
  const config = endpointTestRpc.input.parse({ id: "test", pair, sample,
    endpoint: { ...endpoint, fastMode: true, reasoningEffort: "low", protocol: "responses", apiKey: "fixture", name: "invisible label" } });
  const send = vi.fn<typeof fetch>(async () => Response.json({
    output: [{ type: "message", content: [{ type: "output_text", text: "Vérifiez les tests." }] }],
  }));
  expect(await testEndpoint(config, send)).toHaveProperty("ms");
  const [url, init] = send.mock.calls[0];
  expect(url).toBe(endpoint.baseUrl + "responses");
  expect(init?.headers).toMatchObject({ authorization: "Bearer fixture" });
  expect(JSON.parse(String(init?.body))).toMatchObject({ model: "demo", service_tier: "fast", reasoning: { effort: "low" } });
  expect(String(init?.body)).not.toContain("invisible label");
});

it.each(["nmt", translationLlmModel("demo-project")])("sends one plain-text Google request to %s", async model => {
  const config = endpointTestRpc.input.parse({ id: "test", pair, sample,
    endpoint: { protocol: "google-nmt", baseUrl: GOOGLE_NMT_URL, model, apiKey: "fake" } });
  const send = vi.fn<typeof fetch>(async () => Response.json({ data: { translations: [{ translatedText: "Vérifiez les tests." }] } }));
  expect(await testEndpoint(config, send)).toHaveProperty("ms");
  expect(send).toHaveBeenCalledTimes(1);
  const [url, init] = send.mock.calls[0];
  expect(url).toBe(GOOGLE_NMT_URL);
  expect(JSON.parse(String(init?.body))).toEqual({ ...pair, format: "text", model, q: [sample] });
  expect(await testEndpoint({ ...config, sample: "`onlyCode`" }, send)).toEqual({ error: "invalid" });
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([[401, "access"], [403, "access"], [429, "quota"], [404, "request"], [503, "service"], [200, "invalid"]] as const)(
  "reports HTTP %i without leaking response data, retrying or falling back", async (status, error) => {
    const send = vi.fn<typeof fetch>(async () => new Response("never return this", { status }));
    const result = await testEndpoint(input, send);
    expect(result).toMatchObject({ error });
    expect(JSON.stringify(result)).not.toContain("never return");
    expect(send).toHaveBeenCalledTimes(1);
  });

it("rejects unsafe destinations, empty samples, excessive text and duplicate language pairs before dispatch", () => {
  for (const patch of [{ sample: "  " }, { sample: "x".repeat(161) }, { pair: { source: "en", target: "en" } },
    { endpoint: { ...endpoint, baseUrl: "file:///external.example" } },
    { endpoint: { ...endpoint, baseUrl: "https://example.com?key=private" } },
    { endpoint: { ...endpoint, protocol: "google-nmt", apiKey: "fake", model: "nmt" } }]) {
    expect(endpointTestRpc.input.safeParse({ ...input, ...patch }).success).toBe(false);
  }
});

it("allows a LAN endpoint only at the exact saved URL", async () => {
  const lan = { ...endpoint, baseUrl: "http://192.168.1.20:8080/v1" };
  const send = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: "OK" } }] }));
  const tests = createEndpointTests(async () => [lan.baseUrl], send);
  await expect(createEndpointTests(async () => [], send).start({ ...input, endpoint: lan })).resolves.toEqual({ error: "request" });
  const saved = endpointTestRpc.input.parse({ ...input, endpoint: lan });
  await expect(tests.start({ ...saved, endpoint: { ...lan, baseUrl: lan.baseUrl + "/other" } })).resolves.toEqual({ error: "request" });
  expect(send).not.toHaveBeenCalled();
  expect(await tests.start(saved)).toHaveProperty("ms");
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([302, 408, 504])("classifies HTTP %i without following or retrying", async status => {
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status }));
  expect(await testEndpoint(input, send)).toEqual({ error: status === 302 ? "request" : "timeout", status });
  expect(send).toHaveBeenCalledTimes(1);
});

it("distinguishes Google quota refusal from an invalid key", async () => {
  const config = { ...input, endpoint: { protocol: "google-nmt" as const, baseUrl: GOOGLE_NMT_URL, apiKey: "fake", model: "nmt" } };
  const result = await testEndpoint(config, async () => Response.json({
    error: { errors: [{ reason: "dailyLimitExceeded" }] },
  }, { status: 403 }));
  expect(result).toEqual({ error: "quota", status: 403 });
});

const stalled: typeof fetch = async (_, init) => new Response(new ReadableStream({
  start(controller) {
    init!.signal!.addEventListener("abort", () => controller.error(new Error("interrupted")));
  },
}) as unknown as ConstructorParameters<typeof Response>[0]);

it("distinguishes a stalled 200 body from a broken connection and enforces the 20s cap", async () => {
  vi.useFakeTimers();
  try {
    const result = testEndpoint({ ...input, timeoutMs: 60_000 }, stalled);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toEqual({ error: "timeout" });
    const broken = await testEndpoint(input, async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("private body")); },
    }) as unknown as ConstructorParameters<typeof Response>[0]));
    expect(broken).toEqual({ error: "network" });
  } finally { vi.useRealTimers(); }
});

it("Stop aborts the active request, guards duplicate IDs and releases the handle", async () => {
  const tests = createEndpointTests(async () => [], stalled);
  const result = tests.start(input);
  await expect(tests.start(input)).resolves.toEqual({ error: "request" });
  expect(tests.stop(input.id)).toBe(true);
  expect(await result).toEqual({ error: "stopped" });
  expect(tests.stop(input.id)).toBe(false);
});

it("aborts unfinished calls on plugin unload", async () => {
  const tests = createEndpointTests(async () => [], stalled);
  const results = [tests.start(input), tests.start({ ...input, id: "another" })];
  tests.dispose();
  expect(await Promise.all(results)).toEqual([{ error: "stopped" }, { error: "stopped" }]);
});

it("classifies an embedded provider failure even with HTTP 200", async () => {
  const result = await testEndpoint(input, async () => Response.json({ error: { status: "UNAVAILABLE" } }));
  expect(result).toEqual({ error: "service" });
});

it("shares the translation gate and cancels queued probes without sending them", async () => {
  const gate = createUpstreamGate({ maxConcurrent: 1, maxQueued: 1 });
  let release!: () => void;
  const active = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
  const send = vi.fn<typeof fetch>(async () => Response.json({ choices: [{ message: { content: "OK" } }] }));
  const probes = createEndpointTests(async () => [], send, gate);
  const queued = probes.start(input);
  try {
    expect(gate.stats().queued).toBe(1);
    expect(await probes.start({ ...input, id: "overflow" })).toEqual({ error: "service" });
    probes.stop(input.id);
    expect(await queued).toEqual({ error: "stopped" });
    expect(send).not.toHaveBeenCalled();
  } finally {
    release();
    await active;
  }
  expect(await probes.start(input)).toHaveProperty("ms");
  expect(send).toHaveBeenCalledOnce();
});

// Leave setImmediate real: the bounded body reader yields through it.
const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });

// Occupies the only slot, then observes a start without awaiting it, so a
// result that never settles fails an assertion instead of hanging the test.
function busyGate() {
  const gate = createUpstreamGate({ maxConcurrent: 1, maxQueued: 1 });
  let release!: () => void;
  const active = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
  return { gate, release: async () => { release(); await active; } };
}

function observe(result: ReturnType<typeof testEndpoint>) {
  const settled = vi.fn();
  void result.then(settled);
  return settled;
}

const okReply: typeof fetch = async () => Response.json({ choices: [{ message: { content: "OK" } }] });
const lanInput = { ...input, endpoint: { ...endpoint, baseUrl: "http://192.168.1.20:8080/v1" } };

it.each([[5_000, 5_000], [60_000, 20_000]])("bounds queue time for a %i ms service at %i ms and never sends late", async (timeoutMs, limit) => {
  fakeClock();
  const { gate, release } = busyGate();
  try {
    const send = vi.fn<typeof fetch>(okReply);
    const probes = createEndpointTests(async () => [], send, gate);
    const settled = observe(probes.start({ ...input, timeoutMs }));
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ error: "timeout" });
    expect(gate.stats()).toMatchObject({ active: 1, queued: 0 });
    expect(probes.stop(input.id)).toBe(false);
    await release();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(await probes.start(input)).toHaveProperty("ms");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await release();
    vi.useRealTimers();
  }
});

it("spends one budget on queueing plus the request", async () => {
  fakeClock();
  const { gate, release } = busyGate();
  try {
    const send = vi.fn<typeof fetch>(stalled);
    const settled = observe(createEndpointTests(async () => [], send, gate).start({ ...input, timeoutMs: 5_000 }));
    await vi.advanceTimersByTimeAsync(3_000);
    await release();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(send).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ error: "timeout" });
    expect(gate.stats()).toMatchObject({ active: 0, queued: 0 });
  } finally {
    await release();
    vi.useRealTimers();
  }
});

it("leaves queue time out of the reported latency", async () => {
  fakeClock();
  const { gate, release } = busyGate();
  try {
    const send: typeof fetch = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return okReply(...args);
    };
    const result = createEndpointTests(async () => [], send, gate).start({ ...input, timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    await release();
    await vi.advanceTimersByTimeAsync(30);
    expect(await result).toEqual({ ms: 30 });
  } finally {
    await release();
    vi.useRealTimers();
  }
});

it.each(["timeout", "stopped"] as const)("frees the slot when a stalled settings read ends as %s", async error => {
  fakeClock();
  try {
    const gate = createUpstreamGate({ maxConcurrent: 1 });
    const send = vi.fn<typeof fetch>(okReply);
    let loaded!: (urls: string[]) => void;
    const probes = createEndpointTests(() => new Promise(resolve => { loaded = resolve; }), send, gate);
    const settled = observe(probes.start({ ...lanInput, timeoutMs: 5_000 }));
    if (error === "stopped") expect(probes.stop(input.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(error === "stopped" ? 0 : 5_000);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ error });
    expect(gate.stats()).toMatchObject({ active: 0, queued: 0 });
    expect(probes.stop(input.id)).toBe(false);
    loaded([lanInput.endpoint.baseUrl]);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
