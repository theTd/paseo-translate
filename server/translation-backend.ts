import { completeStreamFirst, isTranslationCanceled, LlmRequestCanceledError, type ChatMessage, type LlmClient } from "./llm-client";
import { withTimeout } from "./with-timeout";

export interface TranslationBackendRequest {
  messages: readonly ChatMessage[];
  client: LlmClient;
  signal: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface TranslationBackend {
  readonly kind: "http" | "acp" | "claude" | "codex";
  /** Independent of the shared display request, which can outlive this session. */
  readonly closedSignal?: AbortSignal;
  complete(request: TranslationBackendRequest): Promise<string>;
  stream(request: TranslationBackendRequest): Promise<string>;
  close(): Promise<void>;
}

export interface TranslationBackendFactory {
  create(sessionKey: string): Promise<TranslationBackend> | TranslationBackend;
}

/** Provider-neutral fallback used when no hidden provider session is available. */
export function createHttpTranslationBackend(): TranslationBackend {
  return {
    kind: "http",
    complete: ({ client, messages, signal }) => client.complete([...messages], { signal }),
    stream: ({ client, messages, signal, onDelta }) =>
      completeStreamFirst(client, [...messages], onDelta ?? (() => undefined), { signal }),
    close: async () => undefined,
  };
}

/** Bound even a non-cooperative SDK, without turning cancellation into an HTTP request. */
export async function completeWithHiddenBackend(
  backend: TranslationBackend | undefined,
  request: TranslationBackendRequest,
  timeoutMs: number,
  deadline = Date.now() + timeoutMs,
  recovery = false,
  httpSignal = request.signal,
): Promise<string> {
  async function attempt(ms: number, run: (signal: AbortSignal) => Promise<string>, signal: AbortSignal, closed?: AbortSignal) {
    if (signal.aborted || closed?.aborted) throw new LlmRequestCanceledError();
    if (ms <= 0) throw new Error("Translation timed out");
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    closed?.addEventListener("abort", abort, { once: true });
    try {
      const work = run(controller.signal);
      const canceled = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) reject(new LlmRequestCanceledError());
        else controller.signal.addEventListener("abort", () => reject(new LlmRequestCanceledError()), { once: true });
      });
      return await withTimeout(Promise.race([work, canceled]), ms, "Translation timed out");
    } finally {
      signal.removeEventListener("abort", abort);
      closed?.removeEventListener("abort", abort);
      controller.abort();
    }
  }

  if (backend) {
    // Leave a full primary attempt and half a backup attempt under a 2x budget.
    const budget = Math.min(deadline - Date.now(), Math.ceil(timeoutMs / 2));
    try {
      return await attempt(budget, (signal) => backend.complete({ ...request, signal }), request.signal, backend.closedSignal);
    } catch (error) {
      // A hidden recovery already followed an HTTP failure. Never loop back.
      if (recovery || request.signal.aborted || isTranslationCanceled(error)) throw error;
    }
  }
  // Once HTTP starts, only the last waiter leaving should cancel it.
  return attempt(deadline - Date.now(), (signal) => request.client.complete(request.messages, { signal, deadline }), httpSignal);
}
