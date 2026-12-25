import path from "node:path";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ZodType } from "zod";
import { createProvidersHandler } from "./server/providers";
import { createTranslateProvider } from "./server/provider";
// Pre-bundled: keeps the claude-agent-sdk (and its defensive type fallbacks)
// out of the daemon compiler's dependency walk. See server/claude-provider.dist.d.cts.
import { createTranslateClaudeProvider } from "./server/claude-provider.dist.cjs";
import { createTranslateCodexProvider } from "./server/codex-provider";
import { ClaudeForkCoordinator } from "./server/claude-fork-coordinator";
import { ClaudeCacheCompactionCoordinator } from "./server/claude-cache-compaction";
import { createClaudeCachePreferenceStore } from "./server/claude-cache-preferences";
import { CLAUDE_CACHE_OPTIONS_KEY, claudeCacheSettings, claudeCacheStatusRpc,
  claudeCacheConfigureRpc } from "./shared/claude-cache-compaction";
import { createClaudeSessionForkHandler } from "./server/claude-session-fork";
import { forkClaudeSessionRpc } from "./shared/claude-session-fork";
import { createTranslationScope } from "./server/translation-scope";
import { createTranslateHandler } from "./server/translate";
import {
  createTranslateStreamCancelHandler,
  createTranslateStreamManager,
  createTranslateStreamPollHandler,
  createTranslateStreamStartHandler,
} from "./server/translate";
import { createTranslationInflightRegistry } from "./server/translation-inflight";
import { createUpstreamGate } from "./server/translation-upstream";
import {
  createPersistentTranslationCacheStore,
  defaultTranslationCacheDirectory,
} from "./server/translation-cache-store";
import { createTranslationContextManager } from "./server/translation-context";
import { createTranslationSessionManager } from "./server/translation-session";
import { createHttpTranslationBackend } from "./server/translation-backend";
import { createPromptCacheKeyManager } from "./server/prompt-cache-key";
import { promptCacheKeySetRpc, promptCacheKeyStatusRpc } from "./shared/prompt-cache-key";
import { createCachedSettingsReader } from "./server/settings-cache";
import { createFileDiagnosticSink, createMemoryProbe, createStepTracer, diagnosticProbesEnabled,
  memoryProbeOptionsFromEnv, setDiagnosticSink, type StepTracer } from "./server/memory-probe";
import { installProcessDiagnostics } from "./server/process-diagnostics";
import { createCpuProfileRecorder } from "./server/cpu-profile";
import { createHeapProfileRecorder } from "./server/heap-profile";
import { createEndpointTests } from "./server/endpoint-test";
import { cancelTestRpc, endpointTestRpc } from "./shared/endpoint-test";
import { withNotificationTranslation } from "./server/notification-provider";
import {
  assertConfigured,
  TRANSLATE_AGENT_ID_ENV,
  TRANSLATE_PROVIDER_ID, TRANSLATE_CLAUDE_PROVIDER_ID, TRANSLATE_CODEX_PROVIDER_ID,
  isTranslateProvider,
  translateProvidersRpc,
  translateSettings,
  translateStreamCancelRpc,
  translateStreamPollRpc,
  translateStreamStartRpc,
  translateTextRpc,
} from "./shared/translate";

/** Persisted terminology memories share the cache directory, in their own file. */
const CONTEXT_MEMORY_CAPACITY = 500;

/**
 * Registers one RPC handler behind a step marker named after its contract
 * (`rpc.` + the contract's method name), so a handler that stalls leaves the
 * offending method as the last `step enter` line. The host reports every
 * stalled RPC as one generic "Plugin RPC timed out: translate.invoke" whatever
 * the method was, and this marker is what tells them apart. The tracer no-ops
 * unless diagnostic probes are enabled.
 */
function handleTraced<InputSchema extends ZodType, OutputSchema extends ZodType>(
  server: PluginServerContext,
  step: StepTracer,
  contract: PluginRpcContract<InputSchema, OutputSchema>,
  handler: Parameters<typeof server.handle<InputSchema, OutputSchema>>[1],
): void {
  server.handle(contract, async (input, context) => {
    const done = step.start(`rpc.${contract.name}`);
    try {
      return await handler(input, context);
    } finally {
      done();
    }
  });
}

export default function contribute(server: PluginServerContext) {
  const step = createStepTracer();
  const settings = server.registerSettings(translateSettings);
  // Keep one in-memory snapshot per settings definition: the host re-reads the
  // settings JSON from disk on every read(), and those reads queue behind
  // libuv's small thread pool, so a translation can wait on unrelated fs work.
  const settingsReader = createCachedSettingsReader(settings);
  // Fail closed at use time: incomplete settings reject here with a clear
  // error instead of letting untranslated text reach the agent. Every
  // translation path starts here, so it also waits for the persistent stores'
  // disk images: they load in the background, and a lookup made before that
  // would miss, re-bill a cached translation, and replay agent-language prompts.
  const loadConfig = async () => {
    await storesLoaded;
    const state = await settingsReader.read();
    if (state.status !== "ready") {
      throw new Error(`Translate plugin settings are invalid: ${state.error}`);
    }
    assertConfigured(state.values);
    return state.values;
  };
  // One disk-backed cache shared by every translator in this process
  // (ACP provider, Claude provider, Codex provider, timeline renderer RPC): translations
  // survive daemon restarts and plugin updates, so reopening a session is
  // served from disk instead of re-billing the endpoint.
  const cacheStore = createPersistentTranslationCacheStore({
    directory: defaultTranslationCacheDirectory(),
  });
  // Manual `prompt_cache_key` control per transcript gets its own small
  // persistent store. A pin is read on every request but rewritten only when
  // the user changes it, so in the translation LRU it sank to the cold end and
  // was evicted by translation traffic. The separate store keeps pins alive
  // across daemon restarts; the translation store is still passed as the
  // migration source for pins written before the split. Rotating a pin only
  // moves future requests to a new cache namespace, never invalidates
  // translations: the key is namespaced out of the translation cache-key space.
  const promptCacheKeyStore = createPersistentTranslationCacheStore({
    directory: path.join(defaultTranslationCacheDirectory(), "prompt-cache-keys"),
    maxEntries: 2000,
  });
  const promptCacheKeys = createPromptCacheKeyManager(promptCacheKeyStore, cacheStore);
  const contextMemoryStore = createPersistentTranslationCacheStore({
    directory: path.join(defaultTranslationCacheDirectory(), "context"),
    maxEntries: CONTEXT_MEMORY_CAPACITY,
  });
  const storesLoaded = Promise.all([
    cacheStore.loaded(),
    promptCacheKeyStore.loaded(),
    contextMemoryStore.loaded(),
  ]);
  // One process-wide transcript manager, shared like the cache: every
  // translation for the same agent (prompt path, display path, questions)
  // feeds one transcript, so terminology stays consistent for the
  // conversation. The direct providers key it by agent id (injected into the
  // session env below); the ACP proxy keys it by the inner ACP session id,
  // which is restart-stable but separate from the display path's agent id.
  const scope = createTranslationScope();
  const context = createTranslationContextManager({
    loadConfig,
    promptCacheKeys,
    memoryStore: contextMemoryStore,
  });
  const sessionManager = createTranslationSessionManager({
    promptCacheKey: (sessionKey, cacheEpoch) => {
      const base = promptCacheKeys.resolve(sessionKey).key;
      // Keep rotated keys inside the shared RPC/provider limit even when a
      // user pinned the maximum-length key.
      return cacheEpoch === 0 ? base : `${base.slice(0, 112)}:e${cacheEpoch}`;
    },
  });
  // One single-flight registry, shared like the cache: the prompt path, the
  // display jobs of every client and the notification previews join one
  // running request per text instead of each billing their own.
  const inflight = createTranslationInflightRegistry();
  // One upstream gate for the whole process: a reopened long session's display
  // jobs would otherwise fire one endpoint request per visible row and bury
  // the agent-bound prompt translation behind them.
  const upstream = createUpstreamGate();
  // Diagnostics for the one failure this host cannot report itself: when the
  // plugin process dies of V8 heap exhaustion the daemon records only "Plugin
  // process exited", so the growth has to be visible before the fatal GC. The
  // gauges are the stores every provider writes through — cache, in-flight
  // registry, context scopes — so a climbing heap either shows up in one of
  // them or is held inside a provider's own per-session state.
  // Diagnostics go to a file this plugin owns, not only to the host's log:
  // a rotated daemon log has already swallowed a full crash trace once.
  setDiagnosticSink(createFileDiagnosticSink({
    file: path.join(defaultTranslationCacheDirectory(), "trace.log"),
  }));
  installProcessDiagnostics();
  const probesEnabled = diagnosticProbesEnabled();
  const cpuProfile = probesEnabled ? createCpuProfileRecorder({
    file: path.join(defaultTranslationCacheDirectory(), "current.cpuprofile"),
  }) : undefined;
  cpuProfile?.start();
  const heapProfile = probesEnabled ? createHeapProfileRecorder({
    file: path.join(defaultTranslationCacheDirectory(), "current.heapprofile"),
  }) : undefined;
  heapProfile?.start();
  const memoryProbe = probesEnabled ? createMemoryProbe(memoryProbeOptionsFromEnv()) : undefined;
  memoryProbe?.track({ name: "cache", read: () => cacheStore.stats() });
  memoryProbe?.track({ name: "inflight", read: () => inflight.stats() });
  memoryProbe?.track({ name: "upstream", read: () => upstream.stats() });
  memoryProbe?.track({ name: "context", read: () => context.stats() });
  memoryProbe?.track({ name: "translation-sessions", read: () => sessionManager.stats() });
  memoryProbe?.start();
  const deps = {
    scopeGeneration: scope.scopeGeneration,
    loadConfig,
    cacheStore,
    context,
    inflight,
    upstream,
    promptCacheKeys,
    sessionManager,
    backendFactory: { create: () => createHttpTranslationBackend() },
  };
  const forkCoordinator = new ClaudeForkCoordinator();
  const cacheDefaults = server.registerSettings(claudeCacheSettings);
  const cacheDefaultsReader = createCachedSettingsReader(cacheDefaults);
  const cacheCoordinator = new ClaudeCacheCompactionCoordinator(createClaudeCachePreferenceStore(
    path.join(defaultTranslationCacheDirectory(), "claude-cache-preferences")));
  // Snapshot only at creation. Old/resumed agents without this seed stay off.
  const offCacheCreate = server.before("agent.create", async ({ request }) => {
    if (request.config.provider !== "translate-claude" || request.config.internal) return;
    const defaults = await cacheDefaultsReader.read();
    if (defaults.status !== "ready") throw new Error("Claude cache defaults are invalid");
    const options = request.config.providerOptions ?? {};
    return { ...request, config: { ...request.config, providerOptions: { ...options,
      [CLAUDE_CACHE_OPTIONS_KEY]: options[CLAUDE_CACHE_OPTIONS_KEY] ?? defaults.values } } };
  });
  function suspend(id: string) {
    scope.close(id);
    cacheCoordinator.suspend(id);
  }
  const offCacheArchive = server.on("agent.archived", ({ agent }) => suspend(agent.id));
  const offCacheClose = server.on("agent.closed", ({ agent }) => suspend(agent.id));
  handleTraced(server, step, claudeCacheStatusRpc, ({ agentId }) => cacheCoordinator.status(agentId));
  handleTraced(server, step, claudeCacheConfigureRpc, ({ agentId, preferences }) =>
    cacheCoordinator.configure(agentId, preferences));
  // Bridge the agent id into our providers' session env: the daemon assigns
  // providers a fresh random session id per open, so without this the prompt
  // path could not share a transcript with the client display path (which
  // scopes by agent id) and memories would orphan on every restart.
  const offSessionOpen = server.before("agent.session_open", ({ request }) => {
    scope.record(request.agentId, request.provider);
    if (!isTranslateProvider(request.provider)) return;
    return { ...request, env: { ...request.env, [TRANSLATE_AGENT_ID_ENV]: request.agentId } };
  });
  // The registration identifies direct calls even for titles and ACP's inner
  // session IDs. Display RPCs instead resolve the host agent below.
  const acp = { ...deps, providerFor: () => TRANSLATE_PROVIDER_ID };
  const claude = { ...deps, providerFor: () => TRANSLATE_CLAUDE_PROVIDER_ID };
  const codex = { ...deps, providerFor: () => TRANSLATE_CODEX_PROVIDER_ID };
  server.registerProvider(withNotificationTranslation(createTranslateProvider(acp), acp));
  server.registerProvider(withNotificationTranslation(
    createTranslateClaudeProvider({ ...claude, forkCoordinator, cacheCoordinator }), claude));
  handleTraced(server, step, forkClaudeSessionRpc, createClaudeSessionForkHandler({ coordinator: forkCoordinator }));
  server.registerProvider(withNotificationTranslation(createTranslateCodexProvider(codex), codex));
  const displayDeps = { ...deps, providerFor: scope.providerFor };
  const translate = createTranslateHandler(displayDeps);
  handleTraced(server, step, translateTextRpc, async (input, context) => {
    await scope.resolve(input.sessionKey, context);
    return translate(input);
  });
  const streamManager = createTranslateStreamManager(displayDeps);
  const start = createTranslateStreamStartHandler(streamManager);
  handleTraced(server, step, translateStreamStartRpc, async (input, context) => {
    await scope.resolve(input.sessionKey, context);
    return start(input);
  });
  handleTraced(server, step, translateStreamPollRpc, createTranslateStreamPollHandler(streamManager));
  handleTraced(server, step, translateStreamCancelRpc, createTranslateStreamCancelHandler(streamManager));
  const tests = createEndpointTests(async () => {
    const saved = await settingsReader.read();
    return saved.status === "ready" ? saved.values.endpoints.map(e => e.baseUrl) : [];
  }, fetch, upstream);
  handleTraced(server, step, endpointTestRpc, tests.start);
  handleTraced(server, step, cancelTestRpc, ({ id }) => tests.stop(id));
  handleTraced(server, step, translateProvidersRpc, createProvidersHandler());
  handleTraced(server, step, promptCacheKeyStatusRpc, ({ sessionKey }) => promptCacheKeys.resolve(sessionKey));
  handleTraced(server, step, promptCacheKeySetRpc, ({ sessionKey, action }) =>
    promptCacheKeys.configure(sessionKey, action));
  return () => {
    tests.dispose();
    settingsReader.dispose();
    cacheDefaultsReader.dispose();
    void cpuProfile?.dispose();
    void heapProfile?.dispose();
    memoryProbe?.dispose();
    offSessionOpen();
    offCacheCreate();
    offCacheArchive();
    offCacheClose();
    cacheCoordinator.dispose();
    streamManager.dispose();
    sessionManager.close();
    context.dispose();
  };
}
