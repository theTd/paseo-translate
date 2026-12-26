import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTranslateHandler,
  createTranslateStreamManager,
  createTranslator,
  MAX_CONCURRENT_UPSTREAM,
  MAX_QUEUED_UPSTREAM,
  TRANSLATE_INVOKE_DEADLINE_MS,
} from "./translate";
import { createUpstreamGate } from "./translation-upstream";
import { isTranslationCanceled } from "./llm-client";
import {
  TRANSLATION_BUSY_MESSAGE,
  classifyTranslationError,
} from "../shared/translation-retry";
import {
  createMemoryTranslationCacheStore,
  createPersistentTranslationCacheStore,
} from "./translation-cache-store";
import {
  CONTEXT_MEMORY_KEY_PREFIX,
  createTranslationContextManager,
} from "./translation-context";
import {
  GOOGLE_NMT_URL,
  resolveLanguagePair,
  resolveTranslationSystemPrompt,
  TRANSLATION_BATCH_ADDENDUM,
  translationItemClose,
  translationItemOpen,
  translationRequestMessage,
  translationSystemPrompt,
  unwrapTranslationInput,
  wrapTranslationInput,
  type TranslateSettingsValues,
} from "../shared/translate";
import { parseTranslationBatch } from "./translate-batch";
import { createPromptCacheKeyManager, derivePromptCacheKey } from "./prompt-cache-key";

/** The framed final user message for one source text under the test language pair. */
function requestFor(text: string, direction: "user-to-agent" | "agent-to-user"): string {
  const pair = direction === "user-to-agent"
    ? { source: "en", target: "de" }
    : { source: "de", target: "en" };
  return translationRequestMessage(wrapTranslationInput(text), pair);
}

/**
 * The cache key the plugin wrote before `protocol` and `scope` joined it, in
 * the exact field order of the old `cacheKey` (see the legacy-lookup note in
 * translate.ts).
 */
function legacyCacheKeyFor(text: string, direction: "user-to-agent" | "agent-to-user"): string {
  const pair = resolveLanguagePair(values, direction);
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  return JSON.stringify({
    direction,
    source: pair.source,
    target: pair.target,
    baseUrl: digest(values.endpoints[0].baseUrl),
    model: digest(values.endpoints[0].model),
    effort: values.endpoints[0].reasoningEffort,
    prompt: digest(resolveTranslationSystemPrompt(values, pair)),
    text: digest(text),
  });
}

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

const values: TranslateSettingsValues = {
  endpoints: [{ baseUrl: "https://llm.example/v1", apiKey: "key", model: "mt",
    protocol: "chat-completions", reasoningEffort: "default" }],
  translationSystemPrompt: "",
  translationDomainContext: "",
  translationExtraRules: "",
  userLanguage: "en",
  agentLanguage: "de",
  innerAgentCommand: ["agent"],
  innerAgentEnv: {},
  claudeExecutablePath: "",
  claudeConfigDir: "",
  codexExecutablePath: "",
  translatePrompts: true,
  translateResponses: true,
  translateNotifications: false,
  translateReasoning: false,
  translateAllTimelines: false,
  translationContextEnabled: true,
  translationContextIdleMinutes: 30,
  translationContextMaxChars: 100_000,
  translationTimeoutMs: 5_000,
  uiLanguage: "system" as const,
};

interface Captured {
  body: { messages: Array<{ role: string; content: string }> } | null;
}

function translatingFetch(calls: Captured[], map: (text: string) => string): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    calls.push({ body });
    const user = body.messages.find((message) => message.role === "user");
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: map(unwrapTranslationInput(user?.content ?? "")) } }],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
}

describe("translate service", () => {
  it("passes CJK-free user text through untranslated for a CJK user and an English agent", async () => {
    const calls: Captured[] = [];
    const zhEn = { ...values, userLanguage: "zh-CN", agentLanguage: "en" };
    const translator = createTranslator({
      loadConfig: async () => zhEn,
      fetchFn: translatingFetch(calls, (text) => `EN:${text}`),
    });
    const english = "Refactor server/a.ts and report the changed files.";
    await expect(translator.translate(english, "user-to-agent")).resolves.toBe(english);
    // The cap guards the endpoint; a prompt the inner agent can take verbatim
    // must not fail just because it exceeds it.
    await expect(
      translator.translate("x".repeat(150_000), "user-to-agent"),
    ).resolves.toHaveLength(150_000);
    expect(calls).toHaveLength(0);
    await expect(translator.translate("修一下 server/a.ts", "user-to-agent")).resolves.toBe(
      "EN:修一下 server/a.ts",
    );
    await expect(translator.translate("Done.", "agent-to-user")).resolves.toBe("EN:Done.");
    expect(calls).toHaveLength(2);
    const german = createTranslator({
      loadConfig: async () => ({ ...zhEn, agentLanguage: "de" }),
      fetchFn: translatingFetch(calls, (text) => `DE:${text}`),
    });
    await expect(german.translate(english, "user-to-agent")).resolves.toBe(`DE:${english}`);
  });

  it("sends the language pair in the system prompt", async () => {
    const calls: Captured[] = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch(calls, (text) => `DE:${text}`),
    });
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("DE:Hello");
    expect(calls[0].body?.messages[0]).toEqual({
      role: "system",
      content: translationSystemPrompt({ source: "en", target: "de" }),
    });
    // The source text travels wrapped in the input-delimiter tags, framed by
    // the task line and the closing reminder.
    expect(calls[0].body?.messages[1]).toEqual({
      role: "user",
      content: requestFor("Hello", "user-to-agent"),
    });
  });

  it("appends the domain context to the prompt and invalidates the cache when it changes", async () => {
    const calls: Captured[] = [];
    let current = { ...values, translationDomainContext: "coding assistant chat" };
    const translator = createTranslator({
      loadConfig: async () => current,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await translator.translate("Hello", "user-to-agent");
    expect(calls[0].body?.messages[0]?.content).toContain(
      "Domain context: coding assistant chat",
    );
    // Same context: served from cache without a second endpoint call.
    await translator.translate("Hello", "user-to-agent");
    expect(calls).toHaveLength(1);
    // Editing the context changes the effective prompt, so the cache misses.
    current = { ...values, translationDomainContext: "legal documents" };
    await translator.translate("Hello", "user-to-agent");
    expect(calls).toHaveLength(2);
    expect(calls[1].body?.messages[0]?.content).toContain("Domain context: legal documents");
  });

  it("resolves the {context} placeholder in a custom system prompt", async () => {
    const calls: Captured[] = [];
    const translator = createTranslator({
      loadConfig: async () => ({
        ...values,
        translationSystemPrompt: "Custom {source} -> {target} engine for {context}.",
        translationDomainContext: "coding assistant chat",
      }),
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await translator.translate("Hello", "user-to-agent");
    expect(calls[0].body?.messages[0]).toEqual({
      role: "system",
      content: "Custom en -> de engine for coding assistant chat.",
    });
  });

  it("reverses the pair for agent-to-user translations", () => {
    expect(resolveLanguagePair(values, "agent-to-user")).toEqual({ source: "de", target: "en" });
    expect(resolveLanguagePair(values, "user-to-agent")).toEqual({ source: "en", target: "de" });
    expect(translationSystemPrompt(resolveLanguagePair(values, "agent-to-user"))).toContain(
      "from de to en",
    );
  });

  it("caches per direction and text", async () => {
    const calls: Captured[] = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await translator.translate("Hello", "user-to-agent");
    await translator.translate("Hello", "user-to-agent");
    await translator.translate("Hello", "agent-to-user");
    expect(calls).toHaveLength(2);
  });

  it("looks up cached translations without fetching misses or using stale settings", async () => {
    const calls: Captured[] = [];
    let current = values;
    const translator = createTranslator({
      loadConfig: async () => current,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await expect(translator.getCachedTranslation("Hello", "agent-to-user")).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
    await translator.translate("Hello", "agent-to-user");
    await expect(translator.getCachedTranslation("Hello", "agent-to-user")).resolves.toBe("T:Hello");
    await expect(translator.getCachedTranslation("Hello", "user-to-agent")).resolves.toBeUndefined();
    for (const changed of [
      { endpoints: [{ ...values.endpoints[0], model: "other" }] },
      { agentLanguage: "fr" },
      { translationDomainContext: "legal documents" },
      { endpoints: [{ ...values.endpoints[0], reasoningEffort: "high" as const }] },
    ]) {
      current = { ...values, ...changed };
      await expect(translator.getCachedTranslation("Hello", "agent-to-user")).resolves.toBeUndefined();
    }
    current = values;
    await expect(translator.getCachedTranslation("Hello", "agent-to-user")).resolves.toBe("T:Hello");
    await expect(translator.getCachedTranslation(" ", "agent-to-user")).resolves.toBe(" ");
    await expect(translator.getCachedTranslation("x".repeat(100_001), "agent-to-user")).rejects.toThrow("limit");
    expect(calls).toHaveLength(1);
  });

  it("keeps cache-only lookups within the configured session scope", async () => {
    const calls: Captured[] = [];
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: contextFetch(calls),
      context,
    });
    await translator.translate("Hello", "agent-to-user", { contextKey: "source" });
    await expect(translator.getCachedTranslation("Hello", "agent-to-user", { contextKey: "source" }))
      .resolves.toBe("T:Hello");
    await expect(translator.getCachedTranslation("Hello", "agent-to-user", { contextKey: "fork" }))
      .resolves.toBeUndefined();
    await expect(translator.getCachedTranslation("Hello", "agent-to-user")).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(context.snapshot("source", "agent-to-user", { hardCapChars: 100_000 }).turns).toHaveLength(1);
  });

  it("keeps only the most recently used entries", async () => {
    const calls: Captured[] = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
      cacheStore: createMemoryTranslationCacheStore({ maxEntries: 1 }),
    });
    await translator.translate("a", "user-to-agent");
    await translator.translate("b", "user-to-agent");
    await translator.translate("a", "user-to-agent");
    expect(calls).toHaveLength(3);
  });

  it("serves translations from the persistent cache across translator instances", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "translate-store-"));
    tempRoots.push(directory);
    const firstStore = createPersistentTranslationCacheStore({ directory });
    await firstStore.ready();
    const firstCalls: Captured[] = [];
    const first = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch(firstCalls, (text) => `T:${text}`),
      cacheStore: firstStore,
    });
    await expect(first.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    expect(firstCalls).toHaveLength(1);
    await firstStore.flush();

    // A fresh translator over the same directory (the reopened-session case)
    // must not bill the endpoint again.
    const secondStore = createPersistentTranslationCacheStore({ directory });
    await secondStore.ready();
    const secondCalls: Captured[] = [];
    const second = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch(secondCalls, (text) => `T:${text}`),
      cacheStore: secondStore,
    });
    await expect(second.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    expect(secondCalls).toHaveLength(0);
  });

  it("serves pre-upgrade cache entries written before the key carried protocol and scope", async () => {
    const store = createMemoryTranslationCacheStore();
    store.set(legacyCacheKeyFor("Hello", "user-to-agent"), "OLD:Hello");
    const calls: Captured[] = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
      cacheStore: store,
    });
    // Session context is enabled in `values`, so the lookup asks for a scoped
    // key; the pre-upgrade entry was written before scope existed.
    await expect(
      translator.translate("Hello", "user-to-agent", { contextKey: "agent-1" }),
    ).resolves.toBe("OLD:Hello");
    await expect(translator.getCachedTranslation("Hello", "user-to-agent")).resolves.toBe("OLD:Hello");
    expect(calls).toHaveLength(0);
  });

  it("sends a custom system prompt and invalidates the cache when it changes", async () => {
    const calls: Captured[] = [];
    let current = { ...values, translationSystemPrompt: "Custom {source} -> {target} engine." };
    const translator = createTranslator({
      loadConfig: async () => current,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await translator.translate("Hello", "user-to-agent");
    expect(calls[0].body?.messages[0]).toEqual({
      role: "system",
      content: "Custom en -> de engine.",
    });
    // Same prompt: served from cache without a second endpoint call.
    await translator.translate("Hello", "user-to-agent");
    expect(calls).toHaveLength(1);
    // Editing the prompt changes the output, so the cache must miss.
    current = { ...values, translationSystemPrompt: "Rewritten {source} -> {target} engine." };
    await translator.translate("Hello", "user-to-agent");
    expect(calls).toHaveLength(2);
    expect(calls[1].body?.messages[0]?.content).toBe("Rewritten en -> de engine.");
  });

  it("retranslates after the language pair, model, or endpoint changes", async () => {
    const calls: Captured[] = [];
    let current = values;
    const translator = createTranslator({
      loadConfig: async () => current,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await translator.translate("Hello", "user-to-agent");
    current = { ...values, agentLanguage: "fr" };
    await translator.translate("Hello", "user-to-agent");
    current = { ...values, endpoints: [{ ...values.endpoints[0], model: "mt-v2" }] };
    await translator.translate("Hello", "user-to-agent");
    current = { ...values, endpoints: [{ ...values.endpoints[0], reasoningEffort: "high" }] };
    await translator.translate("Hello", "user-to-agent");
    // Switching providers with the same model name must not reuse the other
    // endpoint's translations.
    current = { ...values, endpoints: [{ ...values.endpoints[0], baseUrl: "https://other.example/v1" }] };
    await translator.translate("Hello", "user-to-agent");
    expect(calls).toHaveLength(5);
    expect(calls[1].body?.messages[0]?.content).toContain("from en to fr");
    expect(calls[2].body?.messages[0]?.content).toContain("from en to de");
  });

  it("retranslates after the endpoint protocol changes", async () => {
    const calls: Array<{ responses: boolean }> = [];
    let current = values;
    const translator = createTranslator({
      loadConfig: async () => current,
      // Serves whichever shape the request's protocol implies.
      fetchFn: (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input?: unknown };
        const isResponses = Array.isArray(body.input);
        calls.push({ responses: isResponses });
        const payload = isResponses
          ? { output: [{ type: "message", content: [{ type: "output_text", text: "T:Hello" }] }] }
          : { choices: [{ message: { content: "T:Hello" } }] };
        return new Response(JSON.stringify(payload), { status: 200 });
      }) as typeof fetch,
    });
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    current = { ...values, endpoints: [{ ...values.endpoints[0], protocol: "responses" }] };
    // The protocol feeds the cache key: no stale chat-protocol hit.
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    expect(calls).toEqual([{ responses: false }, { responses: true }]);
  });

  it("uses the saved Fast preference for fresh translations and keeps cached results", async () => {
    const calls: Captured[] = [];
    let current = values;
    const translator = createTranslator({
      loadConfig: async () => current,
      fetchFn: translatingFetch(calls, (text) => `T:${text}`),
    });
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    current = { ...values, endpoints: [{ ...values.endpoints[0], fastMode: true }] };
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    await expect(translator.translate("Guten Tag", "agent-to-user")).resolves.toBe("T:Guten Tag");
    current = { ...values, endpoints: [{ ...values.endpoints[0], fastMode: false }] };
    await expect(translator.translate("Goodbye", "user-to-agent")).resolves.toBe("T:Goodbye");
    expect(calls).toHaveLength(3);
    expect(calls[0].body).not.toHaveProperty("service_tier");
    expect(calls[1].body).toHaveProperty("service_tier", "fast");
    expect(calls[2].body).not.toHaveProperty("service_tier");
  });

  it("passes blank fragments through without calling the endpoint", async () => {
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], () => ""),
    });
    await expect(translator.translate("   ", "user-to-agent")).resolves.toBe("   ");
  });

  it("rejects oversized fragments locally with an actionable, text-free hint", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const translator = createTranslator({ loadConfig: async () => values, fetchFn });
      const text = "private" + "x".repeat(99_994);
      const error = await translator.translate(text, "user-to-agent").catch(error => error);
      expect(error.message).toMatch(/Refusing to translate 100001 characters .*100000.*Split/);
      expect(classifyTranslationError(error)).toBe("fatal");
      expect(fetchFn).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join("")).not.toContain("private");
    } finally { warn.mockRestore(); }
  });

  it("returns the original text when response translation is disabled", async () => {
    const handler = createTranslateHandler({
      loadConfig: async () => ({ ...values, translateResponses: false }),
      fetchFn: translatingFetch([], () => ""),
    });
    await expect(handler({ text: "Guten Tag", direction: "agent-to-user" })).resolves.toEqual({
      text: "Guten Tag",
    });
  });

  it("still translates user-to-agent when response translation is disabled", async () => {
    const calls: Captured[] = [];
    const handler = createTranslateHandler({
      loadConfig: async () => ({ ...values, translateResponses: false }),
      fetchFn: translatingFetch(calls, (text) => `DE:${text}`),
    });
    await expect(handler({ text: "Hello", direction: "user-to-agent" })).resolves.toEqual({
      text: "DE:Hello",
    });
    expect(calls).toHaveLength(1);
  });

  it("returns the original text when prompt translation is disabled for user-to-agent", async () => {
    const calls: Captured[] = [];
    const handler = createTranslateHandler({
      loadConfig: async () => ({ ...values, translatePrompts: false }),
      fetchFn: translatingFetch(calls, () => "SHOULD NOT RUN"),
    });
    await expect(handler({ text: "Hello", direction: "user-to-agent" })).resolves.toEqual({
      text: "Hello",
    });
    expect(calls).toHaveLength(0);
  });
});

function sseData(content: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
}

/** Serves SSE for stream:true and JSON otherwise; streamMode flips behavior. */
function streamingFetch(
  calls: Array<{ stream: boolean }>,
  map: (text: string) => string,
  streamMode: "ok" | "refuse" | "fail" = "ok",
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    calls.push({ stream: body.stream === true });
    const user = body.messages.find((message) => message.role === "user");
    const text = map(unwrapTranslationInput(user?.content ?? ""));
    if (body.stream === true) {
      if (streamMode === "refuse") {
        return new Response("stream unsupported", { status: 400 });
      }
      if (streamMode === "fail") throw new Error("boom");
      const half = Math.ceil(text.length / 2);
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseData(text.slice(0, half))));
          controller.enqueue(encoder.encode(sseData(text.slice(half)) + "data: [DONE]\n\n"));
          controller.close();
        },
      });
      // Type-only cast; see sseResponse in llm-client.test.ts.
      return new Response(stream as unknown as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
      status: 200,
    });
  }) as typeof fetch;
}

async function waitForPoll(
  manager: ReturnType<typeof createTranslateStreamManager>,
  jobId: string,
  done: boolean,
): Promise<{ text: string; done: boolean }> {
  const deadline = Date.now() + 4_000;
  for (;;) {
    const result = await manager.poll({ jobId });
    if (result.done === done) return result;
    if (Date.now() > deadline) throw new Error("timed out waiting for poll state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("streaming translation jobs", () => {
  it("keeps joined prompt displays inside their translation memory epoch", async () => {
    const memoryStore = createMemoryTranslationCacheStore();
    memoryStore.set(CONTEXT_MEMORY_KEY_PREFIX + "agent-a", "Use financial terminology");
    memoryStore.set(CONTEXT_MEMORY_KEY_PREFIX + "agent-b", "Use river terminology");
    const context = createTranslationContextManager({ loadConfig: async () => values, memoryStore, sweepIntervalMs: 0 });
    const deps = { loadConfig: async () => values, context, cacheStore: createMemoryTranslationCacheStore(), fetchFn: async () => { throw new Error("Display must use its own prompt cache"); } };
    const translator = createTranslator(deps);
    const replay = createTranslator({ ...deps, fetchFn: translatingFetch([], () => "bank") });
    await replay.translate("financial bank", "agent-to-user", { contextKey: "agent-a" });
    await replay.translate("river bank", "agent-to-user", { contextKey: "agent-b" });
    await translator.rememberPromptDisplay([{ original: "bank", translated: "financial bank" }], { fromTranscript: true, contextKey: "agent-a" });
    await translator.rememberPromptDisplay([{ original: "bank", translated: "river bank" }], { fromTranscript: true, contextKey: "agent-b" });
    const handler = createTranslateHandler(deps);
    await expect(handler({ text: "bank", direction: "user-to-agent", sessionKey: "agent-a" })).resolves.toEqual({ text: "financial bank" });
    await expect(handler({ text: "bank", direction: "user-to-agent", sessionKey: "agent-b" })).resolves.toEqual({ text: "river bank" });
    context.dispose();
  });

  it("reuses combined prompt-time translations, including slash commands and attachments", async () => {
    const calls: Array<{ stream: boolean }> = [];
    const deps = { loadConfig: async () => values, cacheStore: createMemoryTranslationCacheStore(), fetchFn: streamingFetch(calls, (text) => `DE:${text}`) };
    const translator = createTranslator(deps);
    const attachment = JSON.stringify({ type: "file", mimeType: "text/plain", name: "notes.txt" });
    const fragments = [
      { original: "/ask Hello", translated: "/ask DE:Hello" },
      { original: attachment, translated: attachment },
      { original: "World", translated: "DE:World" },
    ];
    const producer = createTranslator({ ...deps, fetchFn: translatingFetch([], text => "DE:" + text) });
    for (const text of ["Hello", "World"]) await producer.translate(text, "user-to-agent");
    await translator.rememberPromptDisplay(fragments, { fromTranscript: true });
    const manager = createTranslateStreamManager(deps);
    const full = await manager.start({ text: `Hello\n${attachment}\nWorld`, direction: "user-to-agent", sessionKey: "agent-1" });
    await expect(manager.poll(full)).resolves.toEqual({ text: `DE:Hello\n${attachment}\nDE:World`, done: true });
    const plain = await manager.start({ text: "Hello\nWorld", direction: "user-to-agent", sessionKey: "agent-1" });
    await expect(manager.poll(plain)).resolves.toEqual({ text: "DE:Hello\nDE:World", done: true });
    await expect(createTranslateHandler(deps)({ text: "Hello\nWorld", direction: "user-to-agent" })).resolves.toEqual({ text: "DE:Hello\nDE:World" });
    expect(calls).toEqual([]);
    manager.dispose();
  });

  it("preserves embedded attachment JSON on a cold display cache", async () => {
    const calls: Captured[] = [];
    const attachment = JSON.stringify({ type: "file", mimeType: "text/plain", name: "notes.txt" });
    const handler = createTranslateHandler({ loadConfig: async () => values, fetchFn: translatingFetch(calls, (text) => `DE:${text}`) });
    await expect(handler({ text: `Hello\n${attachment}\nWorld`, direction: "user-to-agent" })).resolves.toEqual({ text: `DE:Hello\n${attachment}\nDE:World` });
    expect(calls.map((call) => unwrapTranslationInput(call.body?.messages.at(-1)?.content ?? ""))).toEqual(["Hello", "World"]);
  });

  it("preserves embedded attachments while streaming from a cold display cache", async () => {
    const calls: Array<{ stream: boolean }> = [];
    const attachment = JSON.stringify({ type: "file", mimeType: "text/plain", name: "notes.txt" });
    const manager = createTranslateStreamManager({ loadConfig: async () => values, fetchFn: streamingFetch(calls, (text) => `DE:${text}`) }, { coalesceDelayMs: 0 });
    const { jobId } = await manager.start({ text: `Hello\n${attachment}\nWorld`, direction: "user-to-agent" });
    await expect(waitForPoll(manager, jobId, true)).resolves.toEqual({ text: `DE:Hello\n${attachment}\nDE:World`, done: true });
    expect(calls).toEqual([{ stream: true }, { stream: true }]);
    manager.dispose();
  });

  it("translates the unary path with one bounded plain completion, no stream attempt", async () => {
    const calls: Array<{ stream: boolean }> = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: streamingFetch(calls, (text) => `DE:${text}`),
    });
    // Nobody consumes deltas on the fail-closed path: a stream attempt would
    // only double the worst case past translationTimeoutMs on a refusal.
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("DE:Hello");
    expect(calls).toEqual([{ stream: false }]);
  });

  it("streams partial text before completing", async () => {
    const calls: Array<{ stream: boolean }> = [];
    const manager = createTranslateStreamManager({
      loadConfig: async () => values,
      fetchFn: streamingFetch(calls, (text) => `DE:${text}`),
    });
    const { jobId } = await manager.start({ text: "Hello", direction: "agent-to-user" });
    const final = await waitForPoll(manager, jobId, true);
    expect(final.text).toBe("DE:Hello");
    expect(calls).toEqual([{ stream: true }]);
    // A completed job is single-shot: the terminal poll consumes it.
    await expect(manager.poll({ jobId })).rejects.toThrow(/Unknown translation job/);
  });

  it("promotes an existing slash-suffixed cache entry before the settings URL changes", async () => {
    const config = { ...values, endpoints: [{ ...values.endpoints[0], baseUrl: values.endpoints[0].baseUrl + "/" }] };
    const cacheStore = createMemoryTranslationCacheStore();
    const old = JSON.parse(legacyCacheKeyFor("Hello", "user-to-agent"));
    old.baseUrl = createHash("sha256").update(config.endpoints[0].baseUrl).digest("hex");
    cacheStore.set(JSON.stringify(old), "Hallo");
    const tr = createTranslator({ loadConfig: async () => config, cacheStore });
    expect(await tr.getCachedTranslation("Hello", "user-to-agent")).toBe("Hallo");
    config.endpoints[0].baseUrl = values.endpoints[0].baseUrl;
    expect(await tr.getCachedTranslation("Hello", "user-to-agent")).toBe("Hallo");
  });

  it.each(["", "/"])("promotes a legacy backup and its routed display with primary suffix %j", async suffix => {
    const endpoint = { baseUrl: "https://backup.example/v1/", protocol: "chat-completions" as const, model: "m", apiKey: "" };
    const primary = { ...values.endpoints[0], baseUrl: values.endpoints[0].baseUrl + suffix };
    const config = { ...values, endpoints: [primary, endpoint] };
    const cacheStore = createMemoryTranslationCacheStore();
    const tr = createTranslator({ loadConfig: async () => config, cacheStore, providerFor: () => "translate-claude" });
    const prefix = "claude:backup:" + createHash("sha256")
      .update(JSON.stringify([endpoint.baseUrl, endpoint.model, endpoint.protocol])).digest("hex") + ":";
    const key = JSON.parse(legacyCacheKeyFor("Hello", "user-to-agent"));
    key.baseUrl = createHash("sha256").update(primary.baseUrl).digest("hex");
    const { effort, prompt, text, ...fields } = key;
    const rawKey = JSON.stringify({ ...fields, protocol: values.endpoints[0].protocol, effort, prompt, text });
    cacheStore.set(prefix + rawKey, "Hallo");
    cacheStore.set("routed:prompt-display:v1:" + rawKey, JSON.stringify({ providers: [prefix], display: "Hallo" }));
    for (const url of ["https://backup.example/v1/", "https://backup.example/v1"]) {
      endpoint.baseUrl = url;
      expect(await tr.getCachedTranslation("Hello", "user-to-agent")).toBe("Hallo");
      expect(await tr.restorePromptDisplay("Hello")).toBe("Hallo");
    }
    config.endpoints = [...values.endpoints];
    expect(await tr.getCachedTranslation("Hello", "user-to-agent")).toBeUndefined();
    expect(await tr.restorePromptDisplay("Hello")).toBeUndefined();
  });

  it("serves cache hits without touching the endpoint", async () => {
    const calls: Array<{ stream: boolean }> = [];
    const cacheStore = createMemoryTranslationCacheStore();
    const deps = {
      loadConfig: async () => values,
      fetchFn: streamingFetch(calls, (text) => `DE:${text}`),
      cacheStore,
    };
    const first = createTranslateStreamManager(deps);
    const started = await first.start({ text: "Hello", direction: "agent-to-user" });
    await waitForPoll(first, started.jobId, true);
    expect(calls).toEqual([{ stream: true }]);
    // A second manager over the same store serves the warmed entry: the
    // first poll already carries the full text.
    const second = createTranslateStreamManager(deps);
    const retry = await second.start({ text: "Hello", direction: "agent-to-user" });
    await expect(waitForPoll(second, retry.jobId, true)).resolves.toEqual({
      text: "DE:Hello",
      done: true,
    });
    expect(calls).toEqual([{ stream: true }]);
  });

  it("falls back to a plain completion when the stream is refused", async () => {
    const calls: Array<{ stream: boolean }> = [];
    const manager = createTranslateStreamManager({
      loadConfig: async () => values,
      fetchFn: streamingFetch(calls, (text) => `DE:${text}`, "refuse"),
    });
    const { jobId } = await manager.start({ text: "Hello", direction: "agent-to-user" });
    const final = await waitForPoll(manager, jobId, true);
    expect(final.text).toBe("DE:Hello");
    expect(calls).toEqual([{ stream: true }, { stream: false }]);
  });

  it("surfaces endpoint errors through poll", async () => {
    const manager = createTranslateStreamManager({
      loadConfig: async () => values,
      fetchFn: (async () => {
        throw new Error("down");
      }) as typeof fetch,
    });
    const { jobId } = await manager.start({ text: "Hello", direction: "agent-to-user" });
    await expect(waitForPoll(manager, jobId, true)).rejects.toThrow(/down/);
  });

  it("rejects unknown jobs and oversized text", async () => {
    const manager = createTranslateStreamManager({
      loadConfig: async () => values,
      fetchFn: streamingFetch([], (text) => text),
    });
    await expect(manager.poll({ jobId: "nope" })).rejects.toThrow(/Unknown translation job/);
    await expect(
      manager.start({ text: "x".repeat(100_001), direction: "agent-to-user" }),
    ).rejects.toThrow(/Refusing to translate/);
  });

  it("returns the original text when response translation is disabled", async () => {
    const manager = createTranslateStreamManager({
      loadConfig: async () => ({ ...values, translateResponses: false }),
      fetchFn: streamingFetch([], () => ""),
    });
    const { jobId } = await manager.start({ text: "Guten Tag", direction: "agent-to-user" });
    await expect(manager.poll({ jobId })).resolves.toEqual({ text: "Guten Tag", done: true });
  });

  it("still streams user-to-agent when response translation is disabled", async () => {
    const manager = createTranslateStreamManager({
      loadConfig: async () => ({ ...values, translateResponses: false }),
      fetchFn: streamingFetch([], (text) => `DE:${text}`),
    });
    const { jobId } = await manager.start({ text: "Hello", direction: "user-to-agent" });
    await expect(waitForPoll(manager, jobId, true)).resolves.toMatchObject({
      text: "DE:Hello",
      done: true,
    });
  });

  it("returns the original text when prompt translation is disabled for user-to-agent", async () => {
    const manager = createTranslateStreamManager({
      loadConfig: async () => ({ ...values, translatePrompts: false }),
      fetchFn: streamingFetch([], () => "SHOULD NOT RUN"),
    });
    const { jobId } = await manager.start({ text: "Hello", direction: "user-to-agent" });
    await expect(manager.poll({ jobId })).resolves.toEqual({ text: "Hello", done: true });
  });
});

describe("user original restoration", () => {
  it("records the reverse entry on a fresh translation and restores it", async () => {
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], (text) => `T:${text}`),
    });
    await expect(translator.translate("Hello", "user-to-agent")).resolves.toBe("T:Hello");
    expect(translator.restoreOriginalFragment("T:Hello")).toBe("Hello");
  });

  it("records the reverse entry on the cache-hit path and matches trimmed lookups", async () => {
    const cacheStore = createMemoryTranslationCacheStore();
    const first = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], (text) => `T:${text}`),
      cacheStore,
    });
    await first.translate("  Hello  ", "user-to-agent");
    // A second translator over the same store takes the cache-hit path: it
    // must not bill the endpoint and must still restore the original.
    const second = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], () => {
        throw new Error("must not bill the endpoint on a cache hit");
      }),
      cacheStore,
    });
    await expect(second.translate("  Hello  ", "user-to-agent")).resolves.toBe("T:  Hello  ");
    expect(second.restoreOriginalFragment("T:  Hello  ")).toBe("  Hello  ");
    // Replayed transcript blocks are trimmed on read; the lookup tolerates it.
    expect(second.restoreOriginalFragment("   T:  Hello   ")).toBe("  Hello  ");
  });

  it("ignores agent-to-user translations and misses", async () => {
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], (text) => `T:${text}`),
    });
    await translator.translate("Hallo", "agent-to-user");
    expect(translator.restoreOriginalFragment("T:Hallo")).toBeUndefined();
    expect(translator.restoreOriginalFragment("never seen")).toBeUndefined();
    expect(translator.restoreOriginalFragment("   ")).toBeUndefined();
  });

  it("persists reverse entries across instances (the reopened-session case)", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "translate-reverse-"));
    tempRoots.push(directory);
    const firstStore = createPersistentTranslationCacheStore({ directory });
    await firstStore.ready();
    const first = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], (text) => `T:${text}`),
      cacheStore: firstStore,
    });
    await first.translate("Hello", "user-to-agent");
    await firstStore.flush();
    const secondStore = createPersistentTranslationCacheStore({ directory });
    await secondStore.ready();
    const second = createTranslator({
      loadConfig: async () => values,
      fetchFn: translatingFetch([], () => {
        throw new Error("must not bill the endpoint after a restart");
      }),
      cacheStore: secondStore,
    });
    expect(second.restoreOriginalFragment("T:Hello")).toBe("Hello");
  });
});

/** Fixed-memory answer for the idle-compaction endpoint call. */
function compactionFetch(memory: string): typeof fetch {
  return (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: memory } }] }), {
      status: 200,
    })) as typeof fetch;
}

/** Maps over the LAST user message, so transcript turns don't confuse it. */
function contextFetch(calls: Captured[]): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    calls.push({ body });
    const lastUser = body.messages.filter((message) => message.role === "user").at(-1);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: `T:${unwrapTranslationInput(lastUser?.content ?? "")}` } }],
      }),
      { status: 200 },
    );
  }) as typeof fetch;
}

describe("session translation context", () => {
  it("conditions later translations on the session's prior turns", async () => {
    const calls: Captured[] = [];
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: contextFetch(calls),
      context,
    });
    await expect(
      translator.translate("Hello", "user-to-agent", { contextKey: "s" }),
    ).resolves.toBe("T:Hello");
    await expect(
      translator.translate("World", "user-to-agent", { contextKey: "s" }),
    ).resolves.toBe("T:World");
    expect(calls).toHaveLength(2);
    // The second request carries the committed first exchange, wrapped source
    // and all, between the system prompt and the new input. Only the new input
    // carries the request frame; the replayed turn keeps the bare wrapper.
    expect(calls[1].body?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(calls[1].body?.messages[1]?.content).toBe(wrapTranslationInput("Hello"));
    expect(calls[1].body?.messages[2]?.content).toBe("T:Hello");
    expect(calls[1].body?.messages[3]?.content).toBe(requestFor("World", "user-to-agent"));
    // Another session stays standalone.
    await translator.translate("Hola", "user-to-agent", { contextKey: "other" });
    expect(calls[2].body?.messages).toHaveLength(2);
  });

  it("serves cache hits without re-recording them into the transcript", async () => {
    const calls: Captured[] = [];
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: contextFetch(calls),
      context,
    });
    await translator.translate("Hello", "user-to-agent", { contextKey: "s" });
    // Cache hit: no endpoint call, and no duplicate transcript entry.
    await translator.translate("Hello", "user-to-agent", { contextKey: "s" });
    expect(calls).toHaveLength(1);
    expect(context.snapshot("s", "user-to-agent", { hardCapChars: 100_000 }).turns).toHaveLength(1);
  });

  it("folds the compacted memory into the request and scopes the cache by session", async () => {
    const calls: Captured[] = [];
    const memoryStore = createMemoryTranslationCacheStore();
    memoryStore.set(`${CONTEXT_MEMORY_KEY_PREFIX}s-mem`, "cloud = Wolke");
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      memoryStore,
      sweepIntervalMs: 0,
    });
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: contextFetch(calls),
      cacheStore: createMemoryTranslationCacheStore(),
      context,
    });
    await translator.translate("Hello", "user-to-agent", { contextKey: "s-mem" });
    expect(calls[0].body?.messages[0]?.content).toContain("cloud = Wolke");
    // Same session, same memory: served from cache.
    await translator.translate("Hello", "user-to-agent", { contextKey: "s-mem" });
    expect(calls).toHaveLength(1);
    // Another session must not inherit this session's memory-conditioned
    // result: the session scope keeps its own cache namespace. The scope —
    // not the (volatile) memory digest — provides that namespace, so a later
    // compaction of this session does not evict what it already cached.
    await translator.translate("Hello", "user-to-agent", { contextKey: "fresh" });
    expect(calls).toHaveLength(2);
    // Standalone translations live in a third namespace.
    await translator.translate("Hello", "user-to-agent");
    expect(calls).toHaveLength(3);
  });

  it("keeps serving cached display translations after compaction rewrites the memory", async () => {
    const calls: Captured[] = [];
    const compactable: TranslateSettingsValues = {
      ...values,
      translationContextIdleMinutes: 1,
      translationContextMaxChars: 100,
    };
    const memoryStore = createMemoryTranslationCacheStore();
    const clock = { at: 1_000_000 };
    const context = createTranslationContextManager({
      loadConfig: async () => compactable,
      memoryStore,
      now: () => clock.at,
      sweepIntervalMs: 0,
      fetchFn: compactionFetch("MEM: distilled glossary"),
    });
    const translator = createTranslator({
      loadConfig: async () => compactable,
      fetchFn: contextFetch(calls),
      cacheStore: createMemoryTranslationCacheStore(),
      context,
    });

    await expect(
      translator.translate("Same reply", "agent-to-user", { contextKey: "agent-1" }),
    ).resolves.toBe("T:Same reply");
    // Hot cache while the memory is unchanged.
    await expect(
      translator.translate("Same reply", "agent-to-user", { contextKey: "agent-1" }),
    ).resolves.toBe("T:Same reply");
    expect(calls).toHaveLength(1);

    // The session outgrows the compaction threshold, then idles out.
    for (let index = 0; index < 20; index += 1) {
      context.record(
        "agent-1",
        "agent-to-user",
        `source-${index}`.padEnd(50, "x"),
        `target-${index}`.padEnd(50, "y"),
      );
    }
    clock.at += 10 * 60_000;
    await context.sweep();
    expect(memoryStore.get(`${CONTEXT_MEMORY_KEY_PREFIX}agent-1`)).toBe("MEM: distilled glossary");

    // Reopening the session must not re-bill text that was already
    // translated once: the session scope keeps the entry addressable even
    // though the memory digest behind it changed.
    await expect(
      translator.translate("Same reply", "agent-to-user", { contextKey: "agent-1" }),
    ).resolves.toBe("T:Same reply");
    expect(calls).toHaveLength(1);
  });

  it("keeps restoring joined prompt displays after compaction rewrites the memory", async () => {
    const compactable: TranslateSettingsValues = {
      ...values,
      translationContextIdleMinutes: 1,
      translationContextMaxChars: 100,
    };
    const memoryStore = createMemoryTranslationCacheStore();
    const clock = { at: 1_000_000 };
    const context = createTranslationContextManager({
      loadConfig: async () => compactable,
      memoryStore,
      now: () => clock.at,
      sweepIntervalMs: 0,
      fetchFn: compactionFetch("MEM: distilled glossary"),
    });
    const translator = createTranslator({
      loadConfig: async () => compactable,
      fetchFn: translatingFetch([], text => "T:" + text),
      cacheStore: createMemoryTranslationCacheStore(),
      context,
    });

    await translator.translate("Same prompt", "user-to-agent", { contextKey: "agent-1" });
    await translator.rememberPromptDisplay(
      [{ original: "Same prompt", translated: "T:Same prompt" }],
      { fromTranscript: true, contextKey: "agent-1" },
    );
    await expect(
      translator.restorePromptDisplay("Same prompt", { contextKey: "agent-1" }),
    ).resolves.toBe("T:Same prompt");

    for (let index = 0; index < 20; index += 1) {
      context.record(
        "agent-1",
        "user-to-agent",
        `source-${index}`.padEnd(50, "x"),
        `target-${index}`.padEnd(50, "y"),
      );
    }
    clock.at += 10 * 60_000;
    await context.sweep();
    expect(memoryStore.get(`${CONTEXT_MEMORY_KEY_PREFIX}agent-1`)).toBe("MEM: distilled glossary");

    await expect(
      translator.restorePromptDisplay("Same prompt", { contextKey: "agent-1" }),
    ).resolves.toBe("T:Same prompt");
  });

  it("restores a prompt display written under a different session scope", async () => {
    // The ACP proxy keys the prompt path by its inner ACP session id (its
    // connector cannot see the paseo agent id) while the client display path
    // keys by the agent id. The scope-free mirror keeps such a prompt's
    // translation restorable instead of re-translating it on every open.
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const deps = {
      loadConfig: async () => values,
      context,
      cacheStore: createMemoryTranslationCacheStore(),
      fetchFn: async () => {
        throw new Error("a restorable prompt must not be re-translated");
      },
    };
    const translator = createTranslator(deps);
    const replay = createTranslator({ ...deps, fetchFn: translatingFetch([], () => "Same prompt") });
    await replay.translate("T:Same prompt", "agent-to-user", { contextKey: "inner-acp-session" });
    await replay.translate("T:own prompt", "agent-to-user", { contextKey: "agent-1" });
    await translator.rememberPromptDisplay(
      [{ original: "Same prompt", translated: "T:Same prompt" }],
      { fromTranscript: true, contextKey: "inner-acp-session" },
    );
    const handler = createTranslateHandler(deps);
    await expect(
      handler({ text: "Same prompt", direction: "user-to-agent", sessionKey: "agent-1" }),
    ).resolves.toEqual({ text: "T:Same prompt" });
    // The session's own scope still wins when it is addressable.
    await translator.rememberPromptDisplay(
      [{ original: "Same prompt", translated: "T:own prompt" }],
      { fromTranscript: true, contextKey: "agent-1" },
    );
    await expect(
      handler({ text: "Same prompt", direction: "user-to-agent", sessionKey: "agent-1" }),
    ).resolves.toEqual({ text: "T:own prompt" });
  });

  it("stays standalone when the setting is off or no context key is passed", async () => {
    const calls: Captured[] = [];
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const disabled = createTranslator({
      loadConfig: async () => ({ ...values, translationContextEnabled: false }),
      fetchFn: contextFetch(calls),
      context,
    });
    await disabled.translate("Hello", "user-to-agent", { contextKey: "s" });
    expect(calls[0].body?.messages).toHaveLength(2);
    expect(context.snapshot("s", "user-to-agent", { hardCapChars: 100_000 }).turns).toHaveLength(0);

    const noKey = createTranslator({
      loadConfig: async () => values,
      fetchFn: contextFetch(calls),
      context,
    });
    await noKey.translate("World", "user-to-agent");
    expect(calls[1].body?.messages).toHaveLength(2);
  });

  it("omits the session cache hint only for the official AI Studio chat host", async () => {
    const config = { ...values, endpoints: [{ ...values.endpoints[0],
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", model: "gemini-3.8-flash" }], translationContextEnabled: true };
    const loadConfig = async () => config;
    const calls: Record<string, unknown>[] = [];
    const translator = createTranslator({
      loadConfig, context: createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 }),
      promptCacheKeys: createPromptCacheKeyManager(createMemoryTranslationCacheStore()),
      fetchFn: async (_, init) => {
        calls.push(JSON.parse(String(init?.body)));
        return Response.json({ choices: [{ message: { content: "Hallo" } }] });
      },
    });
    await translator.translate("Hello", "user-to-agent", { contextKey: "agent-a" });
    expect(calls[0]).toMatchObject({ model: "gemini-3.8-flash" });
    expect(calls[0]).not.toHaveProperty("prompt_cache_key");
    config.endpoints[0].baseUrl = "https://generativelanguage.googleapis.com.example/v1";
    await translator.translate("Hi there", "user-to-agent", { contextKey: "agent-b" });
    expect(calls[1]?.prompt_cache_key).toBe(derivePromptCacheKey("agent-b"));
  });

  it("does not promote a backup to receive the primary cache hint for an unsupported language pair", async () => {
    const loadConfig = async () => ({
      ...values, userLanguage: "en-US", agentLanguage: "fr",
      endpoints: [{ protocol: "google-nmt" as const, model: "nmt", apiKey: "test", baseUrl: GOOGLE_NMT_URL }, ...values.endpoints],
    });
    const calls: Captured[] = [];
    const context = createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 });
    const translator = createTranslator({
      loadConfig, context, providerFor: () => "translate-claude",
      promptCacheKeys: createPromptCacheKeyManager(createMemoryTranslationCacheStore()),
      fetchFn: translatingFetch(calls, () => "Bonjour"),
    });
    await expect(translator.translate("Hello", "user-to-agent", { contextKey: "agent" })).resolves.toBe("Bonjour");
    expect(calls[0].body).not.toHaveProperty("prompt_cache_key");
    context.dispose();
  });

  it("sends one prompt_cache_key per session and follows a manual override", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown> & {
        messages: Array<{ role: string; content: string }>;
      };
      bodies.push(body);
      const lastUser = body.messages.filter((message) => message.role === "user").at(-1);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `T:${unwrapTranslationInput(lastUser?.content ?? "")}` } }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const promptCacheKeys = createPromptCacheKeyManager(createMemoryTranslationCacheStore());
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn,
      context,
      promptCacheKeys,
    });

    await translator.translate("Hello", "user-to-agent", { contextKey: "agent-a" });
    expect(bodies[0]?.prompt_cache_key).toBe(derivePromptCacheKey("agent-a"));

    // A different session gets a different key; a standalone translation (no
    // replayable prefix) sends none.
    await translator.translate("World", "user-to-agent", { contextKey: "agent-b" });
    expect(bodies[1]?.prompt_cache_key).toBe(derivePromptCacheKey("agent-b"));
    await translator.translate("Standalone", "user-to-agent");
    expect(bodies[2] !== undefined && "prompt_cache_key" in bodies[2]).toBe(false);

    // A pinned key replaces the derived one on the very next request.
    promptCacheKeys.configure("agent-a", { key: "shared-prefix" });
    await translator.translate("Third", "user-to-agent", { contextKey: "agent-a" });
    expect(bodies[3]?.prompt_cache_key).toBe("shared-prefix");
  });
});

interface DisplayCall {
  stream: boolean;
  user: string;
  system: string;
}

/**
 * Stream-capable fetch that maps either a single unwrap or a tagged batch
 * (re-emitting the same item tags so parseTranslationBatch can split).
 */
function displayFetch(
  calls: DisplayCall[],
  map: (text: string) => string,
  mode: "ok" | "unparseable" = "ok",
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    const lastUser = body.messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
    const system = body.messages.find((message) => message.role === "system")?.content ?? "";
    calls.push({ stream: body.stream === true, user: lastUser, system });
    const inner = unwrapTranslationInput(lastUser);
    const nonceMatch = /<ti n="([0-9a-f]+)" i="0">/.exec(inner);
    let text: string;
    if (nonceMatch !== null && mode === "unparseable") {
      text = "I refuse to use the tags.";
    } else if (nonceMatch !== null) {
      const nonce = nonceMatch[1] ?? "";
      let count = 0;
      while (inner.includes(translationItemOpen(nonce, count))) count += 1;
      const parsed = parseTranslationBatch(inner, count, nonce);
      if (parsed === null) throw new Error("test fixture could not parse batch input");
      text = parsed
        .map(
          (item, index) =>
            `${translationItemOpen(nonce, index)}\n${map(item)}\n${translationItemClose(nonce, index)}`,
        )
        .join("\n");
    } else {
      text = map(inner);
    }
    if (body.stream === true) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sseData(text) + "data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream as unknown as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
      status: 200,
    });
  }) as typeof fetch;
}

describe("display translation batching", () => {
  it("shows each failed item its own route without leaking input, endpoints or credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetchFn = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(new Response("private response", { status: 429 }))
        .mockResolvedValueOnce(new Response("private response", { status: 503 }))
        .mockResolvedValueOnce(new Response("private response", { status: 401 }));
      const manager = createTranslateStreamManager({
        loadConfig: async () => ({ ...values, endpoints: [
          { protocol: "google-nmt", baseUrl: GOOGLE_NMT_URL, model: "nmt", apiKey: "private-key" },
          { ...values.endpoints[0], protocol: "responses", name: "private label" },
          values.endpoints[0],
        ] }),
        providerFor: () => "translate-claude", fetchFn,
      }, { coalesceDelayMs: 10 });
      const jobs = await Promise.all(["private text", "文".repeat(32_000)].map(text =>
        manager.start({ text, direction: "agent-to-user", sessionKey: "s" })));
      const errors = await Promise.all(jobs.map(job => waitForPoll(manager, job.jobId, true).catch(String)));
      expect(errors[0]).toMatch(/#1 google-nmt: HTTP 429.*#2 responses: HTTP 503.*#3 chat-completions: HTTP 401 authentication failed/);
      expect(errors[1]).toMatch(/#1 google-nmt: line over request limit.*#2 responses: HTTP 503.*#3 chat-completions: HTTP 401/);
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/chars=32000 .*request limit.*503.*401.*ms/));
      expect(JSON.stringify([errors, warn.mock.calls])).not.toMatch(/private|文|llm.example|googleapis/);
    } finally { warn.mockRestore(); }
  });

  it("packs concurrent same-session stream jobs into one endpoint call", async () => {
    const calls: DisplayCall[] = [];
    const manager = createTranslateStreamManager(
      {
        loadConfig: async () => values,
        fetchFn: displayFetch(calls, (text) => `DE:${text}`),
      },
      { coalesceDelayMs: 20 },
    );
    const [first, second] = await Promise.all([
      manager.start({ text: "Hello", direction: "agent-to-user", sessionKey: "s" }),
      manager.start({ text: "World", direction: "agent-to-user", sessionKey: "s" }),
    ]);
    const [hello, world] = await Promise.all([
      waitForPoll(manager, first.jobId, true),
      waitForPoll(manager, second.jobId, true),
    ]);
    expect(hello.text).toBe("DE:Hello");
    expect(world.text).toBe("DE:World");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.stream).toBe(true);
    expect(calls[0]?.system).toContain(TRANSLATION_BATCH_ADDENDUM);
    expect(calls[0]?.user).toContain("<ti n=");
  });

  it("does not coalesce jobs from different sessions", async () => {
    const calls: DisplayCall[] = [];
    const manager = createTranslateStreamManager(
      {
        loadConfig: async () => values,
        fetchFn: displayFetch(calls, (text) => `DE:${text}`),
      },
      { coalesceDelayMs: 20 },
    );
    const [first, second] = await Promise.all([
      manager.start({ text: "Hello", direction: "agent-to-user", sessionKey: "a" }),
      manager.start({ text: "World", direction: "agent-to-user", sessionKey: "b" }),
    ]);
    await Promise.all([
      waitForPoll(manager, first.jobId, true),
      waitForPoll(manager, second.jobId, true),
    ]);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => !call.user.includes("<ti n="))).toBe(true);
  });

  it("translates identical texts once inside a batched call", async () => {
    const calls: DisplayCall[] = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: displayFetch(calls, (text) => `DE:${text}`),
    });
    const events: Array<{ index: number; text: string; done: boolean }> = [];
    await expect(
      translator.translateMany(["Same reply", "Other", "Same reply"], "agent-to-user", {
        onItem: (index, update) => {
          events.push({ index, text: update.text, done: update.done });
        },
      }),
    ).resolves.toEqual(["DE:Same reply", "DE:Other", "DE:Same reply"]);
    expect(calls).toHaveLength(1);
    // The duplicate text was packed once, not twice.
    expect(calls[0]?.user.match(/<ti n=/g) ?? []).toHaveLength(2);
    // Every occurrence, the duplicate included, reports one completion (the
    // duplicate settles together with the entry it joined).
    expect(
      events
        .filter((event) => event.done)
        .map((event) => event.index)
        .sort(),
    ).toEqual([0, 1, 2]);
    // A later single-item request for the same text is a cache hit.
    await expect(translator.translate("Same reply", "agent-to-user")).resolves.toBe("DE:Same reply");
    expect(calls).toHaveLength(1);
  });

  it("caches each batched item under the single-item key", async () => {
    const calls: DisplayCall[] = [];
    const cacheStore = createMemoryTranslationCacheStore();
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: displayFetch(calls, (text) => `DE:${text}`),
      cacheStore,
    });
    await expect(
      translator.translateMany(["Hello", "World"], "agent-to-user"),
    ).resolves.toEqual(["DE:Hello", "DE:World"]);
    expect(calls).toHaveLength(1);
    await expect(translator.translate("Hello", "agent-to-user")).resolves.toBe("DE:Hello");
    expect(calls).toHaveLength(1);
  });

  it("streams a lone remaining miss instead of tagging a one-item batch", async () => {
    const calls: DisplayCall[] = [];
    const cacheStore = createMemoryTranslationCacheStore();
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: displayFetch(calls, (text) => `DE:${text}`),
      cacheStore,
    });
    await translator.translate("Hello", "agent-to-user");
    const before = calls.length;
    await expect(
      translator.translateMany(["Hello", "World"], "agent-to-user"),
    ).resolves.toEqual(["DE:Hello", "DE:World"]);
    expect(calls).toHaveLength(before + 1);
    expect(calls[before]?.user).toBe(requestFor("World", "agent-to-user"));
  });

  it("falls back to per-item streaming when the batch cannot be parsed", async () => {
    const calls: DisplayCall[] = [];
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: displayFetch(calls, (text) => `DE:${text}`, "unparseable"),
    });
    await expect(
      translator.translateMany(["Hello", "World"], "agent-to-user"),
    ).resolves.toEqual(["DE:Hello", "DE:World"]);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.user).toContain("<ti n=");
    // The batch request carries the frame too, with the tagged-items reminder.
    expect(calls[0]?.user.startsWith("Translate the text between the ")).toBe(true);
    expect(calls[0]?.user.split("\n").at(-1)).toBe(
      "Output only the <ti> items with their contents translated to en, keeping the item tags unchanged.",
    );
    expect(calls[1]?.user).toBe(requestFor("Hello", "agent-to-user"));
    expect(calls[2]?.user).toBe(requestFor("World", "agent-to-user"));
  });

  it("records each batched pair into the session transcript", async () => {
    const calls: DisplayCall[] = [];
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const translator = createTranslator({
      loadConfig: async () => values,
      fetchFn: displayFetch(calls, (text) => `T:${text}`),
      context,
    });
    await translator.translateMany(["Hello", "World"], "agent-to-user", { contextKey: "s" });
    const snap = context.snapshot("s", "agent-to-user", { hardCapChars: 100_000 });
    expect(snap.turns.map((turn) => turn.user)).toEqual([
      wrapTranslationInput("Hello"),
      wrapTranslationInput("World"),
    ]);
    expect(snap.turns.map((turn) => turn.assistant)).toEqual(["T:Hello", "T:World"]);
    await translator.translate("Next", "agent-to-user", { contextKey: "s" });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.user).toBe(requestFor("Next", "agent-to-user"));
  });
});

interface GatedCall {
  source: string;
  stream: boolean;
  signal: AbortSignal | undefined;
  release: () => void;
}

/** Endpoint whose answer stays pending until the call is released; honors aborts. */
function gatedFetch(
  calls: GatedCall[],
  map: (text: string) => string = (text) => `DE:${text}`,
): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      stream?: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    const user = body.messages.filter((message) => message.role === "user").at(-1);
    const source = unwrapTranslationInput(user?.content ?? "");
    const signal = (init?.signal ?? undefined) as AbortSignal | undefined;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const aborted = new Promise<never>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
        once: true,
      });
    });
    calls.push({ source, stream: body.stream === true, signal, release });
    await Promise.race([gate, aborted]);
    return new Response(JSON.stringify({ choices: [{ message: { content: map(source) } }] }), {
      status: 200,
    });
  }) as typeof fetch;
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Releases started calls until every one of `target` has started, then all. */
async function releaseUntilAllStarted(calls: GatedCall[], target: number): Promise<void> {
  while (calls.length < target) {
    for (const call of calls) call.release();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  for (const call of calls) call.release();
}

describe("unary invoke deadline", () => {
  it("stays below the host's 30s RPC timeout", () => {
    expect(TRANSLATE_INVOKE_DEADLINE_MS).toBeLessThan(30_000);
  });

  it("rejects before the host timeout and aborts the unshared upstream", async () => {
    const calls: GatedCall[] = [];
    const handler = createTranslateHandler(
      { loadConfig: async () => values, fetchFn: gatedFetch(calls) },
      { deadlineMs: 60 },
    );
    // The prompt path (restore + translatePromptDisplay) carries the same
    // signal as the plain path.
    const pending = handler({ text: "Slow prompt", direction: "user-to-agent" });
    await until(() => calls.length === 1);
    const startedAt = Date.now();
    await expect(pending).rejects.toThrow(/did not finish within 60ms/);
    expect(Date.now() - startedAt).toBeLessThan(TRANSLATE_INVOKE_DEADLINE_MS);
    await until(() => calls[0]?.signal?.aborted === true);
    calls[0]?.release();
  });

  it("keeps a shared upstream running for the other waiter", async () => {
    const calls: GatedCall[] = [];
    const deps = { loadConfig: async () => values, fetchFn: gatedFetch(calls) };
    const translator = createTranslator(deps);
    // A waiter without a signal pins the translation, like the provider's
    // fail-closed prompt path.
    const other = translator.translate("Shared reply", "agent-to-user");
    await until(() => calls.length === 1);
    const handler = createTranslateHandler(deps, { deadlineMs: 60 });
    await expect(
      handler({ text: "Shared reply", direction: "agent-to-user" }),
    ).rejects.toThrow(/did not finish within 60ms/);
    // The timed-out waiter left, but the pinned one still needs the answer.
    expect(calls[0]?.signal?.aborted).toBe(false);
    calls[0]?.release();
    await expect(other).resolves.toBe("DE:Shared reply");
  });
});

describe("upstream concurrency gate", () => {
  it("caps concurrent endpoint calls", async () => {
    const calls: GatedCall[] = [];
    const upstream = createUpstreamGate();
    const deps = { loadConfig: async () => values, fetchFn: gatedFetch(calls), upstream };
    const translator = createTranslator(deps);
    const texts = Array.from({ length: MAX_CONCURRENT_UPSTREAM + 2 }, (_, index) => `Row ${index}`);
    const pending = texts.map((text) => translator.translate(text, "agent-to-user"));
    await until(() => calls.length === MAX_CONCURRENT_UPSTREAM);
    await until(() => upstream.stats().queued === texts.length - MAX_CONCURRENT_UPSTREAM);
    expect(calls).toHaveLength(MAX_CONCURRENT_UPSTREAM);
    for (const call of calls) call.release();
    await until(() => calls.length === texts.length);
    for (const call of calls) call.release();
    await expect(Promise.all(pending)).resolves.toEqual(texts.map((text) => `DE:${text}`));
  });

  it("rejects queue overflow with the client's busy error", async () => {
    const calls: GatedCall[] = [];
    const upstream = createUpstreamGate();
    const deps = { loadConfig: async () => values, fetchFn: gatedFetch(calls), upstream };
    const translator = createTranslator(deps);
    const backlog = Array.from(
      { length: MAX_CONCURRENT_UPSTREAM + MAX_QUEUED_UPSTREAM },
      (_, index) => `Backlog ${index}`,
    );
    const pending = backlog.map((text) => translator.translate(text, "agent-to-user"));
    await until(() => upstream.stats().queued === MAX_QUEUED_UPSTREAM);
    const overflow = translator.translate("Overflow", "agent-to-user");
    await expect(overflow).rejects.toThrow(TRANSLATION_BUSY_MESSAGE);
    expect(classifyTranslationError(await overflow.catch((error: unknown) => error))).toBe("busy");
    expect(calls).toHaveLength(MAX_CONCURRENT_UPSTREAM);
    await releaseUntilAllStarted(calls, backlog.length);
    await Promise.all(pending);
  });

  it("starts an agent-bound prompt in a reserved slot while display jobs fill the cap", async () => {
    const calls: GatedCall[] = [];
    const upstream = createUpstreamGate();
    const deps = { loadConfig: async () => values, fetchFn: gatedFetch(calls), upstream };
    const translator = createTranslator(deps);
    const display = Array.from({ length: MAX_CONCURRENT_UPSTREAM }, (_, index) => `Display ${index}`);
    const displayPending = display.map((text) => translator.translate(text, "agent-to-user"));
    await until(() => calls.length === MAX_CONCURRENT_UPSTREAM);
    // A further display job waits for a slot; the prompt must not wait for
    // any running display stream to finish.
    const queuedDisplay = translator.translate("Display queued", "agent-to-user");
    await until(() => upstream.stats().queued === 1);
    const prompt = translator.translate("Prompt jump", "user-to-agent", { priority: true });
    await until(() => calls.length === MAX_CONCURRENT_UPSTREAM + 1);
    expect(calls[MAX_CONCURRENT_UPSTREAM]?.source).toBe("Prompt jump");
    expect(upstream.stats()).toMatchObject({ active: MAX_CONCURRENT_UPSTREAM + 1, queued: 1 });
    for (const call of calls) call.release();
    await until(() => calls.length === MAX_CONCURRENT_UPSTREAM + 2);
    for (const call of calls) call.release();
    await Promise.all([...displayPending, queuedDisplay, prompt]);
  });

  it("never refuses an agent-bound prompt as busy", async () => {
    const calls: GatedCall[] = [];
    const upstream = createUpstreamGate({ maxConcurrent: 1, maxQueued: 0, priorityHeadroom: 0 });
    const deps = { loadConfig: async () => values, fetchFn: gatedFetch(calls), upstream };
    const translator = createTranslator(deps);
    const running = translator.translate("Display running", "agent-to-user");
    await until(() => calls.length === 1);
    await expect(translator.translate("Display overflow", "agent-to-user")).rejects.toThrow(TRANSLATION_BUSY_MESSAGE);
    const prompt = translator.translate("Prompt waits", "user-to-agent", { priority: true });
    await until(() => upstream.stats().priorityQueued === 1);
    calls[0]?.release();
    await until(() => calls.length === 2);
    expect(calls[1]?.source).toBe("Prompt waits");
    calls[1]?.release();
    await Promise.all([running, prompt]);
  });

  it("drops an aborted queued waiter without freeing its slot", async () => {
    const calls: GatedCall[] = [];
    const upstream = createUpstreamGate();
    const deps = { loadConfig: async () => values, fetchFn: gatedFetch(calls), upstream };
    const translator = createTranslator(deps);
    const active = Array.from({ length: MAX_CONCURRENT_UPSTREAM }, (_, index) => `Active ${index}`);
    const pending = active.map((text) => translator.translate(text, "agent-to-user"));
    await until(() => calls.length === MAX_CONCURRENT_UPSTREAM);
    const controller = new AbortController();
    const aborted = translator.translate("Aborted while queued", "agent-to-user", {
      signal: controller.signal,
    });
    await until(() => upstream.stats().queued === 1);
    controller.abort();
    await expect(aborted).rejects.toSatisfy(isTranslationCanceled);
    await until(() => upstream.stats().queued === 0);
    // Waiting never held a slot: the six running calls are untouched.
    expect(upstream.stats()).toMatchObject({ active: MAX_CONCURRENT_UPSTREAM, queued: 0 });
    for (const call of calls) call.release();
    await Promise.all(pending);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toHaveLength(MAX_CONCURRENT_UPSTREAM);
  });
});

it("bypasses every translation path for equal languages even without services", async () => {
  const loadConfig = async () => ({ ...values, endpoints: [], userLanguage: "English", agentLanguage: "en" });
  const deps = { loadConfig, fetchFn: async () => { throw new Error("unexpected HTTP request"); } };
  const tr = createTranslator(deps);
  for (const direction of ["user-to-agent", "agent-to-user"] as const) {
    const text = "Check the tests.  请勿合并。";
    expect(await tr.translate(text, direction)).toBe(text);
    expect(await tr.translateStream(text, direction, () => {})).toBe(text);
    expect(await tr.translateMany([text, text], direction)).toEqual([text, text]);
    const long = text.repeat(6000);
    expect(await createTranslateHandler(deps)({ text: long, direction })).toEqual({ text: long });
    const stream = createTranslateStreamManager(deps);
    const ticket = await stream.start({ text: long, direction });
    expect(await stream.poll(ticket)).toEqual({ text: long, done: true });
    stream.dispose();
  }
});

it("does not attribute a hidden Claude translation to an HTTP service", async () => {
  let enabled = true;
  const loadConfig = async () => ({ ...values, claudePromptTranslationOptIn: enabled });
  const context = createTranslationContextManager({ loadConfig, sweepIntervalMs: 0 });
  const calls: Captured[] = [];
  const tr = createTranslator({ loadConfig, context, providerFor: () => "translate-claude", fetchFn: translatingFetch(calls, () => "HTTP") });
  const opts = { contextKey: "hidden", promptBackend: { kind: "claude" as const, complete: async () => "Hidden",
    stream: async () => "Hidden", close: async () => {} } };
  expect(await tr.translate("Hello", "user-to-agent", opts)).toBe("Hidden");
  expect(await tr.getCachedTranslation("Hello", "user-to-agent", opts)).toBe("Hidden");
  enabled = false;
  expect(await tr.translate("Hello", "user-to-agent", { contextKey: "hidden" })).toBe("HTTP");
  expect(calls).toHaveLength(1);
  context.dispose();
});

it("does not cache an unattributed live fragment after its producer was removed", async () => {
  const config = { ...values };
  const tr = createTranslator({ loadConfig: async () => config, fetchFn: translatingFetch([], text => "T:" + text) });
  const translated = await tr.translate("One", "user-to-agent");
  config.endpoints = [{ ...values.endpoints[0], model: "new" }];
  const other = await tr.translate("Two", "user-to-agent");
  await tr.rememberPromptDisplay([{ original: "One", translated }, { original: "Two", translated: other }]);
  expect(await tr.restorePromptDisplay("One\nTwo")).toBeUndefined();
  await tr.rememberPromptDisplay([{ original: "Two", translated: other }]);
  expect(await tr.restorePromptDisplay("Two")).toBe(other);
});
