/**
 * Minimal OpenAI-compatible client for the translation endpoint, speaking
 * either wire protocol: Responses (`/responses`, the default) or classic
 * Chat Completions (`/chat/completions`) for gateways without a Responses
 * route. One attempt per call; the caller owns the failure policy.
 */

import { assertValidApiKey } from "../shared/translate";
import { createSizeWatch, createStepTracer } from "./memory-probe";

export function requestBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

const step = createStepTracer();
/** Wire bytes accepted for one unary body or SSE stream, before decoding. */
const ENDPOINT_MAX_BYTES = 8 * 1024 * 1024;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** Wire protocol spoken to the endpoint (see TranslationEndpoint.protocol). */
export type LlmEndpointProtocol = "responses" | "chat-completions";

export interface LlmEndpointConfig {
  /** Non-Claude gateways may signal completion by clean EOF. */
  allowLegacyEof?: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** OpenAI-compatible reasoning effort; omit or "default" to send none. */
  reasoningEffort?: string;
  protocol: LlmEndpointProtocol;
  fastMode?: boolean;
  /**
   * `prompt_cache_key`: an affinity key the endpoint uses to route requests
   * of one conversation to the same prompt cache. Omitted sends nothing, so
   * gateways that reject the parameter stay usable.
   */
  promptCacheKey?: string;
}

/** Per-request options shared by `complete` and `stream`. */
export interface LlmRequestOptions {
  translationSource?: import("./google-nmt").TranslationSource;
  /** Absolute request deadline, in milliseconds since the epoch. */
  deadline?: number;
  /** Deltas are buffered internally, never published to the caller. */
  buffered?: boolean;
  /**
   * Caller cancellation. Aborting tears down the HTTP request (so a
   * streaming endpoint stops generating) and rejects with
   * {@link LlmRequestCanceledError}; it never triggers a fallback request.
   */
  signal?: AbortSignal;
}

/** Rejection used when the caller's signal canceled the request. */
export class LlmRequestCanceledError extends Error {
  constructor() {
    super("Translation request canceled");
    this.name = "LlmRequestCanceledError";
  }
}

/**
 * Cancellation check that also works across the pre-built Claude provider
 * bundle, which carries its own copy of this class while sharing the
 * process-wide in-flight registry (so `instanceof` alone can miss).
 */
export function isTranslationCanceled(error: unknown): boolean {
  return (
    error instanceof LlmRequestCanceledError ||
    (error instanceof Error && error.name === "LlmRequestCanceledError")
  );
}

export class EndpointUnavailable extends Error {
  readonly name = "EndpointUnavailable";
  constructor(message: string, readonly reason: string, readonly kind: "transport" | "quota" | "service") {
    super(message);
  }
}

/** A joined prompt can recover a lost connection, never a provider refusal. */
export function isTransportFailure(error: unknown): error is EndpointUnavailable & { kind: "transport" } {
  return error instanceof Error && error.name === "EndpointUnavailable" &&
    "kind" in error && error.kind === "transport";
}

export class StreamRefusedError extends Error {
  readonly name = "StreamRefusedError";
}

export class InvalidCompletionError extends Error {
  readonly name = "InvalidCompletionError";
  constructor(message: string) {
    super("Invalid translation response: " + message);
  }
}

type JsonFields = Record<string, unknown>;

function fields(value: unknown): JsonFields {
  return value && typeof value === "object" ? value as JsonFields : {};
}

/** Gemini proxies sometimes wrap their Google RPC error in a one-element array. */
function failureKind(value: unknown): "quota" | "service" | undefined {
  const payload = fields(Array.isArray(value) ? value[0] : value);
  const error = fields(fields(payload.response).error ?? payload.error ?? payload);
  for (const code of [error.code, error.status, error.type]) {
    switch (code) {
      case "insufficient_quota":
      case "billing_hard_limit_reached":
      case "insufficient_balance":
      case "RESOURCE_EXHAUSTED":
      case "rate_limit_exceeded":
      case 402:
      case 429:
        return "quota";
      case "UNAVAILABLE":
      case "DEADLINE_EXCEEDED":
      case "server_error":
      case 408:
      case 500:
      case 502:
      case 503:
      case 504:
        return "service";
    }
  }
  return undefined;
}

function providerFailure(kind: "quota" | "service", message?: string): EndpointUnavailable {
  const reason = kind === "quota" ? "quota exceeded" : "service unavailable";
  return new EndpointUnavailable(message ?? "Translation endpoint reported " + reason, reason, kind);
}

export function httpError(status: number, body: string, stream = false): Error {
  // Do not echo response bodies. A gateway can quote the Authorization header or user text.
  const message = `Translation endpoint returned HTTP ${status}`;
  if (status === 402 || status === 408 || status === 429 || status >= 500) {
    return new EndpointUnavailable(message, `HTTP ${status}`, status === 402 || status === 429 ? "quota" : "service");
  }
  if (status === 400 || status === 403 || status === 422) {
    let complaints = [body];
    try {
      const parsed = JSON.parse(body);
      const kind = failureKind(parsed);
      if (kind) return providerFailure(kind, message);
      // Inspect each complaint separately. Never match echoed request/input fields.
      const payload = Array.isArray(parsed) ? parsed[0] : parsed;
      const error = fields(payload).error ?? payload;
      const { detail, message: reason, param, code } = fields(error);
      const words = (...parts: unknown[]) => parts.filter(p => typeof p === "string").join(" ");
      complaints = [words(error, reason, param, code), words(detail)];
      if (Array.isArray(detail)) {
        for (const item of detail) {
          const { loc, msg } = fields(item);
          complaints.push(words(msg, Array.isArray(loc) ? loc.at(-1) : loc));
        }
      }
    } catch {
      // Plain-text refusals can still identify an unsupported stream flag.
    }
    if (stream && status !== 403 && complaints.some(text => /\bstream(?:ing)?\b/i.test(text)
      && /unsupported|not (?:supported|allowed|permitted)|does not support|unknown (?:field|parameter)|must be false|disabled/i.test(text))) {
      return new StreamRefusedError(`Translation endpoint refused the stream (HTTP ${status})`);
    }
  }
  return new Error(message);
}

function successfulFinish(reason: unknown): boolean {
  return reason === "stop" || reason === "eos"; // Together uses eos for end of sequence.
}

/** A 200 response may itself carry a failed API request or truncated generation. */
function validatePayload(value: unknown, event?: string): void {
  const payload = fields(Array.isArray(value) ? value[0] : value);
  const response = fields(payload.response ?? payload);
  const finish = Array.isArray(payload.choices) ? payload.choices[0]?.finish_reason : undefined;
  const failed = event === "error" || event === "response.error" || event === "response.failed" || event === "response.incomplete"
    || event === "response.cancelled" || event === "response.canceled" || response.error || payload.error || response.incomplete_details
    || response.status === "failed" || response.status === "incomplete" || response.status === "cancelled"
    || (finish != null && finish !== "" && !successfulFinish(finish));
  if (!failed) return;
  const kind = failureKind(value);
  if (kind) throw providerFailure(kind);
  throw new InvalidCompletionError("endpoint reported an unsuccessful completion");
}

function parseCompletion(protocol: LlmEndpointProtocol, body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new InvalidCompletionError("unexpected response");
  }
  validatePayload(parsed, String(fields(parsed).type));
  if (protocol === "responses" && fields(parsed).status != null && fields(parsed).status !== "completed") {
    throw new InvalidCompletionError("response did not complete");
  }
  const content = readResponseText(protocol, parsed);
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new InvalidCompletionError("no message text");
  }
  return content;
}

export interface LlmClient {
  /** One non-streaming completion, bounded by `timeoutMs` end to end. */
  complete(messages: readonly ChatMessage[], options?: LlmRequestOptions): Promise<string>;
  /**
   * Streaming completion against `stream: true` SSE. Deltas arrive through
   * `onDelta` as they decode; the resolved value is the full text. Throws
   * when the endpoint refuses the stream so the caller can fall back to
   * `complete()`.
   *
   * `timeoutMs` bounds the wait for the response headers and every gap
   * between received chunks, never the total duration: a long translation
   * that keeps streaming is healthy however long it runs, while a stream
   * that goes silent is cut off after one timeout.
   */
  stream(
    messages: readonly ChatMessage[],
    onDelta: (delta: string) => void,
    options?: LlmRequestOptions,
  ): Promise<string>;
}

export function createLlmClient(
  config: LlmEndpointConfig,
  options: { fetchFn?: typeof fetch } = {},
): LlmClient {
  const fetchFn = options.fetchFn ?? fetch;

  async function postCompletions(
    messages: readonly ChatMessage[],
    stream: boolean,
    request?: LlmRequestOptions,
  ): Promise<{ response: Response; release: () => void; touch: () => void; abort: () => void }> {
    const signal = request?.signal;
    if (signal?.aborted) throw new LlmRequestCanceledError();
    const remaining = (request?.deadline ?? Infinity) - Date.now();
    if (remaining <= 0) throw new EndpointUnavailable("Translation deadline reached", "timeout", "transport");
    // Reject configuration errors before they can be classified as transport failures.
    assertValidApiKey(config.apiKey);
    try {
      const base = new URL(config.baseUrl);
      if (!/^https?:\/\//i.test(config.baseUrl) || base.username || base.password) throw new Error();
    } catch {
      throw new Error("Invalid translation endpoint URL");
    }
    const path = config.protocol === "responses" ? "/responses" : "/chat/completions";
    const url = `${requestBaseUrl(config.baseUrl)}${path}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (config.apiKey.length > 0) headers.authorization = `Bearer ${config.apiKey}`;
    const controller = new AbortController();
    // The abort signal covers the response body too: a slow endpoint that
    // sends headers and then stalls must not hang the caller. `touch`
    // re-arms it; only the streaming reader calls it, per SSE data event.
    let timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs, remaining));
    const onCallerAbort = () => controller.abort();
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    const release = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCallerAbort);
    };
    const touch = () => {
      clearTimeout(timer);
      const budget = request?.buffered ? (request.deadline ?? Infinity) - Date.now() : Infinity;
      timer = setTimeout(() => controller.abort(), Math.min(config.timeoutMs, budget));
    };
    try {
      const body = config.protocol === "responses"
        ? buildResponsesBody(config, messages, stream)
        : buildChatBody(config, messages, stream);
      const payload = JSON.stringify(config.fastMode === true ? { ...body, service_tier: "fast" } : body);
      // Request-size marker: a runaway *input* (an agent pasting a huge tool
      // result into a prompt) is visible here before the endpoint answers, and
      // a normal translation prompt stays far below the first magnitude.
      createSizeWatch({ label: "llm.req" }).report(payload.length, `stream=${stream}`);
      const donePost = step.start("http.post", `chars=${payload.length} stream=${stream}`);
      const response = await fetchFn(url, {
        redirect: "manual",
        method: "POST",
        headers,
        body: payload,
        // The SDK dependency bundles DOM-style globals that clash with the
        // Node declarations; bridge them at this boundary through the
        // fetch-side signal type.
        signal: controller.signal as unknown as RequestInit["signal"],
      }).finally(donePost);
      return { response, release, touch, abort: () => controller.abort() };
    } catch (error) {
      release();
      if (signal?.aborted) throw new LlmRequestCanceledError();
      const code = fields(fields(error).cause).code ?? fields(error).code;
      if (typeof code === "string" && /CERT|TLS|SSL|ERR_INVALID/.test(code)) {
        throw new InvalidCompletionError("check endpoint URL, headers and TLS configuration");
      }
      throw new EndpointUnavailable(
        `Translation endpoint request failed: ${describeNetworkError(error)}`,
        controller.signal.aborted ? "timeout" : "network", "transport",
      );
    }
  }

  return {
    async complete(messages, requestOptions) {
      const signal = requestOptions?.signal;
      const { response, release, abort } = await postCompletions(messages, false, requestOptions);
      let body: string;
      const status = response.status;
      const ok = response.ok;
      try {
        const doneBody = step.start("http.body");
        body = await readBoundedResponseText(response).finally(doneBody);
        // The bounded raw body, parsed tree and extracted text coexist from
        // here on; the wire cap keeps that overlap below the heap ceiling.
        createSizeWatch({ label: "llm.resp" }).report(body.length);
      } catch (error) {
        abort();
        if (signal?.aborted) throw new LlmRequestCanceledError();
        if (!ok) throw httpError(status, "");
        if (error instanceof Error && error.message.startsWith("Translation endpoint response exceeded")) throw error;
        throw new EndpointUnavailable(
          `Translation endpoint request failed: ${describeNetworkError(error)}`,
          "response interrupted", "transport",
        );
      } finally {
        release();
        try {
          await response.body?.cancel();
        } catch {
          // Already closed or errored; the abort above owns failed teardown.
        }
      }
      if (!ok) throw httpError(status, body);
      return parseCompletion(config.protocol, body);
    },

    async stream(messages, onDelta, requestOptions) {
      const signal = requestOptions?.signal;
      const { response, release, touch, abort } = await postCompletions(messages, true, requestOptions);
      try {
        if (!response.ok) {
          const body = await readBoundedResponseText(response).catch(() => "");
          throw httpError(response.status, body, true);
        }
        if (response.body === null) {
          throw new EndpointUnavailable("Translation endpoint returned an empty stream", "empty stream", "transport");
        }
        // Some gateways silently ignore `stream: true` and answer with a
        // plain JSON completion: accept it as the endpoint's own choice of
        // non-streaming instead of forcing a second request.
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream")) {
          const doneBody = step.start("http.body", "non-sse");
          const body = await readBoundedResponseText(response).catch((error) => {
            if (error instanceof Error && error.message.startsWith("Translation endpoint response exceeded")) throw error;
            throw new EndpointUnavailable("Translation endpoint response interrupted", "response interrupted", "transport");
          }).finally(doneBody);
          createSizeWatch({ label: "llm.resp" }).report(body.length, "non-sse");
          const content = parseCompletion(config.protocol, body);
          onDelta(content);
          return content;
        }
        try {
          // Metadata alone cannot consume the time reserved for later providers.
          let waitingForText = requestOptions?.deadline !== undefined;
          return await readSseDeltas(
            response.body,
            (delta) => {
              if (waitingForText && delta.length) {
                waitingForText = false;
                touch();
              }
              onDelta(delta);
            },
            config.protocol,
            () => { if (!waitingForText) touch(); },
            config.allowLegacyEof,
          );
        } catch (error) {
          if (signal?.aborted) throw new LlmRequestCanceledError();
          if (error instanceof Error && error.name === "AbortError") {
            throw new EndpointUnavailable(
              `Translation endpoint stream stalled for ${config.timeoutMs}ms`,
              "stream timeout", "transport",
            );
          }
          throw error;
        }
      } catch (error) {
        // Size/parser failures must tear down the old response before the
        // stream-first caller is allowed to start its unary fallback.
        abort();
        if (signal?.aborted && !(error instanceof LlmRequestCanceledError)) {
          throw new LlmRequestCanceledError();
        }
        throw error;
      } finally {
        release();
        try {
          // readSseDeltas releases its reader lock in every outcome, so this
          // cancel reaches the original body instead of failing while locked.
          await response.body?.cancel();
        } catch {
          // Already closed or aborted by the request controller.
        }
      }
    },
  };
}

function buildChatBody(
  config: LlmEndpointConfig,
  messages: readonly ChatMessage[],
  stream: boolean,
): Record<string, unknown> {
  return {
    model: config.model,
    messages,
    // No `temperature`: reasoning models on this protocol hard-reject any
    // value but the default (a 400 that fails the fail-closed prompt path),
    // and the plugin cannot know which model is reasoning-capable. Losing
    // the determinism nudge beats failing the turn.
    stream,
    ...(config.reasoningEffort !== undefined &&
    config.reasoningEffort.length > 0 &&
    config.reasoningEffort !== "default"
      ? { reasoning_effort: config.reasoningEffort }
      : {}),
    // The Gemini Chat Completions endpoint rejects this optional field with HTTP 400.
    ...(config.promptCacheKey && new URL(config.baseUrl).hostname !== "generativelanguage.googleapis.com"
      ? { prompt_cache_key: config.promptCacheKey }
      : {}),
  };
}

/**
 * Responses API shape: system messages fold into `instructions`, user/assistant
 * turns become typed input items. No `temperature`: reasoning models on this
 * API hard-reject any value but the default, and a 400 is worse than losing
 * the determinism nudge. `store: false` keeps every request self-contained —
 * we never chain `previous_response_id`, so server-side state is pure cost.
 */
function buildResponsesBody(
  config: LlmEndpointConfig,
  messages: readonly ChatMessage[],
  stream: boolean,
): Record<string, unknown> {
  const instructions: string[] = [];
  const input: unknown[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      instructions.push(message.content);
    } else if (message.role === "user") {
      input.push({ role: "user", content: [{ type: "input_text", text: message.content }] });
    } else {
      // Assistant history travels as a plain string, never as typed content
      // parts. Part-type validators disagree per role: OpenAI's own input
      // content parts are input_*, while strictly-validating gateways treat
      // an assistant message's content as output content and reject
      // `input_text` there ("Supported values are: output_text"). The
      // "easy message" shape accepts a bare string for every role, so no
      // validator has a part type to reject. Conditioning only needs the
      // text.
      input.push({ role: "assistant", content: message.content });
    }
  }
  return {
    model: config.model,
    ...(instructions.length > 0 ? { instructions: instructions.join("\n\n") } : {}),
    input,
    stream,
    store: false,
    ...(config.reasoningEffort !== undefined &&
    config.reasoningEffort.length > 0 &&
    config.reasoningEffort !== "default"
      ? { reasoning: { effort: config.reasoningEffort } }
      : {}),
    ...(config.promptCacheKey !== undefined && config.promptCacheKey.length > 0
      ? { prompt_cache_key: config.promptCacheKey }
      : {}),
  };
}

interface ChatCompletionShape {
  choices?: Array<{ message?: { content?: unknown } }>;
}

interface ChatCompletionChunkShape {
  choices?: Array<{ delta?: { content?: unknown } }>;
}

interface ResponsesOutputShape {
  output?: Array<{
    type?: unknown;
    status?: unknown;
    content?: Array<{ type?: unknown; text?: unknown }>;
  }>;
}

/** Message text out of a non-streamed body, per wire protocol. */
function readResponseText(protocol: LlmEndpointProtocol, parsed: unknown): unknown {
  if (protocol === "chat-completions") {
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const completion = parsed as ChatCompletionShape;
    return completion.choices?.[0]?.message?.content;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const output = (parsed as ResponsesOutputShape).output;
  if (!Array.isArray(output)) return undefined;
  // Real responses carry a single message item; if a gateway ever sends
  // several, their texts join verbatim (no separator invented here).
  let text = "";
  for (const item of output) {
    if (!item || item.type !== "message" || !Array.isArray(item.content)) continue;
    if (item.status != null && item.status !== "completed") {
      throw new InvalidCompletionError("message did not complete");
    }
    for (const part of item.content) {
      if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
    }
  }
  return text.length > 0 ? text : undefined;
}

/** One SSE `data:` payload → text delta, per wire protocol. */
function readStreamDelta(protocol: LlmEndpointProtocol, parsed: unknown): string | undefined {
  if (protocol === "chat-completions") {
    const delta = (parsed as ChatCompletionChunkShape).choices?.[0]?.delta?.content;
    return typeof delta === "string" && delta.length > 0 ? delta : undefined;
  }
  const event = parsed as { type?: unknown; delta?: unknown };
  return event.type === "response.output_text.delta" &&
    typeof event.delta === "string" &&
    event.delta.length > 0
    ? event.delta
    : undefined;
}

/**
 * Decodes an OpenAI-compatible SSE stream, forwarding each text delta and
 * resolving with the concatenated full text. Chunk boundaries are arbitrary
 * bytes, so decoding buffers until a blank line completes one event.
 */
/** Events folded per synchronous slice before the reader yields to timers. */
const SSE_EVENT_SLICE = 2_048;
/**
 * Hard bounds on one stream. The per-event idle timeout cannot fire on a
 * gateway that keeps sending: it is re-armed by exactly the traffic that makes
 * the stream pathological. These end a runaway stream with a named error
 * instead of letting it grind the host into the heap ceiling.
 */
const SSE_MAX_EVENTS = 200_000;
const SSE_MAX_CHARS = 400_000;
const SSE_MAX_DURATION_MS = 10 * 60_000;

async function readSseDeltas(
  body: NonNullable<Response["body"]>,
  onDelta: (delta: string) => void,
  protocol: LlmEndpointProtocol,
  onChunk: () => void,
  allowLegacyEof = false,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const size = createSizeWatch({ label: "llm.sse" });
  const wire = createSizeWatch({ label: "llm.wire" });
  // An unterminated event grows this decoded remainder while accumulated
  // output stays empty, so buffer and total wire sizes need separate markers.
  const raw = createSizeWatch({ label: "llm.raw" });
  const events = createSizeWatch({ label: "llm.events", stepChars: 10_000 });
  const doneLoop = step.start("sse.loop");
  let buffer = "";
  let accumulated = "";
  let completed = false;
  const readDelta = (parsed: unknown, eventName: string): string | undefined => {
    if (parsed === "[DONE]") {
      completed = true;
      return;
    }
    if (!parsed || typeof parsed !== "object") throw new InvalidCompletionError("malformed stream frame");
    const event = fields(parsed);
    const type = typeof event.type === "string" ? event.type : eventName;
    validatePayload(event, type);
    if (type !== eventName && eventName) validatePayload(event, eventName);
    const delta = readStreamDelta(protocol, parsed);
    if (completed && delta) throw new InvalidCompletionError("text after stream completion");
    if (type === "response.completed" || (Array.isArray(event.choices) && successfulFinish(event.choices[0]?.finish_reason))) {
      completed = true;
    }
    return delta;
  };
  let eventCount = 0;
  let receivedBytes = 0;
  const startedAt = Date.now();
  const collect = (data: string): void => {
    if (accumulated.length + data.length > SSE_MAX_CHARS) {
      throw new Error(`Translation endpoint stream exceeded ${SSE_MAX_CHARS} characters`);
    }
    accumulated += data;
    size.report(accumulated.length);
    const doneDelta = step.start("sse.delta", `chars=${data.length}`);
    try {
      onDelta(data);
    } finally {
      doneDelta();
    }
  };
  try {
    for (;;) {
      const doneRead = step.start("sse.read");
      const { done, value } = await reader.read().catch((error) => {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new EndpointUnavailable("Translation stream interrupted", "connection lost", "transport");
      }).finally(doneRead);
      if (value !== undefined) {
        receivedBytes += value.byteLength;
        wire.report(receivedBytes);
        // Check before decoding: one oversized chunk must not allocate a
        // second, multi-megabyte string before the bound can fire.
        if (receivedBytes > ENDPOINT_MAX_BYTES) {
          throw new Error(`Translation endpoint stream exceeded ${ENDPOINT_MAX_BYTES} bytes`);
        }
        raw.report(value.byteLength, "chunk");
        const doneDecode = step.start("sse.decode", `bytes=${value.byteLength} done=${done}`);
        buffer += decoder.decode(value, { stream: !done });
        doneDecode();
        raw.report(buffer.length);
      }
      if (done) {
        const doneDecode = step.start("sse.decode", "final");
        buffer += decoder.decode();
        doneDecode();
      }

      let folded = 0;
      let yielded = false;
      do {
        const doneFold = step.start("sse.fold", `buffered=${buffer.length}`);
        const slice = consumeSseEvents(buffer, readDelta, onChunk, collect, SSE_EVENT_SLICE);
        doneFold();
        buffer = slice.rest;
        folded = slice.processed;
        // Count lifecycle and other non-content frames too: they cost the
        // same parsing work while leaving the delta-only output at zero.
        eventCount += folded;
        events.report(eventCount);
        if (eventCount > SSE_MAX_EVENTS) {
          throw new Error(`Translation endpoint stream exceeded ${SSE_MAX_EVENTS} events`);
        }
        if (Date.now() - startedAt > SSE_MAX_DURATION_MS) {
          throw new Error(`Translation endpoint stream exceeded ${SSE_MAX_DURATION_MS}ms`);
        }
        if (folded >= SSE_EVENT_SLICE) {
          const doneYield = step.start("sse.yield", "slice");
          await yieldToEventLoop().finally(doneYield);
          yielded = true;
        }
      } while (folded >= SSE_EVENT_SLICE);

      // The server may keep the HTTP connection open after a terminal frame.
      if (completed) break;

      // The final read goes through the same bounded fold as every other
      // chunk. Non-final reads always yield, including one-event chunks whose
      // promises would otherwise resolve as an endless microtask chain.
      if (done) {
        // Proxies close the stream right after the last frame without the
        // trailing blank line; that frame is still the endpoint's answer.
        const slice = consumeSseEvents(
          buffer.endsWith("\n") || buffer.endsWith("\r") ? `${buffer}\n` : `${buffer}\n\n`,
          readDelta,
          onChunk,
          collect,
          SSE_EVENT_SLICE,
        );
        eventCount += slice.processed;
        buffer = slice.rest;
        break;
      }
      if (!yielded) {
        const doneYield = step.start("sse.yield", "chunk");
        await yieldToEventLoop().finally(doneYield);
      }
    }
    if (!accumulated.trim()) {
      throw new EndpointUnavailable("Translation endpoint streamed no message text", "empty stream", "transport");
    }
    if (!completed && !allowLegacyEof) {
      throw new EndpointUnavailable("Translation stream ended before completion", "connection lost", "transport");
    }
    return accumulated;
  } finally {
    doneLoop();
    // The outer response.body.cancel() can only succeed after this lock is
    // released, including cap, parse, abort and downstream callback errors.
    reader.releaseLock();
  }
}

/** Lets timers, abort callbacks, I/O and diagnostics run before more parsing. */
function yieldToEventLoop(): Promise<void> {
  // Node 20 / ES2023 target: Promise.withResolvers is not available.
  return new Promise<void>((resolve) => { setImmediate(resolve); });
}

/** Reads a unary/error body with the same wire ceiling and scheduling rule. */
export async function readBoundedResponseText(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let receivedBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) {
        await yieldToEventLoop();
        continue;
      }
      receivedBytes += value.byteLength;
      if (receivedBytes > ENDPOINT_MAX_BYTES) {
        throw new Error(`Translation endpoint response exceeded ${ENDPOINT_MAX_BYTES} bytes`);
      }
      chunks.push(decoder.decode(value, { stream: true }));
      await yieldToEventLoop();
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Folds complete `data:` events out of the buffer; returns the remainder.
 * `onEvent` fires for every well-formed data event (content, reasoning or
 * lifecycle), which re-arms the idle timeout. Comment frames such as
 * `: keep-alive` do not: a gateway that keeps a stuck request open with
 * heartbeats must still time out, or every retry would join that request.
 *
 * Framing follows the SSE spec, not the LF conventions one gateway happens
 * to use: lines end with CRLF, LF or CR, an event ends at a blank line, and
 * several `data:` lines in one event concatenate with `\n` before parsing.
 * Endpoints differ (Azure and several Java/nginx frontends send CRLF), and
 * getting this wrong turns a valid translation into "streamed no message
 * text" plus a billed fallback request.
 */
function consumeSseEvents(
  buffer: string,
  readDelta: (parsed: unknown, eventName: string) => string | undefined,
  onEvent: () => void,
  onData: (data: string) => void,
  budget = Number.POSITIVE_INFINITY,
): { rest: string; processed: number } {
  let rest = buffer;
  let processed = 0;
  while (processed < budget) {
    const boundary = findEventBoundary(rest);
    if (boundary === null) break;
    const event = rest.slice(0, boundary.index);
    rest = rest.slice(boundary.index + boundary.length);
    processed += 1;
    if (event.length === 0) continue;
    let payload = "";
    let eventName = "";
    let hasData = false;
    for (const line of event.split(/\r\n|\r|\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("event:")) eventName = trimmed.slice(6).trim();
      if (!trimmed.startsWith("data:")) continue;
      const value = trimmed.slice("data:".length).trim();
      // `data:` lines of one event join with a newline before parsing.
      payload = hasData ? `${payload}\n${value}` : value;
      hasData = true;
    }
    // Some compatible servers send textual heartbeat frames. Ignore only
    // known tokens, without refreshing the idle timer or hiding error events.
    if (!hasData || !payload.trim() || /^(?:ping|keep[- ]?alive)$/i.test(payload.trim())) {
      if (eventName) validatePayload({}, eventName);
      continue;
    }
    if (payload === "[DONE]") {
      if (eventName) validatePayload({}, eventName);
      readDelta(payload, eventName);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new InvalidCompletionError("malformed stream frame");
    }
    onEvent();
    const delta = readDelta(parsed, eventName);
    // Consumer failures are not JSON errors: propagate them so the request
    // is aborted instead of continuing to allocate behind a failed caller.
    if (delta !== undefined) onData(delta);
  }
  return { rest, processed };
}

/**
 * First blank-line boundary in `buffer`, over any of the spec's three line
 * endings. Returns the offset where the *event text* stops and the number of
 * characters the separator occupies (2 for CRLF, else 1). `null` when no
 * complete event is buffered yet.
 */
function findEventBoundary(buffer: string): { index: number; length: number } | null {
  let crlf = buffer.indexOf("\r\n\r\n");
  let lf = buffer.indexOf("\n\n");
  let cr = buffer.indexOf("\r\r");
  // A CRLF pair already contains an `\r`; the single-character searches must
  // not match inside it, so compare the earliest index first and let CRLF
  // win at the same offset.
  if (crlf !== -1 && (lf === -1 || crlf <= lf) && (cr === -1 || crlf <= cr)) {
    return { index: crlf, length: 4 };
  }
  if (lf !== -1 && (cr === -1 || lf < cr)) return { index: lf, length: 2 };
  if (cr !== -1) return { index: cr, length: 2 };
  return null;
}

/** Network errors may include an endpoint URL, request headers or a token. */
function describeNetworkError(error: unknown): string {
  const code = fields(fields(error).cause).code ?? fields(error).message;
  return typeof code === "string" && /^(ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)$/.test(code)
    ? code
    : "endpoint down";
}

/**
 * Stream-first completion for paths that can use deltas or face long
 * generations: asks for SSE first and runs one plain completion inside the
 * same call only when the endpoint rejects streaming (it already tolerates
 * JSON answers to a stream request). Callers with no delta consumer and a
 * hard latency bound (the fail-closed prompt path) use `client.complete`
 * directly instead — for them a stream attempt is pure cost.
 */
export async function completeStreamFirst(
  client: LlmClient,
  messages: readonly ChatMessage[],
  onDelta: (delta: string) => void = () => undefined,
  options?: LlmRequestOptions,
): Promise<string> {
  try {
    return await client.stream(messages, onDelta, options);
  } catch (error) {
    // A canceled caller wants no answer at all: falling back would bill a
    // second request nobody reads.
    if (isTranslationCanceled(error) || options?.signal?.aborted) {
      throw isTranslationCanceled(error) ? error : new LlmRequestCanceledError();
    }
    // Only an explicit refusal of the stream flag justifies replaying the
    // request as unary. Never restart a route after a partial or malformed 200.
    if (!(error instanceof StreamRefusedError)) throw error;
    return client.complete(messages, options);
  }
}
