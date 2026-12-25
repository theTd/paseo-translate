import { TRANSLATION_ROUTE_FAILED } from "../shared/translation-retry";
import {
  createLlmClient, isTransportFailure, isTranslationCanceled, LlmRequestCanceledError, EndpointUnavailable, StreamRefusedError,
  type ChatMessage, type LlmClient, type LlmEndpointConfig, type LlmRequestOptions,
} from "./llm-client";

import { translateNmt, type TranslationSource } from "./google-nmt";

import type { TranslateSettingsValues } from "../shared/translate";

type Backup = NonNullable<TranslateSettingsValues["fallbackEndpoints"]>[number];

/** One pass over the configured endpoints. Never replay partial output or inherit credentials. */
export function createTranslationClient(
  primary: LlmEndpointConfig,
  backups: readonly Backup[] | undefined,
  options: {
    primaryPosition?: number;
    fetchFn?: typeof fetch;
    source?: TranslationSource;
    onSuccess?: (backup?: Backup) => void;
    currentSettings?: () => Promise<TranslateSettingsValues | undefined>;
  },
): LlmClient {
  if (!backups?.length) return createLlmClient(primary, options);
  function exhausted(reason: string): Error {
    const error = new Error(TRANSLATION_ROUTE_FAILED + " (" + reason + ")");
    error.name = "TranslationRouteExhausted";
    return error;
  }
  const endpoints: (Backup | LlmEndpointConfig)[] = [...backups];
  endpoints.splice(Math.min(options.primaryPosition ?? 0, endpoints.length), 0, primary);

  async function stillEnabled(endpoint: Backup): Promise<boolean> {
    if (!options.currentSettings || endpoint === primary) return true;
    const current = await options.currentSettings();
    return !!current?.fallbackEndpoints?.some(e => e.protocol === endpoint.protocol &&
      e.baseUrl === endpoint.baseUrl && e.model === endpoint.model && e.apiKey === endpoint.apiKey);
  }

  function canAdvance(error: unknown, index: number): boolean {
    if (error instanceof EndpointUnavailable) return true;
    if (!(error instanceof Error)) return false;
    if (index > 0 && /^Translation endpoint returned HTTP (400|401|403|404)$/.test(error.message)) return true;
    return endpoints[index].protocol === "google-nmt" && error.name === "InvalidCompletionError";
  }

  async function run(
    messages: readonly ChatMessage[],
    request?: LlmRequestOptions,
    onDelta?: (delta: string) => void,
    start = 0,
    onSuccess = options.onSuccess,
  ): Promise<string> {
    const deadline = Math.min(request?.deadline ?? Infinity, Date.now() + 2 * primary.timeoutMs);
    let emitted = false;
    for (let index = start; index < endpoints.length; index++) {
      const endpoint = endpoints[index];
      if (request?.signal?.aborted) throw new LlmRequestCanceledError();
      // A queued call or a later hop must respect a scope change or a removed key.
      if (endpoint !== primary && !(await stillEnabled(endpoint))) {
        if (index === endpoints.length - 1) throw exhausted("settings changed");
        continue;
      }
      // Preserve a healthy primary's normal timeout regardless of list length.
      if (deadline <= Date.now()) break;
      const timeoutMs = index === 0 ? primary.timeoutMs
        : Math.max(1, Math.min(primary.timeoutMs, Math.floor((deadline - Date.now()) / (endpoints.length - index))));
      const attempt = { ...request, deadline: Math.min(deadline, Date.now() + timeoutMs) };
      const success = (text: string) => {
        onSuccess?.(endpoint === primary ? undefined : endpoint);
        return text;
      };
      try {
        if (endpoint.protocol === "google-nmt") {
          const source = request?.translationSource ?? options.source;
          if (!source) continue;
          const rows = await translateNmt(source, endpoint.apiKey, attempt.deadline, request?.signal, options.fetchFn);
          if (source.batch) {
            // Google returns an ordered array, so never parse model-generated
            // delimiters. Only unfinished items can advance beyond this service.
            const producers: (Backup | undefined)[] = rows.map(() => endpoint);
            if (rows.every(row => row instanceof Error)) throw rows[0];
            for (const [i, row] of rows.entries()) {
              if (!(row instanceof Error) || !canAdvance(row, index) || index + 1 === endpoints.length) continue;
              try {
                rows[i] = await run(source.batch.messages(i), {
                  signal: request?.signal, deadline,
                  translationSource: { texts: [source.texts[i]], pair: source.pair },
                }, undefined, index + 1, provider => { producers[i] = provider; });
              } catch (error) {
                if (isTranslationCanceled(error)) throw error;
                rows[i] = error instanceof Error ? error : row;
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
        const client = createLlmClient({ ...endpoint, protocol: endpoint.protocol, timeoutMs, allowLegacyEof: false }, options);
        if (!onDelta) return success(await client.complete(messages, attempt));
        try {
          return success(await client.stream(messages, (delta) => {
            if (delta && !request?.buffered) emitted = true;
            onDelta(delta);
          }, attempt));
        } catch (error) {
          if (!(error instanceof StreamRefusedError) || emitted) throw error;
          if (endpoint !== primary && !(await stillEnabled(endpoint))) {
            if (index === endpoints.length - 1) throw exhausted("settings changed");
            continue;
          }
          // Retry just this endpoint without streaming, never the whole list.
          return success(await client.complete(messages, attempt));
        }
      } catch (error) {
        if (request?.signal?.aborted || isTranslationCanceled(error)) throw new LlmRequestCanceledError();
        if (emitted) {
          const failure = new Error(TRANSLATION_ROUTE_FAILED + " (stream interrupted)");
          if (isTransportFailure(error)) failure.name = "TranslationStreamInterrupted";
          throw failure;
        }
        if (index + 1 < endpoints.length && canAdvance(error, index)) continue;
        if (!(error instanceof EndpointUnavailable)) throw error;
        if (index === endpoints.length - 1) {
          throw exhausted(error.reason);
        }
      }
    }
    throw exhausted("timeout");
  }
  return {
    complete: (messages, request) => run(messages, request),
    stream: (messages, onDelta, request) => run(messages, request, onDelta),
  };
}
