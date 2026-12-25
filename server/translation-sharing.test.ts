import { describe, expect, it, vi } from "vitest";
import {
  translateSettings,
  unwrapTranslationInput,
  type TranslateSettingsValues,
} from "../shared/translate";
import { createTranslateStreamManager, createTranslator, type TranslatorDeps } from "./translate";
import { createMemoryTranslationCacheStore } from "./translation-cache-store";
import { createTranslationInflightRegistry } from "./translation-inflight";
import { createTranslationContextManager } from "./translation-context";
import { createTranslationSessionManager } from "./translation-session";
import type { TranslationBackend } from "./translation-backend";

/**
 * Cross-path sharing of one endpoint request per text: the fail-closed
 * prompt path, display stream jobs (several clients), and cancellation of
 * superseded jobs.
 */

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface HeldCall {
  source: string;
  stream: boolean;
  signal: AbortSignal | undefined;
}

const sse = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`;

/** Endpoint whose answers are held until `gate` resolves; honors aborts. */
function heldFetch(calls: HeldCall[], gate: Promise<void>, map: (text: string) => string): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    const source = unwrapTranslationInput(
      body.messages.filter((message) => message.role === "user").at(-1)?.content ?? "",
    );
    const signal = (init?.signal ?? undefined) as AbortSignal | undefined;
    calls.push({ source, stream: body.stream === true, signal });
    const aborted = new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
        once: true,
      });
    });
    if (body.stream !== true) {
      await Promise.race([gate, aborted]);
      return new Response(JSON.stringify({ choices: [{ message: { content: map(source) } }] }));
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          await Promise.race([gate, aborted]);
        } catch (error) {
          controller.error(error);
          return;
        }
        controller.enqueue(encoder.encode(sse(map(source))));
        controller.close();
      },
    });
    return new Response(stream as unknown as ConstructorParameters<typeof Response>[0], {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
}

function settingsValues(overrides: Partial<TranslateSettingsValues> = {}): TranslateSettingsValues {
  return {
    ...translateSettings.schema.parse({
      endpointBaseUrl: "https://llm.example/v1",
      endpointModel: "mt",
      endpointProtocol: "chat-completions",
      userLanguage: "de",
      agentLanguage: "en",
    }),
    ...overrides,
  };
}

function sharedDeps(fetchFn: typeof fetch, values = settingsValues()): TranslatorDeps {
  return {
    loadConfig: async () => values,
    fetchFn,
    cacheStore: createMemoryTranslationCacheStore(),
    inflight: createTranslationInflightRegistry(),
  };
}

type StreamManager = ReturnType<typeof createTranslateStreamManager>;

async function pollUntilDone(manager: StreamManager, jobId: string): Promise<string> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const result = await manager.poll({ jobId });
    if (result.done) return result.text;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("translation job did not finish");
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}

describe("one endpoint request per text across paths", () => {
  it("shows the user exactly the prompt translation the agent received, billed once", async () => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    let answers = 0;
    // Every endpoint answer differs, as real LLM outputs may: a second
    // request would show the user a different translation than the agent got.
    const deps = sharedDeps(heldFetch(calls, gate.promise, (text) => `EN#${(answers += 1)}:${text}`));
    const translator = createTranslator(deps);
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
    const text = "Bitte repariere die Tests";
    // Send: the fail-closed prompt translation and the user-row display job
    // start together, before either has a cached result.
    const prompt = translator.translate(text, "user-to-agent", { contextKey: "agent-1" });
    const { jobId } = await manager.start({ text, direction: "user-to-agent", sessionKey: "agent-1" });
    await until(() => calls.length >= 1);
    gate.resolve();
    const received = await prompt;
    expect(received).toBe(`EN#1:${text}`);
    await expect(pollUntilDone(manager, jobId)).resolves.toBe(received);
    expect(calls).toHaveLength(1);
    manager.dispose();
  });

  it.each([200, 503])("shares one result when display HTTP starts first and returns %s", async (status) => {
    const gate = deferred();
    const fetchFn = vi.fn(async () => {
      await gate.promise;
      return new Response(JSON.stringify({ choices: [{ message: { content: "From HTTP" } }] }), { status });
    });
    const deps = sharedDeps(fetchFn);
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    deps.sessionManager = createTranslationSessionManager({ idleSessionMs: 0 });
    const join = vi.spyOn(deps.inflight!, "join");
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
    const hidden = vi.fn(async () => "From Claude");
    const promptBackend: TranslationBackend = { kind: "claude", complete: hidden, stream: hidden, close: async () => {} };
    const text = "Bitte repariere die Tests";
    try {
      const { jobId } = await manager.start({ text, direction: "user-to-agent", sessionKey: "agent" });
      await until(() => fetchFn.mock.calls.length > 0);
      const prompt = createTranslator(deps).translate(text, "user-to-agent", { contextKey: "agent", priority: true, promptBackend });
      await until(() => join.mock.calls.some(([, options]) => Boolean(options?.recover)));
      const calls = fetchFn.mock.calls.length;
      gate.resolve();
      const expected = status === 200 ? "From HTTP" : "From Claude";
      await expect(prompt).resolves.toBe(expected);
      await expect(pollUntilDone(manager, jobId)).resolves.toBe(expected);
      expect(hidden).toHaveBeenCalledTimes(status === 200 ? 0 : 1);
      expect(fetchFn.mock.calls.length).toBeLessThanOrEqual(calls + 1); // stream refusal can retry once as JSON
      expect(deps.context.snapshot("agent", "user-to-agent", { hardCapChars: 100_000 }).turns).toHaveLength(1);
    } finally { gate.resolve(); manager.dispose(); deps.sessionManager.close(); }
  });

  it("stops the owner's hidden prompt even after display joins, without HTTP fallback", async () => {
    const fetchFn = vi.fn(async () => new Response("Unexpected"));
    const deps = sharedDeps(fetchFn);
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    const join = vi.spyOn(deps.inflight!, "join");
    const tr = createTranslator(deps);
    const gate = deferred();
    const stop = new AbortController();
    const text = "Bitte prüfen";
    let hiddenSignal: AbortSignal | undefined;
    const promptBackend: TranslationBackend = {
      kind: "claude", close: async () => {}, stream: vi.fn(),
      complete: async ({ signal }) => { hiddenSignal = signal; await gate.promise; return "Late answer"; },
    };
    const prompt = tr.translate(text, "user-to-agent", {
      contextKey: "agent", priority: true, promptBackend, signal: stop.signal,
    });
    await until(() => Boolean(hiddenSignal));
    const display = tr.translateStream(text, "user-to-agent", () => {}, { contextKey: "agent" });
    await until(() => join.mock.calls.some(([, options]) => options?.display === true));
    const done = Promise.allSettled([prompt, display]);
    stop.abort();
    const canceled = hiddenSignal?.aborted;
    gate.resolve();
    for (const result of await done) {
      expect(result).toMatchObject({ status: "rejected", reason: { name: "LlmRequestCanceledError" } });
    }
    expect(canceled).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(["stop", "close"])("keeps a joined display's HTTP fallback alive on owner %s", async mode => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    const deps = sharedDeps(heldFetch(calls, gate.promise, () => "HTTP answer"));
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    deps.sessionManager = createTranslationSessionManager({ idleSessionMs: 0 });
    const tr = createTranslator(deps);
    const stop = new AbortController();
    const lifetime = new AbortController();
    const promptBackend: TranslationBackend = {
      kind: "claude", stream: vi.fn(), closedSignal: lifetime.signal, close: async () => lifetime.abort(),
      complete: async () => { throw new Error("Claude unavailable"); },
    };
    const text = "Bitte prüfen";
    const prompt = tr.translate(text, "user-to-agent", {
      contextKey: "agent", priority: true, promptBackend, signal: stop.signal,
    });
    await until(() => calls.length === 1);
    const join = vi.spyOn(deps.inflight!, "join");
    const display = tr.translateStream(text, "user-to-agent", () => {}, { contextKey: "agent" });
    await until(() => join.mock.calls.length > 0);
    const done = Promise.allSettled([prompt, display]);
    if (mode === "close") await promptBackend.close();
    stop.abort();
    gate.resolve();
    const [owner, reader] = await done;
    expect(owner).toMatchObject({ status: "rejected", reason: { name: "LlmRequestCanceledError" } });
    expect(reader).toEqual({ status: "fulfilled", value: "HTTP answer" });
    expect(calls).toHaveLength(1);
    deps.sessionManager.close();
  });

  it.each(["close", "sdk"])("retries a reopened prompt only after owner cancellation (%s)", async mode => {
    const fetchFn = vi.fn(async () => new Response("Unexpected"));
    const deps = sharedDeps(fetchFn);
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    const tr = createTranslator(deps);
    const lifetime = new AbortController();
    const gate = deferred();
    const first = vi.fn(async () => {
      await gate.promise;
      throw Object.assign(new Error("canceled"), { name: "LlmRequestCanceledError" });
    });
    const second = vi.fn(async () => "New answer");
    const previous: TranslationBackend = {
      kind: "claude", stream: vi.fn(), closedSignal: lifetime.signal, close: async () => lifetime.abort(), complete: first,
    };
    const reopened: TranslationBackend = { kind: "claude", stream: vi.fn(), close: async () => {}, complete: second };
    const send = (promptBackend: TranslationBackend) => tr.translate("Bitte prüfen", "user-to-agent", {
      contextKey: "agent", priority: true, promptBackend, signal: new AbortController().signal,
    });
    const oldPrompt = send(previous);
    await until(() => first.mock.calls.length === 1);
    const join = vi.spyOn(deps.inflight!, "join");
    const newPrompt = send(reopened);
    await until(() => join.mock.calls.length > 0);
    const done = Promise.allSettled([oldPrompt, newPrompt]);
    if (mode === "close") await previous.close();
    gate.resolve();
    const [oldResult, newResult] = await done;
    expect(oldResult).toMatchObject({ status: "rejected", reason: { name: "LlmRequestCanceledError" } });
    if (mode === "close") expect(newResult).toEqual({ status: "fulfilled", value: "New answer" });
    else expect(newResult).toMatchObject({ status: "rejected", reason: { name: "LlmRequestCanceledError" } });
    expect(second).toHaveBeenCalledTimes(mode === "close" ? 1 : 0);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("expires a queued recovery before the busy session becomes available", async () => {
    const gate = deferred();
    const busy = deferred();
    const fetchFn = vi.fn(async () => { await gate.promise; throw new TypeError("connection lost"); });
    const deps = sharedDeps(fetchFn, settingsValues({ translationTimeoutMs: 200 }));
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    const sessions = deps.sessionManager = createTranslationSessionManager({ idleSessionMs: 0 });
    const tr = createTranslator(deps);
    const join = vi.spyOn(deps.inflight!, "join");
    const text = "Bitte prüfen";
    const display = tr.translateStream(text, "user-to-agent", () => {}, { contextKey: "agent" });
    await until(() => fetchFn.mock.calls.length > 0);
    const blocker = sessions.run("agent", "prompt", () => busy.promise);
    const prompt = tr.translate(text, "user-to-agent", {
      contextKey: "agent", priority: true,
      promptBackend: { kind: "claude", complete: vi.fn(), stream: vi.fn(), close: async () => {} },
    });
    const failed = expect(prompt).rejects.toThrow("waiting for a running translation");
    const displayFailed = expect(display).rejects.toThrow();
    try {
      await until(() => join.mock.calls.some(([, opts]) => Boolean(opts?.recover)));
      gate.resolve();
      await failed;
      await until(() => sessions.stats().queued === 0);
      await displayFailed;
      expect(sessions.stats().active).toBe(1);
    } finally { busy.resolve(); await blocker; sessions.close(); }
  });

  it("keeps question display translation on HTTP even with a prompt backend", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "Frage" } }] })));
    const deps = sharedDeps(fetchFn);
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    const hidden = vi.fn(async () => "Unexpected");
    await expect(createTranslator(deps).translate("Question", "agent-to-user", {
      contextKey: "agent",
      promptBackend: { kind: "claude", complete: hidden, stream: hidden, close: async () => {} },
    })).resolves.toBe("Frage");
    expect(hidden).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("lets a second client's display job join the first one's request", async () => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    const deps = sharedDeps(heldFetch(calls, gate.promise, (text) => `DE:${text}`));
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
    const desktop = await manager.start({ text: "Fixed it.", direction: "agent-to-user", sessionKey: "a" });
    await until(() => calls.length === 1);
    const phone = await manager.start({ text: "Fixed it.", direction: "agent-to-user", sessionKey: "a" });
    gate.resolve();
    await expect(pollUntilDone(manager, desktop.jobId)).resolves.toBe("DE:Fixed it.");
    await expect(pollUntilDone(manager, phone.jobId)).resolves.toBe("DE:Fixed it.");
    expect(calls).toHaveLength(1);
    manager.dispose();
  });
});

describe("superseded display jobs", () => {
  it("aborts the endpoint request of a canceled job nobody else waits for", async () => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    const deps = sharedDeps(heldFetch(calls, gate.promise, (text) => `DE:${text}`));
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
    const stale = await manager.start({ text: "The fix is in", direction: "agent-to-user", sessionKey: "a" });
    await until(() => calls.length === 1);
    expect(manager.cancel({ jobId: stale.jobId })).toEqual({ canceled: true });
    await until(() => calls[0]?.signal?.aborted === true);
    // A canceled stream never falls back to a second, non-streaming request.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(1);
    // The grown text starts its own request; the canceled job is gone.
    const current = await manager.start({
      text: "The fix is in src/app.ts.",
      direction: "agent-to-user",
      sessionKey: "a",
    });
    gate.resolve();
    await expect(pollUntilDone(manager, current.jobId)).resolves.toBe("DE:The fix is in src/app.ts.");
    await expect(manager.poll({ jobId: stale.jobId })).rejects.toThrow("Unknown translation job");
    expect(calls).toHaveLength(2);
    manager.dispose();
  });

  it("keeps the request running while another job still waits for it", async () => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    const deps = sharedDeps(heldFetch(calls, gate.promise, (text) => `DE:${text}`));
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
    const first = await manager.start({ text: "Done.", direction: "agent-to-user", sessionKey: "a" });
    await until(() => calls.length === 1);
    const second = await manager.start({ text: "Done.", direction: "agent-to-user", sessionKey: "a" });
    // Let the second job leave its coalesce window and join the request.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(manager.cancel({ jobId: first.jobId })).toEqual({ canceled: true });
    gate.resolve();
    await expect(pollUntilDone(manager, second.jobId)).resolves.toBe("DE:Done.");
    expect(calls[0]?.signal?.aborted).toBe(false);
    expect(calls).toHaveLength(1);
    manager.dispose();
  });

  it("aborts a coalesced pack request only once every item was canceled", async () => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    const deps = sharedDeps(heldFetch(calls, gate.promise, (text) => text));
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 20 });
    const first = await manager.start({ text: "First row.", direction: "agent-to-user", sessionKey: "a" });
    const second = await manager.start({ text: "Second row.", direction: "agent-to-user", sessionKey: "a" });
    await until(() => calls.length === 1);
    expect(manager.cancel({ jobId: first.jobId })).toEqual({ canceled: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The second item still wants its translation.
    expect(calls[0]?.signal?.aborted).toBe(false);
    expect(manager.cancel({ jobId: second.jobId })).toEqual({ canceled: true });
    await until(() => calls[0]?.signal?.aborted === true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // No per-item fallback or plain-completion retry after the abort.
    expect(calls).toHaveLength(1);
    gate.resolve();
    manager.dispose();
  });

  it("drops a job canceled inside the coalesce window before any request", async () => {
    const calls: HeldCall[] = [];
    const gate = deferred();
    const deps = sharedDeps(heldFetch(calls, gate.promise, (text) => text));
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 30 });
    const job = await manager.start({ text: "Hel", direction: "agent-to-user", sessionKey: "a" });
    expect(manager.cancel({ jobId: job.jobId })).toEqual({ canceled: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls).toHaveLength(0);
    expect(manager.cancel({ jobId: job.jobId })).toEqual({ canceled: false });
    gate.resolve();
    manager.dispose();
  });
});

describe("fail-closed prompt path joining a display translation", () => {
  it("keeps its own timeout as the hard bound", async () => {
    const calls: HeldCall[] = [];
    const never = new Promise<void>(() => undefined);
    const deps = sharedDeps(
      heldFetch(calls, never, (text) => text),
      settingsValues({ translationTimeoutMs: 200 }),
    );
    const translator = createTranslator(deps);
    const manager = createTranslateStreamManager(deps, { coalesceDelayMs: 0 });
    await manager.start({ text: "Hallo", direction: "user-to-agent", sessionKey: "a" });
    await until(() => calls.length === 1);
    const startedAt = Date.now();
    await expect(translator.translate("Hallo", "user-to-agent", { contextKey: "a" })).rejects.toThrow(
      "waiting for a running translation",
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    manager.dispose();
  });
});

describe("joined display recovery", () => {
  async function joinDisplay(reply: () => Response) {
    const gate = deferred();
    const fetchFn = vi.fn(async () => { await gate.promise; return reply(); });
    const deps = sharedDeps(fetchFn);
    deps.context = createTranslationContextManager({ loadConfig: deps.loadConfig, sweepIntervalMs: 0 });
    const join = vi.spyOn(deps.inflight!, "join");
    const tr = createTranslator(deps);
    const text = "Bitte prüfen";
    const stop = new AbortController();
    const hidden = vi.fn(async () => "Checked");
    const lifetime = new AbortController();
    const promptBackend: TranslationBackend = {
      kind: "claude", closedSignal: lifetime.signal, complete: hidden, stream: hidden, close: async () => lifetime.abort(),
    };
    const display = tr.translateStream(text, "user-to-agent", () => {}, { contextKey: "a" });
    await until(() => fetchFn.mock.calls.length > 0);
    const prompt = tr.translate(text, "user-to-agent", {
      contextKey: "a", priority: true, promptBackend, signal: stop.signal,
    });
    await until(() => join.mock.calls.some(([, options]) => Boolean(options?.recover)));
    return { gate, fetchFn, prompt, display, hidden, stop, promptBackend };
  }

  it.each([400, 401, 402, 403, 404, 413, 422, 200])("fails closed after HTTP %i with no usable result", async status => {
    const job = await joinDisplay(() => new Response("invalid", { status }));
    job.gate.resolve();
    expect((await Promise.allSettled([job.prompt, job.display])).map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(job.hidden).not.toHaveBeenCalled();
  });

  it.each([408, 429, 503, "transport"] as const)("shares one hidden answer after %s", async status => {
    const job = await joinDisplay(() => {
      if (status === "transport") throw new TypeError("fetch failed");
      return new Response("", { status });
    });
    job.gate.resolve();
    expect(await Promise.all([job.prompt, job.display])).toEqual(["Checked", "Checked"]);
    expect(job.hidden).toHaveBeenCalledTimes(1);
  });

  it("withdraws recovery when the submitting session stops while HTTP is pending", async () => {
    const job = await joinDisplay(() => new Response("", { status: 503 }));
    job.stop.abort();
    await expect(job.prompt).rejects.toMatchObject({ name: "LlmRequestCanceledError" });
    job.gate.resolve();
    await expect(job.display).rejects.toThrow(/HTTP 503/);
    expect(job.hidden).not.toHaveBeenCalled();
  });

  it.each(["stop", "close"])("cancels an active Claude recovery on owner %s", async mode => {
    const job = await joinDisplay(() => new Response("", { status: 429 }));
    job.hidden.mockImplementationOnce(() => new Promise<string>(() => {}));
    job.gate.resolve();
    await until(() => job.hidden.mock.calls.length === 1);
    const done = Promise.allSettled([job.prompt, job.display]);
    if (mode === "stop") job.stop.abort();
    else await job.promptBackend.close();
    for (const result of await done) {
      expect(result).toMatchObject({ status: "rejected", reason: { name: "LlmRequestCanceledError" } });
    }
    expect(job.hidden).toHaveBeenCalledTimes(1);
  });
});
