import { describe, expect, it, vi } from "vitest";
import { createHttpTranslationBackend, completeWithHiddenBackend } from "./translation-backend";
import { createClaudeHiddenTranslationBackend } from "./claude-translation-backend";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

describe("translation backend contract", () => {
  it("provides the HTTP fallback with the provider-neutral shape", async () => {
    const backend = createHttpTranslationBackend();
    expect(backend.kind).toBe("http");
    const client = {
      complete: async () => "translated",
    } as never;
    await expect(backend.complete({ client, messages: [], signal: new AbortController().signal })).resolves.toBe("translated");
    await expect(backend.close()).resolves.toBeUndefined();
  });

  it("keeps Claude translation on an isolated query and streams only text", async () => {
    let closed = false;
    let seenPrompt = "";
    const backend = createClaudeHiddenTranslationBackend({
      optionsFactory: () => ({ cwd: "/tmp" } as never),
      queryFactory: ({ prompt }) => ({
        close: () => { closed = true; },
        async *[Symbol.asyncIterator]() {
          for await (const message of prompt) seenPrompt = String(message.message.content);
          yield { type: "assistant", message: { content: [{ type: "text", text: "part" }] } } as SDKMessage;
          yield { type: "result", subtype: "success", result: "part" } as SDKMessage;
        },
      }),
    });
    const deltas: string[] = [];
    await expect(backend.stream({ client: {} as never, messages: [{ role: "user", content: "hello" }], signal: new AbortController().signal, onDelta: (d) => deltas.push(d) })).resolves.toBe("part");
    expect(seenPrompt).toContain("hello");
    expect(deltas).toEqual(["part"]);
    await backend.close();
    expect(closed).toBe(true);
  });

  it("cancels the active hidden query on close and rejects subsequent calls", async () => {
    let signal: AbortSignal | undefined;
    const backend = createClaudeHiddenTranslationBackend({
      optionsFactory: () => ({}),
      queryFactory: ({ options }) => {
        signal = options.abortController?.signal;
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
            yield { type: "result", subtype: "success", result: "late" } as SDKMessage;
          },
        };
      },
    });
    const request = { client: {} as never, messages: [], signal: new AbortController().signal };
    const task = backend.complete(request);
    await backend.close();
    expect(signal?.aborted).toBe(true);
    await expect(task).rejects.toThrow("canceled");
    await expect(backend.complete(request)).rejects.toThrow("canceled");
  });

  it("bounds the hidden query and HTTP fallback together, including a stuck SDK", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      const stall = (signal: AbortSignal) => {
        signals.push(signal);
        return new Promise<string>(() => {});
      };
      const backend = createHttpTranslationBackend();
      backend.complete = ({ signal }) => stall(signal);
      const client = { complete: (_messages: unknown, options: { signal: AbortSignal }) => stall(options.signal) };
      const task = completeWithHiddenBackend(backend, {
        client: client as never, messages: [], signal: new AbortController().signal,
      }, 3000);
      const done = expect(task).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(2000);
      expect(signals.map((s) => s.aborted)).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(1000);
      await done;
      expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    } finally { vi.useRealTimers(); }
  });

  it("rejects tool events from a hidden Claude query", async () => {
    const backend = createClaudeHiddenTranslationBackend({
      optionsFactory: () => ({ cwd: "/tmp" } as never),
      queryFactory: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "Bash", input: {} }] } } as SDKMessage;
        },
      }),
    });
    await expect(backend.complete({ client: {} as never, messages: [], signal: new AbortController().signal })).rejects.toThrow("tool");
  });
});

describe("prompt deadlines", () => {
  it("leaves time for the backup after a stuck hidden query and primary", async () => {
    const { createTranslationClient } = await import("./translation-fallback");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const backend = createHttpTranslationBackend();
      backend.complete = () => new Promise(() => {});
      const fetchFn = vi.fn<typeof fetch>()
        .mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
        }))
        .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "finished" } }] }));
      const primary = { baseUrl: "https://a.example", model: "a", apiKey: "", protocol: "responses" as const };
      const backup = { baseUrl: "https://b.example", model: "b", apiKey: "", protocol: "chat-completions" as const };
      const client = createTranslationClient([primary, backup], { timeoutMs: 3000, fetchFn });
      const result = completeWithHiddenBackend(backend, {
        messages: [], signal: new AbortController().signal, client,
      }, 3000, Date.now() + 6000);
      await vi.advanceTimersByTimeAsync(1500);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetchFn.mock.calls[1]?.[0]).toBe("https://b.example/chat/completions");
      await expect(result).resolves.toBe("finished");
    } finally { vi.useRealTimers(); }
  });

  it("never bills HTTP on a hidden-session cancellation or a stopped prompt", async () => {
    const backend = createHttpTranslationBackend();
    const controller = new AbortController();
    const complete = vi.fn();
    const request = { messages: [], client: { complete } as never, signal: controller.signal };
    backend.complete = async () => {
      throw Object.assign(new Error("closed"), { name: "LlmRequestCanceledError" });
    };
    await expect(completeWithHiddenBackend(backend, request, 3000)).rejects.toThrow("closed");
    backend.complete = () => new Promise(() => {});
    const task = completeWithHiddenBackend(backend, request, 3000);
    controller.abort();
    await expect(task).rejects.toThrow("canceled");
    expect(complete).not.toHaveBeenCalled();
  });

  it("does not fall through to HTTP when a session closes on an unresponsive SDK", async () => {
    const backend = createClaudeHiddenTranslationBackend({
      optionsFactory: () => ({}),
      queryFactory: () => ({
        async *[Symbol.asyncIterator]() { await new Promise(() => {}); },
      }),
    });
    const complete = vi.fn();
    const task = completeWithHiddenBackend(backend, {
      messages: [], signal: new AbortController().signal, client: { complete } as never,
    }, 3000);
    await backend.close();
    await expect(task).rejects.toThrow("canceled");
    expect(complete).not.toHaveBeenCalled();
  });

  it("bounds an unresponsive hidden recovery by the remaining joining budget", async () => {
    vi.useFakeTimers();
    try {
      const backend = createHttpTranslationBackend();
      let active: AbortSignal | undefined;
      backend.complete = ({ signal }) => {
        active = signal;
        return new Promise(() => {});
      };
      const complete = vi.fn();
      const task = completeWithHiddenBackend(backend, {
        messages: [], signal: new AbortController().signal, client: { complete } as never,
      }, 3000, Date.now() + 200, true);
      const failed = expect(task).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(200);
      await failed;
      expect(active?.aborted).toBe(true);
      expect(complete).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
