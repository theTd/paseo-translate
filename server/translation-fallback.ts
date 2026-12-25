import { TRANSLATION_ROUTE_FAILED } from "../shared/translation-retry";
import {
  createLlmClient, isTransportFailure, isTranslationCanceled, LlmRequestCanceledError, EndpointUnavailable, StreamRefusedError,
  InvalidCompletionError, type ChatMessage, type LlmClient, type LlmRequestOptions,
} from "./llm-client";

import { translateGoogle, type TranslationSource } from "./google-nmt";

import { translationRequestMessage, type TranslationEndpoint, type TranslateSettingsValues } from "../shared/translate";
import { parseTranslationBatch, pickBatchNonce, wrapTranslationBatch } from "./translate-batch";

/** A backup gets a second timeout window, shared by all remaining services. */
export function routeTimeoutMs(timeoutMs: number, endpointCount: number): number {
  return endpointCount > 1 ? 2 * timeoutMs : timeoutMs;
}

/** One pass over the configured endpoints. Never replay partial output or inherit credentials. */
export function createTranslationClient(
  configured: readonly TranslationEndpoint[],
  options: {
    timeoutMs: number;
    promptCacheKey?: string;
    fetchFn?: typeof fetch;
    source?: TranslationSource;
    onSuccess?: (endpoint: TranslationEndpoint) => void;
    currentSettings?: () => Promise<TranslateSettingsValues | undefined>;
  },
): LlmClient {
  // Hold the exact options chosen at launch. A later edit may revoke a hop
  // but cannot silently substitute a destination or credential into this run.
  const endpoints = configured.map(endpoint => ({ ...endpoint }));
  const single = endpoints.length === 1;

  function exhausted(reason: string): Error {
    const error = new Error(TRANSLATION_ROUTE_FAILED + " (" + reason + ")");
    error.name = "TranslationRouteExhausted";
    return Object.assign(error, { reason });
  }

  async function stillEnabled(endpoint: TranslationEndpoint): Promise<boolean> {
    if (!options.currentSettings) return true;
    const current = await options.currentSettings();
    return !!current?.endpoints.some(e =>
      e.protocol === endpoint.protocol && e.baseUrl === endpoint.baseUrl &&
      e.model === endpoint.model && e.apiKey === endpoint.apiKey &&
      (e.fastMode ?? false) === (endpoint.fastMode ?? false) &&
      (e.reasoningEffort ?? "default") === (endpoint.reasoningEffort ?? "default"));
  }

  // A refusal from the first attempted service is fatal. The same refusal
  // from a backup says nothing about whether the first service recovered.
  function unavailableReason(error: unknown, first: boolean): string | undefined {
    if (error instanceof EndpointUnavailable) return error.reason;
    if (!first && error instanceof Error) {
      return /^Translation endpoint returned (HTTP 4\d{2})$/.exec(error.message)?.[1];
    }
    return undefined;
  }

  function canAdvance(error: unknown, index: number, first: boolean): boolean {
    return unavailableReason(error, first) !== undefined ||
      (endpoints[index].protocol === "google-nmt" && error instanceof Error && error.name === "InvalidCompletionError");
  }

  async function run(
    messages: readonly ChatMessage[],
    request?: LlmRequestOptions,
    onDelta?: (delta: string) => void,
    start = 0,
    onSuccess = options.onSuccess,
  ): Promise<string> {
    const deadline = Math.min(request?.deadline ?? Infinity, Date.now() + routeTimeoutMs(options.timeoutMs, endpoints.length));
    let emitted = false;
    let first = start === 0;
    for (let index = start; index < endpoints.length; index++) {
      const endpoint = endpoints[index];
      if (request?.signal?.aborted) throw new LlmRequestCanceledError();
      // A queued call or a later hop must respect a scope change or a removed key.
      if (options.currentSettings && !(await stillEnabled(endpoint))) {
        if (index === endpoints.length - 1) throw exhausted("settings changed");
        continue;
      }
      // Skipping a removed entry must not relax the first-request auth policy.
      const firstAttempt = first;
      first = false;
      if (deadline <= Date.now()) break;
      const timeoutMs = firstAttempt ? options.timeoutMs
        : Math.max(1, Math.min(options.timeoutMs, Math.floor((deadline - Date.now()) / (endpoints.length - index))));
      const attempt = { ...request, deadline: Math.min(deadline, Date.now() + timeoutMs) };
      const success = async (text: string) => {
        const source = request?.translationSource;
        // An untagged backup must not return to the caller's primary-first
        // streaming lane. Recover only at this hop or later in the same slot.
        if (index > 0 && source?.batch?.nonce) {
          const { batch, texts, pair } = source;
          const parsed = parseTranslationBatch(text, texts.length, source.batch.nonce);
          const producers = texts.map(() => endpoint);
          if (parsed) {
            batch.accept(parsed, producers);
          } else {
            const rows: (string | Error)[] = [];
            for (let i = 0; i < texts.length; i++) {
              try {
                rows[i] = await run(batch.messages(i), {
                  signal: request?.signal, deadline, translationSource: { texts: [texts[i]], pair },
                }, undefined, index, provider => { producers[i] = provider; });
              } catch (error) {
                if (isTranslationCanceled(error)) throw error;
                rows[i] = error instanceof Error ? error : new InvalidCompletionError("missing translation");
              }
            }
            batch.accept(rows, producers);
          }
          return "";
        }
        onSuccess?.(endpoint);
        return text;
      };
      try {
        if (endpoint.protocol === "google-nmt") {
          const source = request?.translationSource ?? options.source;
          if (!source) throw new Error("Missing source for Google Cloud Translation");
          const rows = await translateGoogle(source, endpoint, attempt.deadline, request?.signal,
            options.fetchFn, () => stillEnabled(endpoint));
          if (source.batch) {
            // Google returns an ordered array, so never parse model-generated
            // delimiters. Only unfinished items can advance beyond this service.
            const producers = rows.map(() => endpoint);
            // Only a shared failure can represent the entire batch.
            if (rows[0] instanceof Error && rows.every(row => row === rows[0])) throw rows[0];
            const retry: number[] = [];
            for (const [i, row] of rows.entries()) {
              if (!(row instanceof Error) || !canAdvance(row, index, firstAttempt)) continue;
              if (index + 1 === endpoints.length) {
                // Positional errors bypass the outer catch. Mark a spent route
                // here too, so the renderer won't immediately replay it.
                const reason = unavailableReason(row, firstAttempt);
                if (!single && reason !== undefined) rows[i] = exhausted(reason);
                continue;
              }
              retry.push(i);
            }
            if (retry.length) {
              // Keep one upstream slot and one deadline. A Google backup
              // supplies positional results, an LLM returns the subset tags.
              const batch = source.batch;
              const texts = retry.map(i => source.texts[i]);
              const nonce = texts.length > 1 ? pickBatchNonce(texts) : undefined;
              const subset: ChatMessage[] = nonce ? [
                ...messages.slice(0, -1),
                { role: "user", content: translationRequestMessage(wrapTranslationBatch(texts, nonce), source.pair, { batch: true }) },
              ] : batch.messages(retry[0]);
              const accept = (values: (string | Error)[], providers: TranslationEndpoint[]) => {
                retry.forEach((i, j) => {
                  rows[i] = values[j];
                  producers[i] = providers[j];
                });
              };
              try {
                const output = await run(subset, {
                  signal: request?.signal, deadline,
                  translationSource: { texts, pair: source.pair, batch: nonce ? {
                    nonce, messages: j => batch.messages(retry[j]), accept,
                  } : undefined },
                }, undefined, index + 1, provider => { producers[retry[0]] = provider; });
                if (!nonce) rows[retry[0]] = output;
              } catch (error) {
                if (isTranslationCanceled(error)) throw error;
                if (error instanceof Error) for (const i of retry) rows[i] = error;
              }
            }
            source.batch.accept(rows, producers);
            return "";
          }
          const result = rows[0];
          if (result instanceof Error) throw result;
          if (!request?.buffered) onDelta?.(result);
          return success(result);
        }
        const client = createLlmClient({
          // attempt.deadline bounds startup and buffered work. Visible
          // streams get the full configured idle interval after first text.
          ...endpoint, protocol: endpoint.protocol, timeoutMs: options.timeoutMs, allowLegacyEof: single,
          promptCacheKey: index === 0 ? options.promptCacheKey : undefined,
        }, options);
        if (!onDelta) return success(await client.complete(messages, attempt));
        try {
          return success(await client.stream(messages, (delta) => {
            if (delta && !request?.buffered) emitted = true;
            onDelta(delta);
          }, attempt));
        } catch (error) {
          if (!(error instanceof StreamRefusedError) || emitted) throw error;
          if (options.currentSettings && !(await stillEnabled(endpoint))) {
            if (index === endpoints.length - 1) throw exhausted("settings changed");
            continue;
          }
          // Retry just this endpoint without streaming, never the whole list.
          return success(await client.complete(messages, attempt));
        }
      } catch (error) {
        if (request?.signal?.aborted || isTranslationCanceled(error)) throw new LlmRequestCanceledError();
        // A single service keeps its own error classification and recovery semantics.
        if (single) throw error;
        if (emitted) {
          if (error instanceof InvalidCompletionError) throw error;
          const failure = new Error(TRANSLATION_ROUTE_FAILED + " (stream interrupted)");
          if (isTransportFailure(error)) failure.name = "TranslationStreamInterrupted";
          throw failure;
        }
        if (index + 1 < endpoints.length && canAdvance(error, index, firstAttempt)) continue;
        const reason = unavailableReason(error, firstAttempt);
        if (reason !== undefined) throw exhausted(reason);
        throw error;
      }
    }
    throw exhausted("timeout");
  }
  return {
    complete: (messages, request) => run(messages, request),
    stream: (messages, onDelta, request) => run(messages, request, onDelta),
  };
}
