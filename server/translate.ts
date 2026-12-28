import { createHash, randomUUID } from "node:crypto";
import { createTranslationClient, routeTimeoutMs } from "./translation-fallback";
import type { RpcInput } from "@getpaseo/plugin";
import {
  completeStreamFirst,
  requestBaseUrl,
  isTranslationCanceled,
  LlmRequestCanceledError,
  type ChatMessage,
  type LlmClient,
} from "./llm-client";
import {
  createTranslationInflightRegistry,
  type InflightProducerContext,
  type InflightWaitOptions,
  type TranslationInflightRegistry,
} from "./translation-inflight";
import {
  createUpstreamGate,
  type UpstreamGate,
} from "./translation-upstream";
import {
  createMemoryTranslationCacheStore,
  type TranslationCacheStore,
} from "./translation-cache-store";
import type { TranslationContextManager } from "./translation-context";
import { createStepTracer } from "./memory-probe";
import type { PromptCacheKeyManager } from "./prompt-cache-key";
import type { TranslationSessionManager } from "./translation-session";
import { completeWithHiddenBackend, type TranslationBackend, type TranslationBackendFactory } from "./translation-backend";
import {
  TRANSLATION_TEXT_LIMIT,
  TRANSLATE_CLAUDE_PROVIDER_ID,
  displayTranslationDirectionEnabled,
  allEndpointsPaused,
  visibleEndpoints,
  sameLanguage,
  type TranslationEndpoint,
  resolveLanguagePair,
  resolveTranslationBatchSystemPrompt,
  resolveTranslationSystemPrompt,
  translateStreamCancelRpc,
  translateStreamPollRpc,
  translateStreamStartRpc,
  translateTextRpc,
  translationRequestMessage,
  wrapTranslationInput,
  type LanguagePair,
  type TranslateDirection,
  type TranslateSettingsValues,
} from "../shared/translate";
import { TRANSLATION_BUSY_MESSAGE, TRANSLATION_LIMIT_REFUSAL_PREFIX, TRANSLATION_ROUTE_FAILED } from "../shared/translation-retry";
import {
  isSerializedAttachment,
  promptTranslationParts,
  type PromptTranslationFragment,
} from "../shared/prompt-text";
import { translatePromptDisplay } from "./prompt-text";
import {
  STREAM_COALESCE_DELAY_MS,
  packTranslationBatches,
  parseTranslationBatch,
  pickBatchNonce,
  wrapTranslationBatch,
} from "./translate-batch";

export { MAX_CONCURRENT_UPSTREAM, MAX_QUEUED_UPSTREAM } from "./translation-upstream";

/**
 * Step markers for the translation path. A step that never finishes leaves one
 * dangling `enter` as the last line before a crash, which is the only way to
 * localize a synchronous stall: the host died with the event loop blocked, so
 * nothing sampled could report where it was.
 */
const step = createStepTracer();

export interface TranslatorDeps {
  loadConfig(): Promise<TranslateSettingsValues>;
  fetchFn?: typeof fetch;
  /**
   * Cache store consulted before every endpoint call. Defaults to an
   * in-memory store so tests and unused paths stay hermetic; the plugin
   * entry injects one persistent store shared by every translator in the
   * process.
   */
  cacheStore?: TranslationCacheStore;
  /**
   * Session translation transcripts (see translation-context.ts). Absent
   * means every translation is independent, which also keeps tests and
   * unused paths hermetic; the plugin entry injects one shared manager.
   */
  context?: TranslationContextManager;
  /**
   * Single-flight registry shared by every translator in the process (see
   * translation-inflight.ts). Absent means a private registry, which keeps
   * tests hermetic; the plugin entry injects one shared instance.
   */
  inflight?: TranslationInflightRegistry;
  /**
   * Endpoint concurrency gate shared by every translator built from these
   * deps (see translation-upstream.ts). The plugin entry injects one
   * process-wide gate so the prompt path and display jobs compete for the
   * same slots; absent means a gate cached per deps object, which keeps
   * tests hermetic.
   */
  upstream?: UpstreamGate;
  /**
   * `prompt_cache_key` resolution for the request prefix (see
   * server/prompt-cache-key.ts). Absent means no key is sent, which keeps
   * tests hermetic and gateways that reject the parameter untouched.
   */
  promptCacheKeys?: PromptCacheKeyManager;
  /** Per-agent translation session scheduler. Absent keeps standalone callers hermetic. */
  sessionManager?: TranslationSessionManager;
  /** Optional provider-specific hidden session backend. HTTP remains the fallback. */
  backendFactory?: TranslationBackendFactory;
  providerFor?: (contextKey?: string) => string | undefined;
  scopeGeneration?: (contextKey?: string) => number;
  originalNamespace?: string;
}

function checkTranslationLength(length: number): void {
  if (length <= TRANSLATION_TEXT_LIMIT) return;
  const message = `${TRANSLATION_LIMIT_REFUSAL_PREFIX} ${length} characters (limit ${TRANSLATION_TEXT_LIMIT}). Split the text into smaller parts.`;
  console.warn(`[translate] ${message}`);
  throw new Error(message);
}

/** Per-call options for translate/translateStream. */
export interface TranslateCallOptions {
  /** Host scope at display RPC start, before queueing or splitting fragments. */
  scopeGeneration?: number;
  /** Session-owned backend for contextual, non-streaming calls only. */
  promptBackend?: TranslationBackend;
  /**
   * Agent session the text belongs to. With translationContextEnabled, the
   * request is conditioned on that session's transcript and the result is
   * recorded into it; omitted means a standalone translation.
   */
  contextKey?: string;
  onItemError?: (index: number, error: unknown) => void;
  /**
   * Progress for one index of translateMany: cache hits fire once with
   * `done: true`; a lone miss streams deltas; a batch fires once per item
   * when that item's text is final.
   */
  onItem?: (index: number, update: { text: string; done: boolean }) => void;
  /**
   * Caller cancellation for translate/translateStream. A canceled caller
   * leaves the shared translation; the endpoint request is aborted only
   * when no other caller still waits for the same text.
   */
  signal?: AbortSignal;
  /**
   * Agent-bound prompt work: its endpoint call queues ahead of display jobs
   * when every upstream slot is busy (see translation-upstream.ts), so a
   * send is not stuck behind a session reopen's display translation.
   */
  priority?: boolean;
  /** Per-index cancellation for translateMany (same rules as `signal`). */
  signals?: readonly (AbortSignal | undefined)[];
}

export interface Translator {
  rememberPromptDisplay(fragments: readonly PromptTranslationFragment[], options?: TranslateCallOptions & { fromTranscript?: boolean }): Promise<void>;
  restorePromptDisplay(text: string, options?: TranslateCallOptions): Promise<string | undefined>;
  /** Uses the normal translation cache key; a miss never calls the endpoint. */
  getCachedTranslation(
    text: string,
    direction: TranslateDirection,
    options?: TranslateCallOptions,
  ): Promise<string | undefined>;
  translate(
    text: string,
    direction: TranslateDirection,
    options?: TranslateCallOptions,
  ): Promise<string>;
  /**
   * Stream-first translation for display paths. Deltas arrive through
   * `onDelta`; the resolved value is the full text. When the endpoint
   * refuses the stream, one non-streaming attempt runs inside the same call
   * (no deltas fire then) instead of surfacing the stream error.
   */
  translateStream(
    text: string,
    direction: TranslateDirection,
    onDelta: (delta: string) => void,
    options?: TranslateCallOptions,
  ): Promise<string>;
  /**
   * Display-path helper: cache/trivial items resolve immediately; a single
   * miss streams; two or more misses share tagged endpoint calls (packed
   * by item/char caps). Parse failure falls back to per-item streaming.
   * Results stay cached under the single-item key.
   */
  translateMany(
    texts: readonly string[],
    direction: TranslateDirection,
    options?: TranslateCallOptions,
  ): Promise<string[]>;
  /**
   * Exact original fragment for a previously translated user prompt, if the
   * reverse entry is still cached. Settings-independent (keyed by the
   * trimmed translated text only) so a reopened session restores its
   * originals even after endpoint or language settings changed. Returns
   * undefined on a miss; the caller keeps the translated text or falls back
   * to a cached back-translation.
   */
  restoreOriginalFragment(translatedFragment: string, contextKey?: string): string | undefined;
}

/**
 * Reverse-index key for user→agent translations. Deliberately NOT part of
 * the forward cache-key space (forward keys are JSON objects starting with
 * `{`), so the two namespaces share the store file and LRU budget without
 * colliding. Trimmed before hashing: replayed transcript blocks are trimmed
 * on read while the prompt-time fragment may carry surrounding whitespace.
 *
 * Known tradeoffs of sharing the store (see TRANSLATION_CACHE_CAPACITY):
 * every user→agent translation now occupies two entries, so the effective
 * forward capacity is roughly halved and the JSONL file grows twice as fast
 * (same compaction rules apply). Evicting a reverse entry only degrades to
 * a cached replay back-translation or the persisted text.
 *
 * The trimmed key is many-to-one by design: distinct originals that happen
 * to translate to the same trimmed text share one entry (last-write-wins)
 * and replay may show another turn's original. Machine translation is not
 * injective, so per-turn disambiguation would need prompt-time ordering
 * metadata; the mistargeted text is still same-language and fail-soft, and
 * exact triple collisions are rare enough that the ordering-free key wins.
 */
const ORIGINAL_FRAGMENT_KEY_PREFIX = "user-original:v1:";

function originalFragmentKey(translatedFragment: string): string | null {
  const normalized = translatedFragment.trim();
  if (normalized.length === 0) return null;
  return `${ORIGINAL_FRAGMENT_KEY_PREFIX}${createHash("sha256").update(normalized, "utf8").digest("hex")}`;
}

function rememberOriginalFragment(
  cache: TranslationCacheStore,
  translated: string,
  original: string,
  prefix = "",
): void {
  if (original.trim().length === 0) return;
  const key = originalFragmentKey(translated);
  if (key === null) return;
  cache.set(prefix + key, original);
}

const CJK_SOURCE_LANGUAGE_RE = /^(?:zh|ja|ko)\b|chinese|japanese|korean|中文|汉语|漢語|日本語|한국어/i;
const ENGLISH_TARGET_LANGUAGE_RE = /^en\b|^english$/i;
/** Every range that carries CJK text: kana, han, hangul, CJK punctuation, fullwidth forms. */
const CJK_TEXT_RE =
  /[\u3000-\u303f\u3040-\u30ff\u3100-\u312f\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]|[\u{20000}-\u{2fa1f}]/u;

/**
 * User→agent text this language pair does not need translated: a CJK-speaking
 * user writing to an English agent, text with no CJK character at all.
 * English instructions, paths, code and Paseo's own English system prompt all
 * fall here — the agent must receive them verbatim anyway, so a translation
 * request would only cost a round trip (and hit the length cap on long
 * prompts the agent could take as-is).
 */
export function isUntranslatableForPair(text: string, pair: LanguagePair): boolean {
  return (
    CJK_SOURCE_LANGUAGE_RE.test(pair.source.trim()) &&
    ENGLISH_TARGET_LANGUAGE_RE.test(pair.target.trim()) &&
    !CJK_TEXT_RE.test(text)
  );
}

/**
 * Cache keys gained the wire protocol (`296eb2a`) and later the session scope
 * (`9b6bf42`). Entries written before those fields existed keep the older JSON
 * shape, so an upgraded plugin misses every one of them — and since the
 * daemon default protocol also moved to `responses`, the next open re-bills
 * the whole transcript. A translation's text does not depend on the wire
 * protocol, so serve the pre-upgrade entry and promote it under the current
 * key; the legacy line then ages out through the normal LRU.
 */
function legacyAwareStore(store: TranslationCacheStore): TranslationCacheStore {
  return {
    get(key) {
      const value = store.get(key);
      if (value !== undefined) return value;
      const legacy = legacyCacheKey(key);
      if (legacy === undefined) return undefined;
      const older = store.get(legacy);
      if (older === undefined) return undefined;
      store.set(key, older);
      return older;
    },
    set(key, value) {
      store.set(key, value);
    },
    stats() {
      return store.stats();
    },
  };
}

const PROMPT_DISPLAY_KEY_PREFIX = "prompt-display:v1:";

/**
 * The pre-upgrade shape of `key`: the same JSON without `protocol` and
 * `scope`. Those are the only fields added since the first persistent cache
 * format, and `JSON.parse`/`stringify` preserves the remaining order, so the
 * result is byte-identical to what the older code wrote. Non-JSON keys
 * (restored-original fragments) have no legacy variant.
 */
function legacyCacheKey(key: string): string | undefined {
  const prefix = key.startsWith(PROMPT_DISPLAY_KEY_PREFIX) ? PROMPT_DISPLAY_KEY_PREFIX : "";
  const encoded = key.slice(prefix.length);
  if (!encoded.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const fields = { ...(parsed as Record<string, unknown>) };
  if (!("protocol" in fields) && !("scope" in fields)) return undefined;
  delete fields["protocol"];
  delete fields["scope"];
  return `${prefix}${JSON.stringify(fields)}`;
}

/**
 * One endpoint gate per deps object. The plugin entry builds every translator
 * from the same deps instance, so this is the process-wide upstream cap
 * there; a test that builds fresh deps keeps its own gate. An injected gate
 * always wins.
 */
const sharedUpstreamGates = new WeakMap<TranslatorDeps, UpstreamGate>();

function upstreamGateFor(deps: TranslatorDeps): UpstreamGate {
  if (deps.upstream !== undefined) return deps.upstream;
  let gate = sharedUpstreamGates.get(deps);
  if (gate === undefined) {
    gate = createUpstreamGate();
    sharedUpstreamGates.set(deps, gate);
  }
  return gate;
}

/**
 * Cached translation service shared by the prompt path (fail closed, unary),
 * the timeline renderer path (display only, unary fallback), and the
 * streaming renderer path (display only, stream-first). Settings are re-read
 * per call so a settings save applies to the next translation without a
 * plugin reload.
 */
export function createTranslator(deps: TranslatorDeps): Translator {
  const cache = legacyAwareStore(deps.cacheStore ?? createMemoryTranslationCacheStore());
  const inflight = deps.inflight ?? createTranslationInflightRegistry();
  const upstream = upstreamGateFor(deps);
  function scopedSettings(values: TranslateSettingsValues, key?: string): TranslateSettingsValues {
    const provider = deps.providerFor?.(key);
    return {
      ...values,
      endpoints: visibleEndpoints(values, provider),
      claudePromptTranslationOptIn: provider === TRANSLATE_CLAUDE_PROVIDER_ID && values.claudePromptTranslationOptIn,
    };
  }

  const claudePrefix = (id?: string) => deps.originalNamespace ?? (deps.providerFor?.(id) === TRANSLATE_CLAUDE_PROVIDER_ID ? "claude:" : "");

  // Read v1 entries under their old URL or producer prefix only on a miss.
  // All new writes use the producing service, independent of its position.
  function readCached(key: TranslationKey, values: TranslateSettingsValues, endpoint: TranslationEndpoint) {
    const current = serviceKey(key, endpoint);
    const hit = cache.get(current);
    if (hit !== undefined) return hit;
    let old = endpoint.baseUrl.endsWith("/") ? cache.get(serviceKey(key, endpoint, true)) : undefined;
    if (old === undefined && values.endpoints.length > 1 && (endpoint.reasoningEffort ?? "default") === "default") {
      const prefixes = oldBackupPrefixes(endpoint);
      for (const base of values.endpoints) {
        if (base === endpoint || base.protocol === "google-nmt") continue;
        for (const baseKey of legacyServiceKeys(key, base)) {
          for (const prefix of prefixes) {
            old = cache.get(prefix + baseKey);
            if (old !== undefined) break;
          }
          if (old !== undefined) break;
        }
        if (old !== undefined) break;
      }
    }
    if (old !== undefined) cache.set(current, old);
    return old;
  }

  function lookupTranslation(key: TranslationKey, values: TranslateSettingsValues) {
    if (key.scope && key.direction === "user-to-agent" && values.claudePromptTranslationOptIn) {
      const hidden = cache.get(hiddenKey(key));
      if (hidden !== undefined) return hidden;
    }
    for (const endpoint of values.endpoints) {
      const hit = readCached(key, values, endpoint);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  const backendCache = new Map<string, Promise<TranslationBackend>>();

  async function backendFor(scopeKey: string | undefined): Promise<TranslationBackend | undefined> {
    if (scopeKey === undefined || deps.backendFactory === undefined) return undefined;
    let backend = backendCache.get(scopeKey);
    if (backend === undefined) {
      backend = Promise.resolve(deps.backendFactory.create(scopeKey));
      backendCache.set(scopeKey, backend);
    }
    return backend;
  }

  type PreparedMiss = {
    key: TranslationKey;
    inflightKey: string;
    source: { endpoint?: TranslationEndpoint };
    originalPrefix: string;
    readCache: () => string | undefined;
    canUseHidden: () => Promise<boolean>;
    totalTimeoutMs: number;
    client: LlmClient;
    prefixMessages: ChatMessage[];
    systemPrompt: string;
    batchPrompt: () => string;
    /** Bare wrapped source, recorded as the context turn's user side. */
    userContent: string;
    /** Framed final user message actually sent (see translationRequestMessage). */
    requestContent: string;
    /** Endpoint timeout; also bounds the fail-closed path's wait on a shared translation. */
    timeoutMs: number;
    direction: TranslateDirection;
    contextMaxChars: number;
    recordContext?: { scopeKey: string; provider?: string };
  };
  type SetupResult = { trivial: string } | { cached: string } | PreparedMiss;
  type CacheLookup = { trivial: string } | {
    key: TranslationKey;
    values: TranslateSettingsValues;
    pair: LanguagePair;
    positions: number[];
    systemPrompt: string;
    scopeKey: string | undefined;
  };

  async function prepareCacheLookup(
    text: string,
    direction: TranslateDirection,
    contextKey?: string,
  ): Promise<CacheLookup> {
    if (text.trim().length === 0) return { trivial: text } as const;
    const doneConfig = step.start("lookup.config");
    const configured = await deps.loadConfig().finally(doneConfig);
    const values = scopedSettings(configured, contextKey);
    const pair = resolveLanguagePair(values, direction);
    // Already in the agent's language: pass it through before the length cap,
    // which exists for the endpoint, not for the inner agent.
    if (sameLanguage(pair.source, pair.target) || (direction === "user-to-agent" && isUntranslatableForPair(text, pair))) {
      return { trivial: text } as const;
    }
    if (allEndpointsPaused(configured.endpoints)) {
      throw new Error("All translation services are paused. Enable a service in Translate settings.");
    }
    if (!values.endpoints.length) throw new Error("No translation service configured for this agent. Put a compatible service first in Translate settings.");
    checkTranslationLength(text.length);
    const systemPrompt = resolveTranslationSystemPrompt(values, pair);
    const context = deps.context;
    const useContext =
      context !== undefined && contextKey !== undefined && values.translationContextEnabled;
    if (useContext && deps.sessionManager !== undefined) {
      deps.sessionManager.ensureConfiguration(
        contextKey,
        JSON.stringify({
          source: pair.source,
          target: pair.target,
          systemPrompt,
          endpoint: serviceId(values.endpoints[0]),
        }),
      );
    }
    // The key covers everything that changes the output: direction,
    // language pair, effective system prompt, endpoint (base URL + model +
    // wire protocol, so switching providers invalidates), reasoning effort,
    // and text.
    // Editing settings invalidates old entries instead of serving stale
    // translations. On the context path the session's scope key joins the
    // key: a translation conditioned on one session's transcript must not
    // leak into another session's (or a standalone) request. The memory
    // digest deliberately stays OUT: compaction rewrites the memory, and a
    // memory-bearing key would invalidate every cached translation of that
    // session the moment it compacted — re-billing the whole session on its
    // next open. Turns stay out of the key too; within one session the first
    // rendering of a text wins, which itself serves consistency.
    const doneKey = step.start("lookup.key", `chars=${text.length}`);
    const key = cacheKey({
      text,
      direction,
      pair,
      systemPrompt,
      ...(useContext ? { scopeKey: contextKey } : {}),
    });
    doneKey();
    const positions = values.endpoints.map(endpoint => configured.endpoints.indexOf(endpoint) + 1);
    return { key, values, pair, positions, systemPrompt, scopeKey: useContext ? contextKey : undefined };
  }

  async function setup(
    text: string,
    direction: TranslateDirection,
    contextKey?: string,
    generation = deps.scopeGeneration?.(contextKey),
  ): Promise<SetupResult> {
    const lookup = await prepareCacheLookup(text, direction, contextKey);
    if ("trivial" in lookup) return lookup;
    const { key, values, pair, systemPrompt, scopeKey } = lookup;
    // The hard cap bounds active sessions that outpace the idle compaction
    // policy: past twice the configured size the oldest pairs drop out.
    const doneSnapshot = step.start("context.snapshot", `scope=${scopeKey ?? "none"}`);
    const snapshot = scopeKey !== undefined
      ? deps.context?.snapshot(scopeKey, direction, {
          hardCapChars: values.translationContextMaxChars * 2,
        })
      : undefined;
    doneSnapshot();
    const doneCache = step.start("cache.get");
    const cached = lookupTranslation(key, values);
    doneCache();
    // get() refreshes recency inside the store; a hit skips the endpoint.
    if (cached !== undefined) {
      // A cache hit is still translation activity: keep the idle clock from
      // judging a hot-cache session as idle and compacting it mid-flow.
      if (scopeKey !== undefined) deps.context?.touch(scopeKey);
      return { cached } as const;
    }
    const promptCacheKey = lookup.positions[0] !== 1 || scopeKey === undefined ? undefined : resolveSessionPromptCacheKey(scopeKey);
    if (scopeKey !== undefined) await backendFor(scopeKey);
    const source: PreparedMiss["source"] = {};
    const currentSettings = async () => {
      const current = scopedSettings(await deps.loadConfig(), contextKey);
      const updatedPair = resolveLanguagePair(current, direction);
      if (deps.scopeGeneration?.(contextKey) !== generation || updatedPair.source !== pair.source || updatedPair.target !== pair.target ||
          (scopeKey && !current.translationContextEnabled) ||
          resolveTranslationSystemPrompt(current, pair) !== systemPrompt ||
          (displayTranslationDirectionEnabled(values, direction) && !displayTranslationDirectionEnabled(current, direction))) {
        return undefined;
      }
      return current;
    };
    const client = createTranslationClient(values.endpoints, {
      positions: lookup.positions,
      timeoutMs: values.translationTimeoutMs,
      promptCacheKey,
      fetchFn: deps.fetchFn,
      currentSettings,
      source: { texts: [text], pair },
      onSuccess: endpoint => { source.endpoint = endpoint; },
    });
    const systemContent =
      snapshot !== undefined && snapshot.memory.length > 0
        ? `${systemPrompt}\n\nEstablished translation conventions for this session (apply consistently):\n${snapshot.memory}`
        : systemPrompt;
    const messages: ChatMessage[] = [{ role: "system", content: systemContent }];
    if (snapshot !== undefined) {
      for (const turn of snapshot.turns) {
        messages.push(
          { role: "user", content: turn.user },
          { role: "assistant", content: turn.assistant },
        );
      }
    }
    const userContent = wrapTranslationInput(text);
    // Concurrent jobs must agree on destinations and credentials. Never put
    // these in-memory fingerprints in completed translations or history.
    const fingerprint = (e: TranslationEndpoint) => digest(JSON.stringify([serviceId(e), e.apiKey, e.fastMode ?? false]));
    const route = values.endpoints.map(fingerprint);
    return {
      key,
      source,
      originalPrefix: claudePrefix(contextKey),
      readCache: () => lookupTranslation(key, values),
      canUseHidden: async () => {
        const current = await currentSettings();
        return values.claudePromptTranslationOptIn === true && current?.claudePromptTranslationOptIn === true &&
          current.translatePrompts && current.endpoints.some(endpoint => route.includes(fingerprint(endpoint)));
      },
      inflightKey: JSON.stringify([key, route, !!values.claudePromptTranslationOptIn, generation]),
      totalTimeoutMs: routeTimeoutMs(values.translationTimeoutMs, route.length),
      client,
      prefixMessages: messages,
      systemPrompt,
      batchPrompt: () => resolveTranslationBatchSystemPrompt(values, pair),
      userContent,
      requestContent: translationRequestMessage(userContent, pair),
      timeoutMs: values.translationTimeoutMs,
      direction,
      contextMaxChars: values.translationContextMaxChars,
      ...(scopeKey !== undefined ? { recordContext: { scopeKey, provider: deps.providerFor?.(contextKey) } } : {}),
    } as const;
  }


  function requestMessages(prepared: {
    prefixMessages: ChatMessage[];
    requestContent: string;
  }): ChatMessage[] {
    return [...prepared.prefixMessages, { role: "user", content: prepared.requestContent }];
  }

  function requestMessagesAtExecution(prepared: PreparedMiss): ChatMessage[] {
    const scopeKey = prepared.recordContext?.scopeKey;
    if (scopeKey === undefined || deps.context === undefined) return requestMessages(prepared);
    const snapshot = deps.context.snapshot(scopeKey, prepared.direction, {
      hardCapChars: prepared.contextMaxChars * 2,
    });
    const messages: ChatMessage[] = [];
    const systemContent = snapshot.memory.length > 0
      ? `${prepared.systemPrompt}\n\nEstablished translation conventions for this session (apply consistently):\n${snapshot.memory}`
      : prepared.systemPrompt;
    messages.push({ role: "system", content: systemContent });
    for (const turn of snapshot.turns) {
      messages.push({ role: "user", content: turn.user }, { role: "assistant", content: turn.assistant });
    }
    messages.push({ role: "user", content: prepared.requestContent });
    return messages;
  }

  function commitTranslation(
    prepared: PreparedMiss,
    source: string,
    translated: string,
    direction: TranslateDirection,
  ): void {
    const done = step.start("commit", `chars=${translated.length}`);
    const producer = prepared.source.endpoint;
    cache.set(producer ? serviceKey(prepared.key, producer) : hiddenKey(prepared.key), translated);
    if (direction === "user-to-agent") rememberOriginalFragment(cache, translated, source, prepared.originalPrefix);
    if (prepared.recordContext !== undefined && producer?.protocol !== "google-nmt") {
      deps.context?.record(
        prepared.recordContext.scopeKey,
        direction,
        prepared.userContent,
        translated,
        prepared.recordContext.provider,
      );
    }
    done();
  }

  function runInTranslationSession<T>(
    prepared: { recordContext?: { scopeKey: string } },
    lane: "prompt" | "display",
    task: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const scopeKey = prepared.recordContext?.scopeKey;
    if (scopeKey === undefined || deps.sessionManager === undefined) return task(signal);
    return deps.sessionManager.run(scopeKey, lane, task, signal);
  }

  function resolveSessionPromptCacheKey(scopeKey: string): string | undefined {
    const sessionKey = deps.sessionManager?.getOrCreate(scopeKey).promptCacheKey;
    if (sessionKey !== undefined) return sessionKey;
    return deps.promptCacheKeys?.resolve(scopeKey).key;
  }

  /** Endpoint work for one streamed miss; publishes progress, commits on success. */
  function streamProducer(
    prepared: PreparedMiss,
    source: string,
    direction: TranslateDirection,
    priority = false,
  ): (context: InflightProducerContext) => Promise<string> {
    return async ({ signal, progress }) => {
      let accumulated = "";
      const done = step.start("endpoint.stream", `chars=${prepared.requestContent.length}`);
      const translated = await runInTranslationSession(
        prepared,
        "display",
        (sessionSignal) => upstream.run(
          async () => {
            const backend = await backendFor(prepared.recordContext?.scopeKey);
            const onDelta = (delta: string) => {
              const doneDelta = step.start("translate.accumulate", `chars=${accumulated.length} delta=${delta.length}`);
              accumulated += delta;
              progress(accumulated);
              doneDelta();
            };
            const request = {
              client: prepared.client,
              messages: requestMessagesAtExecution(prepared),
              signal: sessionSignal,
              onDelta,
            };
            if (backend === undefined || backend.kind === "http") return completeStreamFirst(request.client, [...request.messages], onDelta, { signal: sessionSignal });
            try {
              return await backend.stream(request);
            } catch (error) {
              // Provider-specific hidden sessions are best effort. A failed
              // hidden query must never make the visible translation path
              // unusable; retry through the configured HTTP endpoint.
              if (accumulated.length > 0 || sessionSignal.aborted || isTranslationCanceled(error)) throw error;
              return completeStreamFirst(request.client, [...request.messages], onDelta, { signal: sessionSignal });
            }
          },
          { signal: sessionSignal, priority },
        ),
        signal,
      ).finally(done);
      commitTranslation(prepared, source, translated, direction);
      return translated;
    };
  }

  // The SDK's global declarations omit Node's static AbortSignal helpers.
  const nodeSignal = AbortSignal as typeof AbortSignal & {
    any(signals: AbortSignal[]): AbortSignal;
    timeout(ms: number): AbortSignal;
  };

  /**
   * Endpoint work for one fail-closed miss: one bounded completion, no
   * stream attempt — nobody consumes deltas on that path, so stream-first
   * would only double the worst case past translationTimeoutMs and tax
   * SSE-refusing endpoints a refused request on every call.
   */
  function completeProducer(
    prepared: PreparedMiss,
    source: string,
    direction: TranslateDirection,
    route: { priority?: boolean; promptBackend?: TranslationBackend; recoveryDeadline?: number; ownerSignal?: AbortSignal },
  ): (context: Pick<InflightProducerContext, "signal">) => Promise<string> {
    const { priority, promptBackend, recoveryDeadline } = route;
    return async ({ signal }) => {
      const signals = [signal];
      if (promptBackend && route.ownerSignal) signals.push(route.ownerSignal);
      if (promptBackend?.closedSignal) signals.push(promptBackend.closedSignal);
      const done = step.start("endpoint.complete", `chars=${prepared.requestContent.length}`);
      const translated = await runInTranslationSession(
        prepared,
        "prompt",
        (sessionSignal) => upstream.run(
          async () => {
            const request = {
              client: prepared.client,
              messages: requestMessagesAtExecution(prepared),
              signal: sessionSignal,
            };
            if (promptBackend || recoveryDeadline !== undefined) {
              // The owning prompt may have waited on both the display and the upstream queue.
              if (promptBackend && !(await prepared.canUseHidden())) {
                throw new Error(TRANSLATION_ROUTE_FAILED + " (settings changed)");
              }
              return completeWithHiddenBackend(
                promptBackend, request, prepared.timeoutMs,
                recoveryDeadline ?? Date.now() + prepared.totalTimeoutMs,
                recoveryDeadline !== undefined, signal,
              );
            }
            const backend = await backendFor(prepared.recordContext?.scopeKey);
            if (backend === undefined || backend.kind === "http") return request.client.complete([...request.messages], { signal: request.signal });
            try {
              return await backend.complete(request);
            } catch (error) {
              if (sessionSignal.aborted || isTranslationCanceled(error)) throw error;
              return request.client.complete([...request.messages], { signal: request.signal });
            }
          },
          { signal: sessionSignal, priority },
        ),
        // A display waiter can keep shared HTTP alive, but cannot own Claude quota.
        signals.length > 1 ? nodeSignal.any(signals) : signal,
      ).catch(error => {
        // Distinguish a departed owner from SDK cancellation across plugin bundles.
        if (promptBackend && (route.ownerSignal?.aborted || promptBackend.closedSignal?.aborted) &&
            isTranslationCanceled(error)) {
          throw Object.assign(new LlmRequestCanceledError(), { hiddenOwnerCanceled: true });
        }
        throw error;
      }).finally(done);
      commitTranslation(prepared, source, translated, direction);
      return translated;
    };
  }

  /**
   * Joins the translation already running for this key, serves a result
   * committed since `setup` looked, or starts `produce`. Everything happens
   * in one synchronous stretch, so two callers can never both start the
   * same key (the registry check, cache re-check and start share no await).
   */
  function joinOrStart(
    prepared: PreparedMiss,
    source: string,
    produce: (context: InflightProducerContext) => Promise<string>,
    options: InflightWaitOptions,
  ): Promise<string> {
    const joined = inflight.join(prepared.inflightKey, options);
    if (joined !== undefined) return joined.then(text => rememberJoined(prepared, source, text));
    const committed = prepared.readCache();
    if (committed !== undefined) return Promise.resolve(rememberJoined(prepared, source, committed));
    return inflight.start(prepared.inflightKey, produce, options);
  }

  // A context-free producer may belong to another provider. Each waiter
  // records its own reverse link without committing another transcript turn.
  function rememberJoined(prepared: PreparedMiss, source: string, text: string) {
    if (prepared.direction === "user-to-agent") rememberOriginalFragment(cache, text, source, prepared.originalPrefix);
    return text;
  }

  /**
   * The fail-closed path joining a display translation of the same text
   * keeps its own hard bound: it waits at most `timeoutMs`, exactly as long
   * as its own completion could have taken, then fails closed. The shared
   * translation keeps running for its other waiters and lands in the cache.
   */
  async function joinBounded(
    joined: (signal: AbortSignal, timeout: AbortSignal) => Promise<string> | undefined,
    timeoutMs: number,
    outer: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const timeout = nodeSignal.timeout(timeoutMs);
    try {
      return await joined(outer ? nodeSignal.any([outer, timeout]) : timeout, timeout);
    } catch (error) {
      if (timeout.aborted) {
        throw new Error(
          `Translation endpoint request failed after ${timeoutMs}ms (waiting for a running translation of the same text)`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * One tagged endpoint call for a pack of misses (display path only).
   * Commits and returns the per-item translations, or null when the answer
   * lost its item tags so the caller streams those items one by one.
   */
  async function runPackUpstream(
    packPrepared: readonly PreparedMiss[],
    packTexts: readonly string[],
    direction: TranslateDirection,
    signal: AbortSignal,
    priority: boolean,
  ): Promise<(string | Error)[] | null> {
    const first = packPrepared[0];
    if (first === undefined) throw new Error("Invariant: empty translation pack");
    const nonce = pickBatchNonce(packTexts);
    const pair = { source: first.key.source, target: first.key.target };
    const batchPrompt = first.batchPrompt();
    const prefix = requestMessagesAtExecution(first).slice(0, -1);
    const system = prefix[0];
    const withBatchSystem: ChatMessage[] =
      system !== undefined && system.role === "system"
        ? [
            {
              role: "system",
              content: system.content.startsWith(first.systemPrompt)
                ? batchPrompt + system.content.slice(first.systemPrompt.length)
                : batchPrompt,
            },
            ...prefix.slice(1),
          ]
        : [{ role: "system", content: batchPrompt }, ...prefix];
    const messages: ChatMessage[] = [
      ...withBatchSystem,
      {
        role: "user",
        content: translationRequestMessage(wrapTranslationBatch(packTexts, nonce), pair, {
          batch: true,
        }),
      },
    ];
    let positional: (string | Error)[] | undefined;
    const output = await runInTranslationSession(
      first,
      "display",
      (sessionSignal) => upstream.run(
        () => completeStreamFirst(first.client, messages, undefined, {
          signal: sessionSignal, buffered: true,
          translationSource: {
            texts: packTexts, pair,
            batch: {
              nonce,
              messages: i => requestMessagesAtExecution(packPrepared[i]),
              accept(rows, producers) {
                positional = rows;
                producers.forEach((producer, i) => {
                  packPrepared[i].source.endpoint = producer;
                });
              },
            },
          },
        }),
        { signal: sessionSignal, priority },
      ),
      signal,
    );
    const parsed = positional ?? parseTranslationBatch(output, packTexts.length, nonce);
    if (parsed === null) return null;
    parsed.forEach((translated, offset) => {
      const prepared = packPrepared[offset];
      const source = packTexts[offset];
      if (prepared !== undefined && source !== undefined && typeof translated === "string") {
        if (!positional) Object.assign(prepared.source, first.source);
        commitTranslation(prepared, source, translated, direction);
      }
    });
    return parsed;
  }

  /** Converts append-only registry progress (full text so far) into deltas. */
  function deltaForwarder(onDelta: (delta: string) => void): (text: string) => void {
    let sentChars = 0;
    return (text) => {
      // One inflight entry only publishes its own growing accumulation. Track
      // the offset instead of comparing the whole prefix on every delta.
      if (text.length <= sentChars) return;
      const delta = text.slice(sentChars);
      sentChars = text.length;
      const done = step.start("translate.forward", `chars=${text.length} delta=${delta.length}`);
      onDelta(delta);
      done();
    };
  }

  /**
   * Cache scope for one user→agent display translation: the session key when
   * the context path is active, undefined for standalone translations. The
   * memory digest deliberately stays out of the key (see cacheKey's
   * scopeKey): compaction rewrites the memory, so a memory-bearing key would
   * re-bill every prompt display of a compacted session on its next open.
   */
  function promptDisplayScope(
    values: TranslateSettingsValues,
    contextKey?: string,
  ): string | undefined {
    return deps.context !== undefined &&
      contextKey !== undefined &&
      values.translationContextEnabled
      ? contextKey
      : undefined;
  }

  return {
    async getCachedTranslation(text, direction, options) {
      const lookup = await prepareCacheLookup(text, direction, options?.contextKey);
      if ("trivial" in lookup) return lookup.trivial;
      return lookupTranslation(lookup.key, lookup.values);
    },
    async rememberPromptDisplay(fragments, options) {
      const values = scopedSettings(await deps.loadConfig(), options?.contextKey);
      if (sameLanguage(values.userLanguage, values.agentLanguage)) return;
      const scope = promptDisplayScope(values, options?.contextKey);
      // Live rows may omit attachment JSON that replayed rows retain.
      const prose = fragments.filter((fragment) => !isSerializedAttachment(fragment.original));
      const variants = prose.length === fragments.length ? [fragments] : [fragments, prose];
      variantsLoop: for (const variant of variants) {
        const original = variant.map((fragment) => fragment.original).join("\n").trim();
        const translated = variant.map((fragment) => fragment.translated).join("\n").trim();
        const parts = promptTranslationParts(original);
        if (parts === null) continue;
        const display = translated.slice(parts.prefix.length);
        // A composed bubble can contain fragments from multiple endpoints.
        // Preserve the exact originals independently for replay and titles.
        const providers = new Set<string>();
        const namespace = claudePrefix(options?.contextKey);
        for (const fragment of variant) {
          const part = promptTranslationParts(fragment.original);
          if (!part || fragment.original === fragment.translated) continue;
          const key = promptKey(values, part.body, scope);
          const result = fragment.translated.slice(part.prefix.length);
          const producer = values.endpoints.find(e => readCached(key, values, e) === result);
          if (producer) providers.add(serviceId(producer));
          else if (values.claudePromptTranslationOptIn && cache.get(hiddenKey(key)) === result) providers.add("hidden");
          else {
            // On replay, the shown original may itself be a back-translation.
            // Only trust it while its producing service is still configured.
            if (!options?.fromTranscript) continue variantsLoop;
            const back = promptKey(values, result, scope, "agent-to-user");
            const source = values.endpoints.find(e => readCached(back, values, e) === part.body);
            if (!source) continue variantsLoop;
            providers.add(serviceId(source));
          }
        }
        if (!providers.size && display !== parts.body) continue;
        const write = (key: TranslationKey) => {
          cache.set(namespace + displayKey(key), JSON.stringify({ providers: [...providers], display }));
        };
        write(promptKey(values, parts.body, scope));
        if (scope !== undefined) {
          // Scope-free mirror. The prompt path and the display path do not
          // always agree on a session identity: the ACP proxy keys by its
          // inner ACP session id (the connector cannot see the paseo agent
          // id), while the client display path keys by the agent id. Without
          // the mirror, an ACP prompt's own-scope entry is unreadable from
          // the display path and the prompt would be translated a second
          // time. Read only after this session's own entry misses (see
          // restorePromptDisplay), so per-session terminology still wins
          // whenever it is addressable.
          write(promptKey(values, parts.body));
        }
      }
    },
    async restorePromptDisplay(text, options) {
      const values = scopedSettings(await deps.loadConfig(), options?.contextKey);
      if (sameLanguage(values.userLanguage, values.agentLanguage)) return text;
      const scope = promptDisplayScope(values, options?.contextKey);
      const namespace = claudePrefix(options?.contextKey);
      // A revoked snapshot is not a miss: a different session's scope-free
      // display must not replace what this session actually sent.
      const read = (key: TranslationKey): string | null | undefined => {
        const enabled = new Set(values.endpoints.map(serviceId));
        if (values.claudePromptTranslationOptIn && namespace) enabled.add("hidden");
        const stored = namespace + displayKey(key);
        const raw = cache.get(stored);
        if (raw !== undefined) {
          try {
            const { providers, display } = JSON.parse(raw);
            if (typeof display !== "string" || !Array.isArray(providers)) return undefined;
            if (providers.length ? providers.every(p => enabled.has(p)) : display === text) return display;
          } catch { return undefined; }
          return null;
        }
        return restoreV1Display(cache, values.endpoints, key, namespace, stored);
      };
      const own = read(promptKey(values, text, scope));
      if (own !== undefined || scope === undefined) return own ?? undefined;
      return read(promptKey(values, text)) ?? undefined;
    },
    async translate(text, direction, options) {
      const prepared = await setup(text, direction, options?.contextKey, options?.scopeGeneration);
      if ("trivial" in prepared) return prepared.trivial;
      if ("cached" in prepared) {
        // A cache hit still records the reverse entry: entries translated
        // before the reverse index existed (or evicted from it while the
        // forward entry survived) become restorable on next use. The hit
        // deliberately does NOT append to the session transcript — the pair
        // either already sits in it or belongs to another session.
        if (direction === "user-to-agent") rememberOriginalFragment(cache, prepared.cached, text, claudePrefix(options?.contextKey));
        return prepared.cached;
      }
      // The user-message display job starts as soon as the prompt row
      // renders, concurrently with this fail-closed translation. Sharing the
      // in-flight request makes both see one result: the bubble shows
      // exactly what the agent received, billed once.
      const promptBackend = direction === "user-to-agent" && prepared.recordContext ? options?.promptBackend : undefined;
      if (inflight.has(prepared.inflightKey)) {
        const deadline = Date.now() + prepared.totalTimeoutMs;
        const canRecover = direction === "user-to-agent" && options?.priority;
        const joined = await joinBounded(
          (signal, timeout) => inflight.join(prepared.inflightKey, {
            signal,
            // A connection loss allows one shared unary pass. A spent route
            // can only be rescued by the submitting session's hidden backend.
            recover: canRecover ? ({ partial, transport, sharedSignal }) => {
              const hidden = partial ? undefined : promptBackend;
              if (!hidden && !transport) return undefined;
              // Shared HTTP survives Stop but still expires while queued.
              return completeProducer(prepared, text, direction, {
                priority: true, promptBackend: hidden, recoveryDeadline: deadline, ownerSignal: options?.signal,
              })({ signal: hidden ? signal : nodeSignal.any([sharedSignal, timeout]) });
            } : undefined,
          }),
          prepared.totalTimeoutMs,
          options?.signal,
        ).catch(error => {
          // A reopened session may have joined the previous owner's hidden job.
          // Start once under the live owner after the canceled entry is gone.
          if (promptBackend && !promptBackend.closedSignal?.aborted && !options?.signal?.aborted &&
              error?.hiddenOwnerCanceled === true) return undefined;
          throw error;
        });
        if (joined !== undefined) return rememberJoined(prepared, text, joined);
      }
      const produce = completeProducer(prepared, text, direction, {
        priority: options?.priority, promptBackend, ownerSignal: options?.signal,
      });
      return joinOrStart(prepared, text, produce, {
        display: !options?.priority && !promptBackend,
        signal: options?.signal,
      });
    },
    async translateStream(text, direction, onDelta, options) {
      const prepared = await setup(text, direction, options?.contextKey, options?.scopeGeneration);
      if ("trivial" in prepared) return prepared.trivial;
      if ("cached" in prepared) {
        if (direction === "user-to-agent") rememberOriginalFragment(cache, prepared.cached, text, claudePrefix(options?.contextKey));
        return prepared.cached;
      }
      return joinOrStart(prepared, text, streamProducer(prepared, text, direction, options?.priority === true), {
        display: true,
        onProgress: deltaForwarder(onDelta),
        signal: options?.signal,
      });
    },
    async translateMany(texts, direction, options) {
      const onItem = options?.onItem;
      const signals = options?.signals;
      const priority = options?.priority === true;
      if (texts.length === 0) return [];
      const preparedList: SetupResult[] = [];
      for (const text of texts) {
        preparedList.push(await setup(text, direction, options?.contextKey, options?.scopeGeneration));
      }
      const results: string[] = texts.map(() => "");
      const finish = (index: number, text: string) => {
        results[index] = text;
        onItem?.(index, { text, done: true });
      };
      const progressFor = (index: number) => (text: string) => {
        onItem?.(index, { text, done: false });
      };

      // From here to the last join there is no await: classification, entry
      // creation and joins form one synchronous stretch, so an entry seen
      // as running cannot settle in between (see joinOrStart).
      //
      // Identical source texts are translated once, not once per
      // occurrence: the first miss of a key starts it ("fresh"), every
      // other occurrence — and every key some other caller is already
      // translating — joins the running entry ("followers").
      const fresh: number[] = [];
      const followers: number[] = [];
      const freshKeys = new Set<string>();
      const misses = new Map<number, PreparedMiss>();
      for (let index = 0; index < preparedList.length; index += 1) {
        const prepared = preparedList[index];
        const source = texts[index] ?? "";
        if (prepared === undefined) continue;
        if ("trivial" in prepared) {
          finish(index, prepared.trivial);
          continue;
        }
        if ("cached" in prepared) {
          if (direction === "user-to-agent") rememberOriginalFragment(cache, prepared.cached, source, claudePrefix(options?.contextKey));
          finish(index, prepared.cached);
          continue;
        }
        const committed = prepared.readCache();
        if (committed !== undefined) {
          finish(index, rememberJoined(prepared, source, committed));
          continue;
        }
        misses.set(index, prepared);
        if (inflight.has(prepared.inflightKey) || freshKeys.has(prepared.inflightKey)) {
          followers.push(index);
        } else {
          freshKeys.add(prepared.inflightKey);
          fresh.push(index);
        }
      }

      const waits: Array<Promise<void>> = [];
      const track = (index: number, wait: Promise<string>) => {
        waits.push(wait.then((text) => finish(index, text), error => {
          if (!isTranslationCanceled(error)) options?.onItemError?.(index, error);
          throw error;
        }));
      };
      // Packs run one after another (a reopened long session must not fire
      // every batch at once); tag-less batch answers fall back to per-item
      // streams on their own sequential lane.
      const packLane = createSequentialLane();
      const fallbackLane = createSequentialLane();
      const packs = packTranslationBatches(fresh.map((index) => texts[index] ?? ""));
      let offset = 0;
      for (const pack of packs) {
        const packIndexes = fresh.slice(offset, offset + pack.length);
        offset += pack.length;
        if (packIndexes.length === 1) {
          // A lone miss streams, so the renderer shows progress.
          const index = packIndexes[0] as number;
          const prepared = misses.get(index) as PreparedMiss;
          const produce = streamProducer(prepared, texts[index] ?? "", direction, priority);
          track(
            index,
            inflight.start(prepared.inflightKey, (context) => packLane(() => produce(context)), {
              display: true,
              onProgress: progressFor(index),
              signal: signals?.[index],
            }),
          );
          continue;
        }
        const packPrepared = packIndexes.map((index) => misses.get(index) as PreparedMiss);
        const packTexts = packIndexes.map((index) => texts[index] ?? "");
        // One tagged request for the whole pack. A single item leaving does
        // not abort it (the other items still want their translations); it
        // is aborted once every item's entry has been abandoned.
        const packAbort = new AbortController();
        let livePackItems = packIndexes.length;
        const leavePack = () => {
          livePackItems -= 1;
          if (livePackItems === 0) packAbort.abort();
        };
        const packWork = packLane(() =>
          runPackUpstream(packPrepared, packTexts, direction, packAbort.signal, priority),
        );
        packWork.catch(() => undefined);
        packIndexes.forEach((index, position) => {
          const prepared = packPrepared[position] as PreparedMiss;
          const source = packTexts[position] ?? "";
          // A pre-aborted start never runs its producer (no entry is made).
          if (signals?.[index]?.aborted === true) leavePack();
          track(
            index,
            inflight.start(
              prepared.inflightKey,
              async (context) => {
                context.signal.addEventListener("abort", leavePack, { once: true });
                const parsed = await packWork;
                const translated = parsed?.[position];
                if (translated instanceof Error) throw translated;
                if (translated !== undefined) return translated;
                // The model dropped the item tags: this item streams alone.
                return fallbackLane(() => streamProducer(prepared, source, direction, priority)(context));
              },
              { display: true, onProgress: progressFor(index), signal: signals?.[index] },
            ),
          );
        });
      }
      for (const index of followers) {
        const prepared = misses.get(index) as PreparedMiss;
        const joined = inflight.join(prepared.inflightKey, {
          onProgress: progressFor(index),
          signal: signals?.[index],
        });
        if (joined === undefined) {
          throw new Error("Invariant: a follower's translation is not in flight");
        }
        track(index, joined.then(text => rememberJoined(prepared, texts[index] ?? "", text)));
      }

      // Every item settles before the call does: a failure must not leave
      // sibling items unreported. Canceled items are not failures.
      const outcomes = await Promise.allSettled(waits);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected" && !isTranslationCanceled(outcome.reason)) {
          throw outcome.reason;
        }
      }
      return results;
    },
    restoreOriginalFragment(translatedFragment, contextKey) {
      const key = originalFragmentKey(translatedFragment);
      if (key === null) return undefined;
      return cache.get(claudePrefix(contextKey) + key) ?? cache.get(key);
    },
  };
}

/**
 * Runs tasks one after another in submission order; a failed task does not
 * block the ones queued behind it.
 */
function createSequentialLane(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

export type TranslateHandlerInput = RpcInput<typeof translateTextRpc>;

/**
 * Unary invoke deadline. The host times every plugin RPC out at 30s with one
 * generic message ("Plugin RPC timed out: translate.invoke") whatever the
 * method, and gives custom handlers no AbortSignal. The handler therefore
 * stops waiting first, with an error the client can classify and retry; the
 * waiter is cancellable, so the endpoint request is aborted once no other
 * caller still needs it (see translation-inflight.ts).
 */
export const TRANSLATE_INVOKE_DEADLINE_MS = 25_000;

export interface TranslateHandlerOptions {
  /** Wall-clock bound for one unary invoke; defaults to TRANSLATE_INVOKE_DEADLINE_MS. */
  deadlineMs?: number;
}

/** Plugin RPC handler: used by the client renderer for display translation. */
export function createTranslateHandler(
  deps: TranslatorDeps,
  options?: TranslateHandlerOptions | number,
) {
  const translator = createTranslator(deps);
  const deadlineMs = typeof options === "number"
    ? options
    : options?.deadlineMs ?? TRANSLATE_INVOKE_DEADLINE_MS;
  return async function handleTranslate(input: TranslateHandlerInput) {
    const controller = new AbortController();
    let routed = false;
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Reject before aborting: the abort synchronously rejects the shared
        // wait with the canceled error, and this race must surface the
        // deadline message instead of that generic cancellation.
        reject(new Error(
          (routed ? TRANSLATION_ROUTE_FAILED + ": " : "")
          + `Translation did not finish within ${deadlineMs}ms; this request stopped waiting`
          + " (the translation keeps running only while another caller shares it)",
        ));
        controller.abort();
      }, deadlineMs);
    });
    // A signal makes this waiter cancellable instead of pinned: on timeout it
    // leaves the shared translation, and the registry aborts the endpoint only
    // when nobody else waits for the same text.
    const callOptions = { contextKey: input.sessionKey, scopeGeneration: deps.scopeGeneration?.(input.sessionKey), signal: controller.signal };
    const work = (async () => {
      const values = await deps.loadConfig();
      routed = visibleEndpoints(values, deps.providerFor?.(input.sessionKey)).length > 1;
      if (sameLanguage(values.userLanguage, values.agentLanguage) || !displayTranslationDirectionEnabled(values, input.direction)) {
        // Matching display switch off: the renderer keeps the original text.
        return { text: input.text };
      }
      if (input.direction === "user-to-agent") {
        const restored = await translator.restorePromptDisplay(input.text, callOptions);
        return {
          text: restored ?? await translatePromptDisplay(
            input.text,
            (fragment) => translator.translate(fragment, input.direction, callOptions),
          ),
        };
      }
      return { text: await translator.translate(input.text, input.direction, callOptions) };
    })();
    // Race rather than relying on every await to honor the signal: settings
    // and cache reads do not take one, and none of them may outlive the host.
    try {
      return await Promise.race([work, expired]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

export type TranslateStreamStartInput = RpcInput<typeof translateStreamStartRpc>;
export type TranslateStreamPollInput = RpcInput<typeof translateStreamPollRpc>;
export type TranslateStreamCancelInput = RpcInput<typeof translateStreamCancelRpc>;

/** Jobs idle longer than this are reaped on the next start. */
const STREAM_JOB_TTL_MS = 5 * 60 * 1000;
/**
 * Pending + in-flight stream jobs (coalesced or running). A session open
 * parks many jobs behind one endpoint call, so this is a client-DoS bound
 * rather than an in-flight LLM cap.
 */
const MAX_PENDING_STREAM_JOBS = 200;

interface StreamJob {
  text: string;
  done: boolean;
  error?: string;
  updatedAt: number;
  /** Aborted by `cancel`: the job leaves its (possibly shared) translation. */
  abort: AbortController;
}

interface CoalesceItem {
  jobId: string;
  job: StreamJob;
  text: string;
}

interface CoalesceGroup {
  scopeGeneration?: number;
  direction: TranslateDirection;
  contextKey?: string;
  items: CoalesceItem[];
  timer?: NodeJS.Timeout;
}

function describeJobError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Streaming translation jobs for the display path. One manager per plugin
 * process, shared by the stream RPC handlers registered in the entry.
 * Starts for the same session+direction that land inside `coalesceDelayMs`
 * share one tagged endpoint call; a lone job still streams. Jobs for a text
 * already being translated anywhere in the process join that translation
 * (see translation-inflight.ts) instead of starting another one.
 */
export function createTranslateStreamManager(
  deps: TranslatorDeps,
  options?: { coalesceDelayMs?: number },
) {
  const translator = createTranslator(deps);
  const jobs = new Map<string, StreamJob>();
  const groups = new Map<string, CoalesceGroup>();
  const coalesceDelayMs = options?.coalesceDelayMs ?? STREAM_COALESCE_DELAY_MS;

  function sweep(now: number): void {
    for (const [jobId, job] of jobs) {
      if (now - job.updatedAt > STREAM_JOB_TTL_MS) jobs.delete(jobId);
    }
  }

  function fail(item: CoalesceItem, error: unknown): void {
    if (item.job.done || item.job.error !== undefined || item.job.abort.signal.aborted) return;
    item.job.error = describeJobError(error);
    item.job.updatedAt = Date.now();
  }

  async function flush(
    queued: readonly CoalesceItem[],
    direction: TranslateDirection,
    contextKey?: string,
    scopeGeneration?: number,
  ): Promise<void> {
    // Jobs canceled while they waited in the coalesce window never reach
    // the endpoint.
    const items = queued.filter((item) => !item.job.abort.signal.aborted);
    if (items.length === 0) return;
    if (direction === "user-to-agent") {
      // Prompt display translates fragment by fragment; one failed or
      // canceled prompt must not fail the others in the window.
      for (const item of items) {
        if (item.job.abort.signal.aborted) continue;
        try {
          const translated = await translatePromptDisplay(
            item.text,
            (fragment, onDelta) =>
              translator.translateStream(fragment, direction, onDelta, {
                contextKey, scopeGeneration,
                signal: item.job.abort.signal,
              }),
            (text) => {
              if (item.job.abort.signal.aborted) return;
              item.job.text = text;
              item.job.updatedAt = Date.now();
            },
          );
          if (item.job.abort.signal.aborted) continue;
          item.job.text = translated;
          item.job.done = true;
          item.job.updatedAt = Date.now();
        } catch (error) {
          // Shared work can be canceled while this display job is still live.
          fail(item, error);
        }
      }
      return;
    }
    try {
      await translator.translateMany(
        items.map((item) => item.text),
        direction,
        {
          contextKey, scopeGeneration,
          signals: items.map((item) => item.job.abort.signal),
          onItemError: (index, error) => {
            const item = items[index];
            if (item) fail(item, error);
          },
          onItem: (index, update) => {
            const item = items[index];
            if (item === undefined || item.job.abort.signal.aborted) return;
            const done = step.start("stream.job.update", `chars=${update.text.length} complete=${update.done}`);
            item.job.text = update.text;
            item.job.done = update.done;
            item.job.updatedAt = Date.now();
            done();
          },
        },
      );
      // translateMany skips canceled entries. A live job must still terminate
      // if the shared producer, rather than the polling client, was canceled.
      for (const item of items) {
        if (!item.job.done) fail(item, new Error("Translation request canceled"));
      }
    } catch (error) {
      for (const item of items) fail(item, error);
    }
  }

  function enqueue(
    item: CoalesceItem,
    direction: TranslateDirection,
    contextKey?: string,
    scopeGeneration?: number,
  ): void {
    const key = `${scopeGeneration}\0${direction}\0${contextKey ?? ""}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = { direction, contextKey, scopeGeneration, items: [] };
      groups.set(key, group);
    }
    group.items.push(item);
    if (group.timer !== undefined) return;
    group.timer = setTimeout(() => {
      const current = groups.get(key);
      if (current === undefined) return;
      groups.delete(key);
      current.timer = undefined;
      const batch = current.items;
      void flush(batch, current.direction, current.contextKey, current.scopeGeneration).catch((error: unknown) => {
        for (const queued of batch) fail(queued, error);
      });
    }, coalesceDelayMs);
  }

  function newJob(text: string, done: boolean): StreamJob {
    return { text, done, updatedAt: Date.now(), abort: new AbortController() };
  }

  return {
    async start(input: TranslateStreamStartInput): Promise<{ jobId: string }> {
      const scopeGeneration = deps.scopeGeneration?.(input.sessionKey);
      const values = await deps.loadConfig();
      const jobId = randomUUID();
      if (sameLanguage(values.userLanguage, values.agentLanguage) || !displayTranslationDirectionEnabled(values, input.direction)) {
        // Parity with the unary handler: the renderer keeps the original.
        jobs.set(jobId, newJob(input.text, true));
        return { jobId };
      }
      checkTranslationLength(input.text.length);
      sweep(Date.now());
      if (input.direction === "user-to-agent") {
        const cached = await translator.restorePromptDisplay(input.text, { contextKey: input.sessionKey });
        if (cached !== undefined) {
          jobs.set(jobId, newJob(cached, true));
          return { jobId };
        }
      }
      let open = 0;
      for (const existing of jobs.values()) {
        if (!existing.done && existing.error === undefined) open += 1;
      }
      if (open >= MAX_PENDING_STREAM_JOBS) {
        throw new Error(TRANSLATION_BUSY_MESSAGE);
      }
      const job = newJob("", false);
      jobs.set(jobId, job);
      enqueue({ jobId, job, text: input.text }, input.direction, input.sessionKey, scopeGeneration);
      return { jobId };
    },

    async poll(input: TranslateStreamPollInput): Promise<{ text: string; done: boolean }> {
      const job = jobs.get(input.jobId);
      // Unknown covers evicted jobs and daemon restarts: the client falls
      // back to the unary call, which re-translates (cache-hot) instead.
      if (job === undefined) throw new Error("Unknown translation job");
      if (job.error !== undefined) {
        jobs.delete(input.jobId);
        throw new Error(job.error);
      }
      if (job.done) jobs.delete(input.jobId);
      return { text: job.text, done: job.done };
    },

    /**
     * Abandons a job whose text was superseded. The job leaves its shared
     * translation; the endpoint request stops only once nobody else waits
     * for it. Finished, failed and unknown jobs report `canceled: false`.
     */
    cancel(input: TranslateStreamCancelInput): { canceled: boolean } {
      const job = jobs.get(input.jobId);
      if (job === undefined) return { canceled: false };
      jobs.delete(input.jobId);
      if (job.done || job.error !== undefined) return { canceled: false };
      job.abort.abort();
      return { canceled: true };
    },

    dispose(): void {
      for (const group of groups.values()) {
        clearTimeout(group.timer);
      }
      groups.clear();
    },
  };
}

export type TranslateStreamManager = ReturnType<typeof createTranslateStreamManager>;

/** Plugin RPC handlers for streaming display translation (see shared). */
export function createTranslateStreamStartHandler(manager: TranslateStreamManager) {
  return async function handleStreamStart(input: TranslateStreamStartInput) {
    translateStreamStartRpc.input.parse(input);
    return manager.start(input);
  };
}

export function createTranslateStreamPollHandler(manager: TranslateStreamManager) {
  return async function handleStreamPoll(input: TranslateStreamPollInput) {
    translateStreamPollRpc.input.parse(input);
    return manager.poll(input);
  };
}

export function createTranslateStreamCancelHandler(manager: TranslateStreamManager) {
  return async function handleStreamCancel(input: TranslateStreamCancelInput) {
    translateStreamCancelRpc.input.parse(input);
    return manager.cancel(input);
  };
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

// The language, instructions and scope are shared by all attempts. Keep text,
// keys and the evolving transcript out of the persistent cache identity.
function cacheKey(input: {
  text: string; direction: TranslateDirection; pair: LanguagePair; systemPrompt: string; scopeKey?: string;
}) {
  return {
    direction: input.direction, source: input.pair.source, target: input.pair.target,
    prompt: digest(input.systemPrompt), scope: input.scopeKey, text: digest(input.text),
  };
}
type TranslationKey = ReturnType<typeof cacheKey>;

function serviceFields(endpoint: TranslationEndpoint, raw = false) {
  return {
    baseUrl: digest(raw ? endpoint.baseUrl : requestBaseUrl(endpoint.baseUrl)),
    model: digest(endpoint.model), protocol: endpoint.protocol, effort: endpoint.reasoningEffort ?? "default",
  };
}
function serviceId(endpoint: TranslationEndpoint) {
  return digest(JSON.stringify(serviceFields(endpoint)));
}

// Retain the original wire field order so existing single-service hits survive.
function serviceKey(key: TranslationKey, endpoint: TranslationEndpoint, raw = false) {
  const { direction, source, target, prompt, scope, text } = key;
  return JSON.stringify({ direction, source, target, ...serviceFields(endpoint, raw), prompt, scope, text });
}

const hiddenKey = (key: TranslationKey) => "hidden:" + JSON.stringify(key);
const displayKey = (key: TranslationKey) => "prompt-display:v2:" + JSON.stringify(key);

function promptKey(values: TranslateSettingsValues, text: string, scopeKey?: string, direction: TranslateDirection = "user-to-agent") {
  const pair = resolveLanguagePair(values, direction);
  return cacheKey({ text, direction, pair, systemPrompt: resolveTranslationSystemPrompt(values, pair), scopeKey });
}

// V1 hashed the saved URL verbatim, including trailing slashes.
function legacyServiceKeys(key: TranslationKey, endpoint: TranslationEndpoint) {
  const normalized = serviceKey(key, endpoint);
  return endpoint.baseUrl.endsWith("/") ? [serviceKey(key, endpoint, true), normalized] : [normalized];
}

function oldBackupPrefixes(e: TranslationEndpoint) {
  const urls = new Set([requestBaseUrl(e.baseUrl), e.baseUrl]);
  return Array.from(urls, url => "claude:backup:" + digest(JSON.stringify([url, e.model, e.protocol])) + ":");
}

function restoreV1Display(cache: TranslationCacheStore, endpoints: TranslationEndpoint[], key: TranslationKey,
  namespace: string, stored: string): string | null | undefined {
  for (const endpoint of endpoints) {
    const keys = legacyServiceKeys(key, endpoint).map(k => PROMPT_DISPLAY_KEY_PREFIX + k);
    // Prefer routed provenance to a stale plain mirror under either spelling.
    const routed = keys.map(k => cache.get("routed:" + k)).find(value => value !== undefined);
    let display: string | undefined;
    let providers = [serviceId(endpoint)];
    if (routed !== undefined) {
      try {
        const data = JSON.parse(routed);
        if (typeof data.display !== "string" || !Array.isArray(data.providers)) continue;
        const enabled = new Map<string, string>();
        for (const e of endpoints) {
          if ((e.reasoningEffort ?? "default") !== "default") continue;
          for (const prefix of oldBackupPrefixes(e)) enabled.set(prefix, serviceId(e));
        }
        if (!data.providers.length || !data.providers.every((p: string) => enabled.has(p))) return null;
        providers = data.providers.map((p: string) => enabled.get(p));
        display = data.display;
      } catch { continue; }
    } else {
      display = keys.map(k => cache.get(namespace + k) ?? cache.get(k)).find(value => value !== undefined);
      if (display === undefined) continue;
    }
    cache.set(stored, JSON.stringify({ providers, display }));
    return display;
  }
  return undefined;
}
