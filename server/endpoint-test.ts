import { createUpstreamGate } from "./translation-upstream";
import type { TestInput, TestResult } from "../shared/endpoint-test";
import { isSecureEndpointUrl, translationRequestMessage, translationSystemPrompt, wrapTranslationInput } from "../shared/translate";
import { translateGoogle } from "./google-nmt";
import { createLlmClient, EndpointUnavailable, LlmRequestCanceledError } from "./llm-client";

/** Below the host's 30s RPC limit, so the caller always hears the outcome. */
const timeLimit = (input: TestInput) => Math.min(input.timeoutMs, 20_000);

/** Stops waiting on abort, for work that takes no signal of its own. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new LlmRequestCanceledError());
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

// Only cancellation handles live here. Credentials and samples are never retained.
export function createEndpointTests(savedUrls: () => Promise<readonly string[]>, send = fetch, upstream = createUpstreamGate()) {
  const running = new Map<string, AbortController>();
  return {
    dispose() {
      for (const controller of running.values()) controller.abort();
    },
    stop(id: string) {
      const controller = running.get(id);
      controller?.abort();
      return !!controller;
    },
    async start(input: TestInput): Promise<TestResult> {
      if (running.has(input.id)) return { error: "request" };
      const controller = new AbortController();
      const { signal } = controller;
      running.set(input.id, controller);
      // One budget for the queue, the settings read and the request together.
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = !signal.aborted; controller.abort(); }, timeLimit(input));
      try {
        const result = await upstream.run<TestResult>(async () => {
          if (!isSecureEndpointUrl(input.endpoint.baseUrl) &&
              !(await untilAborted(savedUrls(), signal)).includes(input.endpoint.baseUrl)) return { error: "request" };
          if (signal.aborted) return { error: "stopped" };
          return testEndpoint(input, send, controller);
        }, { signal });
        return timedOut && "error" in result && result.error === "stopped" ? { error: "timeout" } : result;
      } catch {
        return { error: timedOut ? "timeout" : signal.aborted ? "stopped" : "service" };
      } finally {
        clearTimeout(timer);
        running.delete(input.id);
      }
    },
  };
}

// One non-streaming request. Measure on the daemon, outside the session,
// translation cache, hidden providers and fallback chain.
export async function testEndpoint(input: TestInput, fetchFn: typeof fetch = fetch, controller = new AbortController()): Promise<TestResult> {
  const { endpoint, pair, sample } = input;
  const timeoutMs = timeLimit(input);
  let status: number | undefined;
  const { signal } = controller;
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const start = performance.now();
  const send: typeof fetch = async (url, init) => {
    const response = await fetchFn(url, init);
    status = response.status;
    return response;
  };
  try {
    const text = endpoint.protocol === "google-nmt"
      ? (await translateGoogle({ pair, texts: [sample] }, endpoint, Date.now() + timeoutMs, signal, send))[0]
      : await createLlmClient({ ...endpoint, protocol: endpoint.protocol, timeoutMs },
        { fetchFn: send }).complete([
          { role: "system", content: translationSystemPrompt(pair) },
          { role: "user", content: translationRequestMessage(wrapTranslationInput(sample), pair) },
        ], { signal });
    // Google may locally preserve a code-only sample without a network request.
    if (!status || typeof text !== "string" || !text.trim()) return { error: "invalid" };
    return { ms: Math.round(performance.now() - start) };
  } catch (error) {
    // Never return a response body, URL, key, or raw error across the RPC.
    if (timedOut || (error instanceof EndpointUnavailable && error.reason === "timeout")) return { error: "timeout" };
    if (signal.aborted) return { error: "stopped" };
    if (error instanceof EndpointUnavailable && error.kind === "transport") return { error: "network" };
    if (error instanceof EndpointUnavailable && error.kind === "quota") return { error: "quota", status: status && status >= 400 ? status : undefined };
    if (status === 401 || status === 403) return { error: "access", status };
    if (status === 408 || status === 504) return { error: "timeout", status };
    if (status && status >= 300) return { error: status >= 500 ? "service" : "request", status };
    if (error instanceof EndpointUnavailable && error.kind === "service") return { error: "service" };
    return { error: status ? "invalid" : "network" };
  } finally {
    clearTimeout(timer);
  }
}
