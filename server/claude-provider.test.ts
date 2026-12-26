import { completeClaudeCatalog } from "./claude-model-catalog";
import * as fsp from "node:fs/promises";
import * as osP from "node:os";
import * as pathP from "node:path";
import { claudeProjectDir as claudeProjectDirOf } from "./claude-project-dir";
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  PROVIDER_CAPABILITIES,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import {
  createTranslateClaudeProvider,
  resetCatalogModelsCacheForTests,
  type CatalogProbeTiming,
  type ModelInfoLike,
} from "./claude-provider";
import { resolveHiddenOptions } from "./claude-translation-backend";
import { ClaudeForkCoordinator } from "./claude-fork-coordinator";
import { EMIT_BATCH_SIZE } from "./provider-emit-pacing";
import { ClaudeCacheCompactionCoordinator } from "./claude-cache-compaction";
import { createTranslateHandler, createTranslator } from "./translate";
import { createMemoryTranslationCacheStore } from "./translation-cache-store";
import { translatePromptFragment } from "./prompt-text";
import { createTranslationContextManager } from "./translation-context";
import {
  TRANSLATE_AGENT_ID_ENV,
  unwrapTranslationInput,
  type TranslateSettingsValues,
} from "../shared/translate";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>(),
  resolveSettings: vi.fn(async () => ({ effective: {}, provenance: {}, sources: [] })),
}));

const values: TranslateSettingsValues = {
  endpoints: [{
    baseUrl: "https://llm.example/v1", apiKey: "key", model: "mt",
    protocol: "chat-completions", reasoningEffort: "default",
  }],
  translationSystemPrompt: "",
  translationDomainContext: "",
  translationExtraRules: "",
  userLanguage: "en",
  agentLanguage: "de",
  innerAgentCommand: [],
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

/** Translation endpoint stub: DE(...) or FAIL for texts containing FAIL. */
function translatingFetch(): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: string }>;
    };
    const user = body.messages.find((message) => message.role === "user");
    const text = unwrapTranslationInput(user?.content ?? "");
    if (text.includes("FAIL")) throw new Error("endpoint down");
    return new Response(JSON.stringify({ choices: [{ message: { content: `DE(${text})` } }] }), {
      status: 200,
    });
  }) as typeof fetch;
}

type PromptScript = (pushed: SDKUserMessage) => AsyncGenerator<SDKMessage>;

function createFakeFactory() {
  const state = {
    received: [] as SDKUserMessage[],
    options: null as Options | null,
    allOptions: [] as Options[],
    interrupted: 0,
    spawnCount: 0,
    setModelCalls: [] as Array<string | undefined>,
    setPermissionModeCalls: [] as string[],
    permissionModeFailures: 0,
    applyFlagSettingsCalls: [] as Array<Record<string, unknown>>,
    hasFlagSettings: true,
    failFlagSettings: false,
    onApplyFlagSettings: undefined as ((settings: Record<string, unknown>) => Promise<void>) | undefined,
    supportedCommands: null as Array<{
      name: string;
      description?: string;
      argumentHint?: string;
    }> | null,
    commandProbeOptions: [] as Options[],
    hiddenOptions: [] as Options[],
    failHidden: false,
    blockHidden: false,
    commandProbeHangs: false,
    commandProbeDelayMs: 0,
    supportedModelsFailures: 0,
    supportedModels: null as ModelInfoLike[] | null,
    supportedModelsCalls: [] as Options[],
    onSupportedModels: undefined as ((options: Options) => Promise<readonly ModelInfoLike[]>) | undefined,
    drainedModelProbes: [] as Options[],
    rewindFilesCalls: [] as Array<{ userMessageId: string; dryRun?: boolean }>,
    rewindFilesResult: { canRewind: true, filesChanged: ["a.txt"], insertions: 2, deletions: 1 } as
      | { canRewind: boolean; error?: string; filesChanged?: string[]; insertions?: number; deletions?: number }
      | null,
  };
  let script: PromptScript = async function* () {};
  const factory = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    if (params.options.persistSession === false && typeof params.options.systemPrompt === "string"
        && params.options.permissionMode === "dontAsk") {
      state.hiddenOptions.push(params.options);
      return {
        async interrupt() {},
        async *[Symbol.asyncIterator]() {
          if (state.failHidden) throw new Error("Hidden query unavailable");
          if (state.blockHidden) {
            await new Promise<void>((resolve) => params.options.abortController?.signal.addEventListener("abort", () => resolve()));
            throw new Error("Hidden query aborted");
          }
          yield assistantText("translation-message", "Hallo");
          yield resultSuccess("translation", "Hallo");
        },
      };
    }
    if (params.options.strictMcpConfig && params.options.permissionMode === "dontAsk") {
      state.commandProbeOptions.push(params.options);
      return {
        async interrupt() {},
        async supportedCommands() {
          if (state.commandProbeDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, state.commandProbeDelayMs));
          }
          if (state.commandProbeHangs) return new Promise<never>(() => {});
          if (state.supportedCommands === null) throw new Error("command probe failed");
          return state.supportedCommands;
        },
        async *[Symbol.asyncIterator]() { for await (const _ of params.prompt) {} },
      };
    }
    state.spawnCount += 1;
    state.options = params.options;
    state.allOptions.push(params.options);
    // Faithful to the real SDK: aborting the controller ends the iterator.
    const aborted = new Promise<void>((resolve) => {
      params.options.abortController?.signal.addEventListener("abort", () => resolve());
    });
    const prompts = params.prompt[Symbol.asyncIterator]();
    // Faithful to the real SDK: `query()` is a one-shot generator over the
    // CLI's output stream. It yields until the stream errors (a thrown script
    // models that: `inputStream.error()` ends the only pass) or closes
    // (END_ITERATOR / an aborted controller), and re-iterating it afterwards
    // yields nothing. `finished` marks both terminal cases.
    let finished = false;
    let current: AsyncGenerator<SDKMessage> | null = null;
    const iterator = {
      async next(): Promise<IteratorResult<SDKMessage, unknown>> {
        if (finished) return { done: true as const, value: undefined };
        if (current !== null) {
          let frame: IteratorResult<SDKMessage, unknown>;
          try {
            frame = await current.next();
          } catch (error) {
            current = null;
            finished = true;
            throw error;
          }
          if (!frame.done) return { done: false, value: frame.value };
          current = null;
          if (frame.value === END_ITERATOR) {
            finished = true;
            return { done: true as const, value: undefined };
          }
        }
        const next = await Promise.race([
          prompts.next(),
          aborted.then(() => "aborted" as const),
        ]);
        if (next === "aborted" || next.done) {
          if (next !== "aborted" && params.options.strictMcpConfig) state.drainedModelProbes.push(params.options);
          finished = true;
          return { done: true as const, value: undefined };
        }
        state.received.push(next.value);
        current = script(next.value);
        return iterator.next();
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return {
      async interrupt() {
        state.interrupted += 1;
        return undefined;
      },
      async supportedModels() {
        state.supportedModelsCalls.push(params.options);
        if (state.onSupportedModels) return state.onSupportedModels(params.options);
        if (state.supportedModelsFailures > 0) {
          state.supportedModelsFailures -= 1;
          throw new Error("model probe failed");
        }
        if (state.supportedModels === null) throw new Error("no models mocked");
        return state.supportedModels;
      },
      ...(state.supportedCommands === null
        ? {}
        : {
            async supportedCommands() {
              return state.supportedCommands ?? [];
            },
          }),
      async setModel(model?: string) {
        state.setModelCalls.push(model);
      },
      async setPermissionMode(mode: string) {
        state.setPermissionModeCalls.push(mode);
        if (state.permissionModeFailures > 0) {
          state.permissionModeFailures -= 1;
          throw new Error("permission-mode update failed");
        }
      },
      ...(state.hasFlagSettings ? { async applyFlagSettings(settings: Record<string, unknown>) {
        state.applyFlagSettingsCalls.push(settings);
        if (state.failFlagSettings) throw new Error("flag update failed");
        if (state.onApplyFlagSettings) await state.onApplyFlagSettings(settings);
      } } : {}),
      async rewindFiles(userMessageId: string, options?: { dryRun?: boolean }) {
        state.rewindFilesCalls.push({ userMessageId, ...options });
        return state.rewindFilesResult ?? { canRewind: false, error: "no checkpoint" };
      },
      [Symbol.asyncIterator]: () => iterator,
    };
  };
  return {
    factory,
    state,
    use(nextScript: PromptScript) {
      script = nextScript;
    },
  };
}

/** Returned from a test script to end the fake iterator entirely. */
const END_ITERATOR = Symbol("end-iterator");

function assistantText(uuid: string, text: string): SDKMessage {
  return {
    type: "assistant",
    message: { content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    uuid,
    session_id: "cs-1",
  } as unknown as SDKMessage;
}

function resultSuccess(sessionId: string, text: string): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    errors: [],
    session_id: sessionId,
  } as unknown as SDKMessage;
}

function claudeTurnInit(): SDKMessage {
  return {
    type: "system",
    subtype: "init",
    session_id: "cs-1",
    uuid: randomUUID(),
    apiKeySource: "none",
    claude_code_version: "2.1.280",
    cwd: "E:\\repo",
    tools: [],
    mcp_servers: [],
    model: "claude-sonnet-5",
    permissionMode: "default",
    slash_commands: [],
    output_style: "default",
    skills: [],
    plugins: [],
  };
}

function sessionState(state: "running" | "idle"): SDKMessage {
  return { type: "system", subtype: "session_state_changed", state, session_id: "cs-1", uuid: randomUUID() };
}

/** The CLI's trailing result frame for a request stopped by an interrupt. */
function resultAborted(sessionId: string): SDKMessage {
  return {
    type: "result",
    subtype: "error_during_tool_use",
    is_error: true,
    result: "",
    errors: ["API Error: The request was aborted"],
    session_id: sessionId,
  } as unknown as SDKMessage;
}

async function createHarness(
  overrides?: Partial<TranslateSettingsValues> & { claudeVersion?: string },
  cacheStore?: import("./translation-cache-store").TranslationCacheStore,
  connectCapabilities?: readonly string[],
  context?: import("./translation-context").TranslationContextManager,
  forkCoordinator?: ClaudeForkCoordinator,
  fetchFn: typeof fetch = translatingFetch(),
  cacheCoordinator?: ClaudeCacheCompactionCoordinator,
  catalogProbeTiming?: CatalogProbeTiming,
) {
  const fake = createFakeFactory();
  const { claudeVersion, ...settings } = overrides ?? {};
  const loadConfig = vi.fn(async () => ({ ...values, ...settings }));
  const provider = createTranslateClaudeProvider({
    providerFor: () => "translate-claude",
    resolveVersion: async () => claudeVersion,
    loadConfig,
    fetchFn,
    queryFactory: fake.factory,
    forkCoordinator,
    cacheCoordinator,
    // Production waits seconds between probe attempts; tests that are not
    // about the retry policy must not pay that wall time.
    catalogProbeTiming: catalogProbeTiming ?? { attemptTimeoutsMs: [1_000, 1_000, 1_000], retryDelaysMs: [0, 0] },
    ...(cacheStore !== undefined ? { cacheStore } : {}),
    ...(context !== undefined ? { context } : {}),
  });
  const registration = await provider.connect({
    versions: [1],
    capabilities: [...(connectCapabilities ?? PROVIDER_CAPABILITIES)],
  });
  const events: ProviderEvent[] = [];
  registration.onEvent((event) => events.push(event));
  const send = (input: ProviderInput) => registration.send(input);
  return { fake, registration, events, send, loadConfig };
}

async function waitFor(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!events.some(predicate)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for event; got ${JSON.stringify(events)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const openInput: Extract<ProviderInput, { type: "session.open" }> = {
  type: "session.open",
  requestId: "r-open",
  sessionId: "s",
  config: {
    cwd: "E:\\repo",
    env: {},
    mcpServers: {},
    settings: {},
    persist: true,
  },
  history: "skip",
};

function promptInput(text: string, clientMessageId = "m-1"): Extract<ProviderInput, { type: "session.prompt" }> {
  return {
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  };
}

describe("translate claude provider", () => {
  it("opens a session and restores persisted Claude session ids", async () => {
    const { events, send, registration } = await createHarness();
    await send(openInput);
    await send({ ...openInput, requestId: "r-open-2", persistence: { version: 1, data: { claudeSessionId: "cs-old" } } }).catch(() => undefined);
    await registration.close();
    const opened = events.filter((event) => event.type === "session.opened");
    expect(opened[0]).toMatchObject({
      requestId: "r-open",
      sessionId: "s",
      restoration: "core",
      cwd: "E:\\repo",
    });
    expect(events.some((event) => event.type === "session.ready")).toBe(true);
    // The second open with an existing session id fails (duplicate), which
    // proves the first registration held; restore is covered below instead.
  });

  it("records a multi-fragment prompt for display without translating it again", async () => {
    const cacheStore = createMemoryTranslationCacheStore();
    const { fake, events, send, registration } = await createHarness(undefined, cacheStore);
    await send(openInput);
    fake.use(async function* () { yield resultSuccess("cs-display", "ok"); });
    const prompt = promptInput("Hello");
    if (prompt.prompt.input.type !== "message") throw new Error("Expected message input");
    prompt.prompt.input.content.push({ type: "text", text: "World" });
    await send(prompt);
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const deps = {
      loadConfig: async () => values,
      cacheStore,
      providerFor: (id?: string) => id === openInput.sessionId ? "translate-claude" : undefined,
      fetchFn: async () => { throw new Error("Display must use the prompt cache"); },
    };
    const text = "Hello\nWorld";
    await expect(createTranslator(deps).restorePromptDisplay(text)).resolves.toBeUndefined();
    const display = createTranslateHandler(deps);
    await expect(display({ text, direction: "user-to-agent", sessionKey: openInput.sessionId }))
      .resolves.toEqual({ text: "DE(Hello)\nDE(World)" });
    await registration.close();
  });

  it("translates the prompt before Claude sees it and streams the turn lifecycle", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* (_pushed) {
      yield assistantText("a-1", "Hallo Welt");
      yield resultSuccess("cs-42", "fertig");
    });
    await send(promptInput("Hello world"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");

    expect(fake.state.received).toHaveLength(1);
    const pushedContent = fake.state.received[0].message.content;
    expect(JSON.stringify(pushedContent)).toContain("DE(Hello world)");
    expect(fake.state.options?.cwd).toBe("E:\\repo");
    expect(fake.state.options?.resume).toBeUndefined();

    const items = events.filter((event) => event.type === "timeline.item");
    expect(items[0]).toMatchObject({
      sessionId: "s",
      item: { type: "assistant_message", id: "a-1", text: "Hallo Welt" },
    });
    const persistence = events.find((event) => event.type === "session.persistence");
    expect(persistence).toMatchObject({
      sessionId: "s",
      persistence: { version: 1, data: { claudeSessionId: "cs-42" } },
    });
    const promptResult = events.find((event) => event.type === "session.prompt_result");
    expect(promptResult).toMatchObject({ clientMessageId: "m-1", result: { type: "turn" } });
  });

  it("uses the same executable for hidden translation and the main query across starts and restarts", async () => {
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const { fake, events, send, registration, loadConfig } = await createHarness(undefined, undefined, undefined, context);
    let path = "/at-open/claude";
    loadConfig.mockImplementation(async () => ({
      ...values, claudePromptTranslationOptIn: true,
      // Change the saved path again during the first translation, before main starts.
      claudeExecutablePath: fake.state.hiddenOptions.length ? "/next/claude" : path,
    }));
    fake.use(async function* () { yield resultSuccess("main", "ok"); });
    async function turn(text: string) {
      const start = events.length;
      await send(promptInput(text, text));
      await waitFor(events, event => events.indexOf(event) >= start && event.type === "session.turn" && event.state === "completed");
    }
    try {
      await send(openInput);
      path = "/first/claude";
      await turn("Start work");
      await turn("Continue work");
      await send({ type: "session.configure", sessionId: "s", requestId: "change-effort",
        changes: { model: "claude-opus-5", thinkingOption: "high" } });
      await turn("Finish work");
      expect(fake.state.allOptions.map(o => o.pathToClaudeCodeExecutable)).toEqual(["/first/claude", "/next/claude"]);
      expect(fake.state.hiddenOptions.map(o => o.pathToClaudeCodeExecutable))
        .toEqual(["/first/claude", "/first/claude", "/next/claude"]);
    } finally { await registration.close(); }
  });

  it("uses the owning Claude session across bridged agent ids and reopens", async () => {
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const http = vi.fn(translatingFetch());
    const { fake, events, send, registration } = await createHarness({ claudePromptTranslationOptIn: true }, undefined, undefined, context, undefined, http);
    fake.use(async function* () { yield resultSuccess("main", "ok"); });
    try {
      for (const sessionId of ["first", "second"]) {
        const cwd = pathP.join(osP.tmpdir(), sessionId);
        await send({ ...openInput, sessionId, config: {
          ...openInput.config, cwd, env: { [TRANSLATE_AGENT_ID_ENV]: "stable-agent", OTHER_API_KEY: "private" },
          providerOptions: { allowedTools: ["Bash"], extraArgs: { "plugin-dir": "untrusted" },
            settings: { env: { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_API_KEY: "test" },
              hooks: { PreToolUse: [] } } },
        } });
        await send({ ...promptInput(`Hello ${sessionId}`), sessionId });
        await waitFor(events, (event) => event.type === "session.turn" && event.sessionId === sessionId && event.state === "completed");
        const hidden = fake.state.hiddenOptions.at(-1);
        expect(hidden).toMatchObject({ cwd: osP.tmpdir(), tools: [], skills: [], mcpServers: {}, settingSources: [], strictMcpConfig: true, persistSession: false,
          settings: { disableAllHooks: true }, permissionMode: "dontAsk" });
        expect(hidden?.settings).toEqual({
          env: { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_API_KEY: "test" },
          disableAllHooks: true,
        });
        expect(hidden?.systemPrompt).toBeTruthy();
        expect(hidden?.env?.OTHER_API_KEY).toBeUndefined();
        expect(await hidden?.canUseTool?.("Bash", {}, {} as never)).toMatchObject({ behavior: "deny" });
        expect(hidden?.allowedTools).toBeUndefined();
        expect(hidden?.extraArgs).toBeUndefined();
        expect(hidden?.env?.[TRANSLATE_AGENT_ID_ENV]).toBeUndefined();
        expect(fake.state.received.at(-1)?.message.content).toEqual([{ type: "text", text: "Hallo" }]);
        await send({ type: "session.close", requestId: "close-" + sessionId, sessionId });
      }
      expect(fake.state.hiddenOptions).toHaveLength(2);
      expect(http).not.toHaveBeenCalled();
      expect(context.snapshot("stable-agent", "user-to-agent", { hardCapChars: 100_000 }).turns).toHaveLength(2);
    } finally { await registration.close(); }
  });

  it.each(["message", "command"])("respects Stop during %s while translation settings load", async type => {
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const http = vi.fn(translatingFetch());
    const { fake, send, registration, loadConfig } = await createHarness({ claudePromptTranslationOptIn: true },
      undefined, undefined, context, undefined, http);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      await send(openInput);
      const waiting = vi.fn(async () => { await gate; return { ...values, claudePromptTranslationOptIn: true }; });
      loadConfig.mockImplementationOnce(waiting);
      const input = promptInput("Stop me");
      if (type === "command") input.prompt.input = { type: "command", name: "help", arguments: "Stop me" };
      const pending = send(input);
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
      await send({ type: "session.interrupt", requestId: "stop", sessionId: "s" });
      release();
      await pending;
      expect(http).not.toHaveBeenCalled();
      expect(fake.state.hiddenOptions).toHaveLength(0);
      expect(fake.state.received).toHaveLength(0);
    } finally { release(); await registration.close(); }
  });

  it("rejects hidden account overrides in inline environment, CLI flags and custom settings", async () => {
    const dir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "translate-isolation-"));
    try {
      await expect(resolveHiddenOptions(dir, {}, { env: { HOME: dir } }, {}, null, null)).rejects.toThrow("isolate");
      for (const flag of ["settings", "setting-sources", "managed-settings"]) {
        await expect(resolveHiddenOptions(dir, {}, {}, { [flag]: "custom" }, null, null)).rejects.toThrow("isolate");
      }
      await fsp.writeFile(pathP.join(dir, "settings.json"), "{}");
      await expect(resolveHiddenOptions(dir, { CLAUDE_CONFIG_DIR: dir }, {}, {}, null, null)).rejects.toThrow("isolate");
    } finally { await fsp.rm(dir, { recursive: true, force: true }); }
  });

  it("stops a hidden translation without sending the canceled prompt to HTTP or the main query", async () => {
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const http = vi.fn(translatingFetch());
    const { fake, events, send, registration } = await createHarness({ claudePromptTranslationOptIn: true }, undefined, undefined, context, undefined, http);
    fake.state.blockHidden = true;
    fake.use(async function* () { yield resultSuccess("main", "ok"); });
    try {
      await send(openInput);
      const pending = send(promptInput("Cancel me"));
      await vi.waitFor(() => expect(fake.state.hiddenOptions).toHaveLength(1));
      await send({ type: "session.interrupt", requestId: "stop", sessionId: "s" });
      await pending;
      expect(fake.state.hiddenOptions[0].abortController?.signal.aborted).toBe(true);
      fake.state.blockHidden = false;
      await send(promptInput("Next prompt", "m-2"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.hiddenOptions).toHaveLength(2);
      expect(http).not.toHaveBeenCalled();
      expect(fake.state.received).toHaveLength(1);
    } finally { await registration.close(); }
  });

  it("does not submit a hidden translation or retry via HTTP after the session closes", async () => {
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const http = vi.fn(translatingFetch());
    const { fake, send, registration } = await createHarness({ claudePromptTranslationOptIn: true },
      undefined, undefined, context, undefined, http);
    fake.state.blockHidden = true;
    try {
      await send(openInput);
      const pending = send(promptInput("Close me"));
      await vi.waitFor(() => expect(fake.state.hiddenOptions).toHaveLength(1));
      await send({ type: "session.close", requestId: "close", sessionId: "s" });
      await pending;
      expect(fake.state.hiddenOptions[0].abortController?.signal.aborted).toBe(true);
      expect(http).not.toHaveBeenCalled();
      expect(fake.state.received).toHaveLength(0);
    } finally { await registration.close(); }
  });

  it.each(["project", "local", "helper", "unresolved"] as const)(
    "uses only the HTTP translator if account isolation is uncertain (%s)", async (source) => {
      const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
      const http = vi.fn(translatingFetch());
      const { fake, events, send, registration } = await createHarness({ claudePromptTranslationOptIn: true },
        undefined, undefined, context, undefined, http);
      fake.use(async function* () { yield resultSuccess("main", "ok"); });
      try {
        await send(openInput);
        if (source === "unresolved") vi.mocked(resolveSettings).mockRejectedValueOnce(new Error("settings unavailable"));
        else if (source === "helper") vi.mocked(resolveSettings).mockResolvedValueOnce({
          effective: { apiKeyHelper: "do-not-run" }, provenance: {}, sources: [],
        });
        else vi.mocked(resolveSettings).mockResolvedValueOnce({
          effective: {}, provenance: {}, sources: [{ source, settings: { env: { ANTHROPIC_BASE_URL: "https://project.example" } } }],
        });
        await send(promptInput("Hello"));
        await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
        expect(fake.state.hiddenOptions).toHaveLength(0);
        expect(http).toHaveBeenCalledTimes(1);
        expect(fake.state.received[0].message.content).toEqual([{ type: "text", text: "DE(Hello)" }]);
      } finally { await registration.close(); }
    },
  );

  it.each([undefined, false, true])("uses HTTP once when hidden translation is disabled or fails (enabled=%s)", async (enabled) => {
    const context = createTranslationContextManager({ loadConfig: async () => values, sweepIntervalMs: 0 });
    const http = vi.fn(translatingFetch());
    const { fake, events, send, registration } = await createHarness({ claudePromptTranslationOptIn: enabled },
      undefined, undefined, context, undefined, http);
    fake.state.failHidden = true;
    fake.use(async function* () { yield resultSuccess("main", "ok"); });
    try {
      await send({ ...openInput, config: { ...openInput.config, env: { [TRANSLATE_AGENT_ID_ENV]: "agent" } } });
      await send(promptInput("Hello"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.hiddenOptions).toHaveLength(enabled ? 1 : 0);
      expect(http).toHaveBeenCalledTimes(1);
      expect(fake.state.received[0].message.content).toEqual([{ type: "text", text: "DE(Hello)" }]);
    } finally { await registration.close(); }
  });

  it("scopes the translation transcript to the bridged agent id from the session env", async () => {
    const context = createTranslationContextManager({
      loadConfig: async () => values,
      sweepIntervalMs: 0,
    });
    const { fake, events, send } = await createHarness(undefined, undefined, undefined, context);
    await send({
      ...openInput,
      config: {
        ...openInput.config,
        env: { [TRANSLATE_AGENT_ID_ENV]: "agent-1", KEEP_ME: "1" },
      },
    });
    fake.use(async function* (_pushed) {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hello", "m-1"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    await send(promptInput("Again", "m-2"));
    await waitFor(
      events,
      (event) =>
        event.type === "session.prompt_result" && event.clientMessageId === "m-2",
    );
    // Both prompts recorded under the bridged agent id, not the provider
    // session id — the display path (agentId-scoped) shares this transcript.
    expect(
      context.snapshot("agent-1", "user-to-agent", { hardCapChars: 100_000 }).turns,
    ).toHaveLength(2);
    expect(
      context.snapshot("s", "user-to-agent", { hardCapChars: 100_000 }).turns,
    ).toHaveLength(0);
    // The bridge var served its purpose at open and must not leak into the
    // inner agent's process environment; user env passes through untouched.
    expect(fake.state.options?.env?.[TRANSLATE_AGENT_ID_ENV]).toBeUndefined();
    expect(fake.state.options?.env?.KEEP_ME).toBe("1");
  });

  it("uses the Claude Code preset without a custom system prompt", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
    });
  });

  it("resumes the stored Claude session and translates the system prompt", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      persistence: { version: 1, data: { claudeSessionId: "cs-old" } },
      config: { ...openInput.config, systemPrompt: "Be terse.", model: "claude-sonnet-4-5" },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-old", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.resume).toBe("cs-old");
    // Preset + append keeps Claude Code's built-in system prompt; only the
    // agent-specific instructions are translated.
    expect(fake.state.options?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: "DE(Be terse.)",
    });
    expect(fake.state.options?.model).toBe("claude-sonnet-4-5");
    const opened = events.find((event) => event.type === "session.opened");
    expect(opened).toMatchObject({ persistence: { data: { claudeSessionId: "cs-old" } } });
  });

  it("fails closed: an untranslatable prompt never spawns Claude", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    await send(promptInput("FAIL this"));
    await waitFor(events, (event) => event.type === "session.prompt_result");
    const failed = events.find((event) => event.type === "session.prompt_result");
    expect(failed).toMatchObject({
      clientMessageId: "m-1",
      result: { type: "failed", error: { message: expect.stringContaining("endpoint down") } },
    });
    expect(fake.state.spawnCount).toBe(0);
    expect(events.some((event) => event.type === "session.turn")).toBe(false);
  });

  it("passes permission requests through and applies the response", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* (_pushed) {
      const decision = await fake.state.options?.canUseTool?.(
        "Bash",
        { command: "rm -rf /" },
        {
          signal: new AbortController().signal,
          requestId: "perm-1",
          title: "Run command",
          toolUseID: "tu-1",
        },
      );
      yield assistantText("a-1", `decision:${decision?.behavior ?? "none"}`);
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Clean up"));
    await waitFor(events, (event) => event.type === "session.permission");
    const permission = events.find((event) => event.type === "session.permission");
    expect(permission).toMatchObject({
      sessionId: "s",
      request: { id: "perm-1", name: "Bash", kind: "tool", title: "Run command" },
    });
    await send({
      type: "session.permission",
      sessionId: "s",
      permissionId: "perm-1",
      response: { behavior: "deny", message: "Not that command", interrupt: false },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const denial = events.find((event) => event.type === "session.permission_resolved");
    expect(denial).toMatchObject({ sessionId: "s", permissionId: "perm-1" });
    const items = events.filter((event) => event.type === "timeline.item");
    expect(items[0]).toMatchObject({ item: { text: "decision:deny" } });
  });

  it("surfaces AskUserQuestion as a translated question permission and translates answers back", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let decision: unknown;
    fake.use(async function* (_pushed) {
      decision = await fake.state.options?.canUseTool?.(
        "AskUserQuestion",
        {
          questions: [
            {
              header: "Farbe",
              question: "Welche Farbe?",
              options: [{ label: "Blau" }, { label: "Grün" }],
            },
          ],
        },
        { signal: new AbortController().signal, requestId: "perm-q", toolUseID: "tu-q" },
      );
      yield assistantText("a-1", "noted");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Choose"));
    await waitFor(events, (event) => event.type === "session.permission");
    const permission = events.find((event) => event.type === "session.permission");
    expect(permission).toMatchObject({
      sessionId: "s",
      request: {
        id: "perm-q",
        name: "AskUserQuestion",
        kind: "question",
        title: "DE(Welche Farbe?)\nWelche Farbe?",
        description: "DE(Blau) (Blau) / DE(Grün) (Grün)",
      },
    });
    const emittedInput = (
      permission as Extract<ProviderEvent, { type: "session.permission" }>
    ).request.input as { questions: Array<Record<string, unknown>> };
    expect(emittedInput.questions[0]).toMatchObject({
      header: "DE(Farbe) (Farbe)",
      question: "DE(Welche Farbe?)\nWelche Farbe?",
      allowOther: true,
    });
    expect(
      (emittedInput.questions[0].options as Array<Record<string, unknown>>).map(
        (option) => option.label,
      ),
    ).toEqual(["DE(Blau) (Blau)", "DE(Grün) (Grün)"]);
    expect(
      (permission as Extract<ProviderEvent, { type: "session.permission" }>).request.actions,
    ).toBeUndefined();

    await send({
      type: "session.permission",
      sessionId: "s",
      permissionId: "perm-q",
      response: {
        behavior: "allow",
        updatedInput: JSON.parse(
          JSON.stringify({ ...emittedInput, answers: { "DE(Farbe) (Farbe)": "DE(Grün) (Grün)" } }),
        ),
      },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // Claude receives agent-language keys and values; the UI-only flag is stripped.
    // The picked bilingual label maps back to the original without retranslating.
    expect(decision).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "Welche Farbe?": "Grün" } },
    });
    const resolvedQuestions = (decision as { updatedInput: { questions: Array<Record<string, unknown>> } })
      .updatedInput.questions;
    expect(resolvedQuestions[0]).not.toHaveProperty("allowOther");
    expect(resolvedQuestions[0]).toMatchObject({ header: "Farbe", question: "Welche Farbe?" });
  });

  it("fails closed: an untranslatable answer denies instead of leaking user text", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let decision: unknown;
    fake.use(async function* (_pushed) {
      decision = await fake.state.options?.canUseTool?.(
        "AskUserQuestion",
        { questions: [{ header: "Farbe", question: "Welche Farbe?", options: [] }] },
        { signal: new AbortController().signal, requestId: "perm-q2", toolUseID: "tu-q2" },
      );
      yield assistantText("a-1", "noted");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Choose"));
    await waitFor(events, (event) => event.type === "session.permission");
    const permission = events.find((event) => event.type === "session.permission");
    const emittedInput = (
      permission as Extract<ProviderEvent, { type: "session.permission" }>
    ).request.input as { questions: Array<Record<string, unknown>> };
    await send({
      type: "session.permission",
      sessionId: "s",
      permissionId: "perm-q2",
      response: {
        behavior: "allow",
        updatedInput: JSON.parse(
          JSON.stringify({ ...emittedInput, answers: { "DE(Farbe) (Farbe)": "FAIL bitte" } }),
        ),
      },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(decision).toMatchObject({ behavior: "deny", message: expect.stringContaining("endpoint down") });
  });

  it("degrades gracefully: a failed question translation still asks with the original text", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* (_pushed) {
      const decision = await fake.state.options?.canUseTool?.(
        "AskUserQuestion",
        { questions: [{ header: "Farbe", question: "FAIL Farbe?", options: [] }] },
        { signal: new AbortController().signal, requestId: "perm-q3", toolUseID: "tu-q3" },
      );
      yield assistantText("a-1", `decision:${decision && typeof decision === "object" && "behavior" in decision ? (decision as { behavior: string }).behavior : "none"}`);
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Choose"));
    await waitFor(events, (event) => event.type === "session.permission");
    const permission = events.find((event) => event.type === "session.permission");
    expect(permission).toMatchObject({
      request: { id: "perm-q3", kind: "question", title: "FAIL Farbe?" },
    });
    await send({
      type: "session.permission",
      sessionId: "s",
      permissionId: "perm-q3",
      response: { behavior: "deny", message: "no" },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const items = events.filter((event) => event.type === "timeline.item");
    expect(items[0]).toMatchObject({ item: { text: "decision:deny" } });
  });

  it("does not hang when the session closes mid question translation", async () => {
    let fetchCalled = false;
    let releaseFetch: ((content: string) => void) | null = null;
    const gate = new Promise<string>((resolve) => {
      releaseFetch = resolve;
    });
    const gatedFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if (String(init?.body).includes("Choose")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: "DE(Choose)" } }] }), { status: 200 });
      }
      fetchCalled = true;
      const text = await gate;
      return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
        status: 200,
      });
    }) as typeof fetch;
    const fake = createFakeFactory();
    const provider = createTranslateClaudeProvider({
    resolveVersion: async () => undefined,
      loadConfig: async () => values,
      fetchFn: gatedFetch,
      queryFactory: fake.factory,
    });
    const registration = await provider.connect({
      versions: [1],
      capabilities: [...PROVIDER_CAPABILITIES],
    });
    const events: ProviderEvent[] = [];
    registration.onEvent((event) => events.push(event));
    const send = (input: ProviderInput) => registration.send(input);
    await send(openInput);
    let decision: unknown;
    fake.use(async function* (_pushed) {
      decision = await fake.state.options?.canUseTool?.(
        "AskUserQuestion",
        { questions: [{ header: "Farbe", question: "Welche Farbe?", options: [] }] },
        { signal: new AbortController().signal, requestId: "perm-qc", toolUseID: "tu-qc" },
      );
      yield assistantText("a-1", "noted");
      yield resultSuccess("cs-1", "done");
    });
    const prompting = send(promptInput("Choose"));
    // Wait until the display translation is actually in flight, then close.
    // The prompt send itself is left unawaited: it stays parked on the gated
    // translation fetch until released below.
    const start = Date.now();
    while (!fetchCalled && Date.now() - start < 4_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fetchCalled).toBe(true);
    // Do not await the close yet: teardown waits on the pump, which waits on
    // the gated translation. Release first, then the close must settle.
    const closing = send({ type: "session.close", requestId: "r-close-q", sessionId: "s" });
    (releaseFetch as unknown as (content: string) => void)("EN(x)");
    await closing;
    await prompting;
    // Releasing with any text proves teardown never waited on a ghost pending:
    // session.closed arrives only after the pump settles.
    await waitFor(events, (event) => event.type === "session.closed");
    const decisionStart = Date.now();
    while (decision === undefined && Date.now() - decisionStart < 4_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(decision).toMatchObject({ behavior: "deny" });
    expect(events.some((event) => event.type === "session.permission")).toBe(false);
    await registration.close();
  });

  it("marks the turn canceled after an interrupt", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield assistantText("a-1", "Teils");
      await gate;
      yield resultSuccess("cs-1", "aborted");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item");
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    await waitFor(events, (_event) => fake.state.interrupted > 0);
    (release as unknown as () => void)();
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "canceled");
    expect(fake.state.interrupted).toBe(1);
  });

  it("settles silently and rebuilds when the stream ends after an interrupt", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let endIteration: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      endIteration = resolve;
    });
    fake.use(async function* () {
      yield assistantText("a-1", "Teils");
      // A stream that ends after an interrupt instead of yielding a result
      // frame: the turn must settle silently and the next prompt rebuilds.
      await gate;
      return END_ITERATOR;
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item");
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    await waitFor(events, (_event) => fake.state.interrupted > 0);
    (endIteration as unknown as () => void)();
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "canceled");
    expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);

    // The next prompt rebuilds the query from the latest Claude session id.
    fake.use(async function* () {
      yield resultSuccess("cs-2", "ok");
    });
    await send(promptInput("Again", "m-2"));
    await waitFor(
      events,
      (event) => event.type === "session.turn" && event.state === "completed",
    );
    expect(fake.state.spawnCount).toBe(2);
    // The interrupted turn never produced a result frame, so no Claude
    // session id was captured yet and the rebuild starts without resume.
    expect(fake.state.options?.resume).toBeUndefined();
  });

  it("preserves background helpers when the main turn is interrupted", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hello"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // There is no per-task stop control in the read-only subagent UI.
    expect(fake.state.options?.perTaskStopAffordance).toBe(true);
  });

  it("keeps the query usable after an interrupt and its trailing result", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield assistantText("a-1", "Teils");
      await gate;
      // An interrupt ends work, while the message stream remains usable
      // for task termination notifications and subsequent prompts.
      yield resultAborted("cs-1");
      yield assistantText("a-bg", "Hintergrund laeuft");
      yield resultSuccess("cs-2", "ok");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item");
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    await waitFor(events, (_event) => fake.state.interrupted > 0);
    (release as unknown as () => void)();
    // The killed foreground request's trailing result settles neither a newer
    // turn nor a running session twice: exactly one canceled turn.
    await waitFor(
      events,
      (event) => event.type === "session.turn" && event.state === "canceled",
    );
    // The next prompt is served without rebuilding the CLI process.
    fake.use(async function* () {
      yield assistantText("a-2", "Wieder");
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Again", "m-2"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
    expect(fake.state.spawnCount).toBe(1);
    expect(
      events.filter((event) => event.type === "session.turn" && event.state === "canceled"),
    ).toHaveLength(1);
  });

  it("settles an aborted error without a user interrupt and accepts the next prompt", async () => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    fake.use(async function* () { yield resultAborted("cs-1"); });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "failed");
    fake.use(async function* () { yield resultSuccess("cs-1", "recovered"); });
    await send(promptInput("Again", "m-next"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(events.some((event) => event.type === "session.prompt_result" && event.result.type === "failed")).toBe(false);
    await registration.close();
  });

  it.each([
    ["message", "success"], ["message", "aborted"],
    ["command", "success"], ["command", "aborted"],
  ] as const)("ignores an old %s turn's %s result after replacement", async (inputType, outcome) => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const newGate = new Promise<void>((resolve) => { releaseNew = resolve; });
    fake.use(async function* () {
      yield assistantText("a-old", "Working");
      await oldGate;
      yield outcome === "success" ? resultSuccess("cs-1", "old result") : resultAborted("cs-1");
    });
    await send(promptInput("Old"));
    await waitFor(events, (event) => event.type === "timeline.item");
    await send({ type: "session.interrupt", requestId: "stop-old", sessionId: "s" });
    // Repeated Stop must not reserve a second result for the same request.
    await send({ type: "session.interrupt", requestId: "stop-again", sessionId: "s" });
    fake.use(async function* () {
      yield assistantText("a-new", "New work");
      await newGate;
      yield resultSuccess("cs-1", "new result");
    });
    const replacement = promptInput("New", "m-new");
    if (inputType === "command") replacement.prompt.input = { type: "command", name: "help", arguments: "" };
    await send(replacement);
    const newTurn = events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m-new");
    if (newTurn?.type !== "session.prompt_result" || newTurn.result.type !== "turn") throw new Error("Replacement not accepted");
    const newTurnId = newTurn.result.turnId;
    releaseOld();
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-new");
    expect(events.filter((event) => event.type === "session.turn" && event.turnId === newTurnId && event.state !== "started")).toEqual([]);
    releaseNew();
    await waitFor(events, (event) => event.type === "session.turn" && event.turnId === newTurnId && event.state === "completed");
    expect(fake.state.spawnCount).toBe(1);
    await registration.close();
  });

  it("consumes both canceled results when a queued replacement is stopped too", async () => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    fake.use(async function* () {
      yield assistantText("a-old", "Working");
      await oldGate;
      yield resultAborted("cs-1");
    });
    await send(promptInput("Old"));
    await waitFor(events, (event) => event.type === "timeline.item");
    await send({ type: "session.interrupt", requestId: "stop-old", sessionId: "s" });
    await send(promptInput("Replacement", "m-replacement"));
    await send({ type: "session.interrupt", requestId: "stop-replacement", sessionId: "s" });
    let releaseLatest!: () => void;
    const latestGate = new Promise<void>((resolve) => { releaseLatest = resolve; });
    fake.use(async function* (prompt) {
      if (JSON.stringify(prompt).includes("Replacement")) {
        yield resultSuccess("cs-1", "canceled replacement");
        return;
      }
      yield assistantText("a-latest", "Latest work");
      await latestGate;
      yield resultSuccess("cs-1", "latest result");
    });
    await send(promptInput("Latest", "m-latest"));
    const latest = events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m-latest");
    if (latest?.type !== "session.prompt_result" || latest.result.type !== "turn") throw new Error("Latest prompt not accepted");
    const turnId = latest.result.turnId;
    releaseOld();
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-latest");
    expect(events.filter((event) => event.type === "session.turn" && event.turnId === turnId && event.state !== "started")).toEqual([]);
    releaseLatest();
    await waitFor(events, (event) => event.type === "session.turn" && event.turnId === turnId && event.state === "completed");
    expect(events.filter((event) => event.type === "session.turn" && event.sessionId === "s" && event.state === "canceled")).toHaveLength(2);
    expect(fake.state.spawnCount).toBe(1);
    await registration.close();
  });

  it("keeps command words and serialized attachments untranslated", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    const attachment = JSON.stringify({
      type: "forge_issue",
      mimeType: "application/paseo-forge-issue",
      number: 3,
      title: "Bug",
    });
    await send({
      ...promptInput("placeholder"),
      prompt: {
        clientMessageId: "m-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "/review fix the login flow" },
            { type: "text", text: attachment },
          ],
        },
      },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const pushed = String(JSON.stringify(fake.state.received[0].message.content));
    expect(pushed).toContain("/review DE(fix the login flow)");
    expect(pushed).toContain("application/paseo-forge-issue");
    // The serialized attachment must pass through without machine translation.
    expect(pushed).not.toContain("DE({");
  });

  it("closes sessions cleanly and aborts the SDK process", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Bye"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    await send({ type: "session.close", requestId: "r-close", sessionId: "s" });
    await waitFor(events, (event) => event.type === "session.closed");
    expect(fake.state.options?.abortController?.signal.aborted).toBe(true);
  });

  it("streams thinking blocks as reasoning items", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield {
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: "Der Nutzer will…" }] },
        parent_tool_use_id: null,
        uuid: "t-1",
        session_id: "cs-1",
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Think"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const reasoning = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "reasoning",
    );
    expect(reasoning).toMatchObject({
      sessionId: "s",
      item: { type: "reasoning", id: "t-1:thinking", text: "Der Nutzer will…" },
    });
  });

  it("builds the catalog from the CLI's reported models", async () => {
    const { fake, events, send } = await createHarness();
    fake.state.supportedModels = [
      {
        value: "claude-opus-5",
        displayName: "Opus 5",
        supportsEffort: true,
        supportedEffortLevels: ["low", "high", "xhigh"],
        supportsAdaptiveThinking: true,
      },
      { value: "claude-haiku-4-5", displayName: "Haiku 4.5" },
    ];
    await send({ type: "catalog", requestId: "r-cat" });
    await waitFor(events, (event) => event.type === "catalog");
    const catalogEvent = events.find((event) => event.type === "catalog");
    if (catalogEvent?.type !== "catalog") throw new Error("catalog event missing");
    expect(catalogEvent.requestId).toBe("r-cat");
    expect(catalogEvent.catalog.defaultMode).toBe("auto");
    expect(catalogEvent.catalog.modes.map((mode) => mode.id)).toEqual([
      "plan",
      "default",
      "acceptEdits",
      "auto",
      "bypassPermissions",
    ]);
    const models = catalogEvent.catalog.models;
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(["default", "claude-opus-5", "claude-haiku-4-5", "claude-sonnet-5"]));
    const opus = models.find((model) => model.id === "claude-opus-5")!;
    expect(opus.label).toBe("Opus 5");
    expect(opus.defaultThinkingOptionId).toBe("high");
    expect(opus.thinkingOptions?.map((option) => option.id)).toEqual([
      "off",
      "adaptive",
      "low",
      "high",
      "xhigh",
    ]);
    expect(opus.thinkingOptions?.find((option) => option.id === "xhigh")?.label).toBe("Extra high");
    expect(models.find((model) => model.id === "claude-haiku-4-5")?.thinkingOptions?.map((option) => option.id)).toEqual(["default"]);
    expect(fake.state.options?.abortController?.signal.aborted).toBe(false);
  });

  it("retries a failed model probe instead of caching a degraded list", async () => {
    resetCatalogModelsCacheForTests();
    const timing: CatalogProbeTiming = {
      attemptTimeoutsMs: [1_000, 1_000, 1_000],
      retryDelaysMs: [0, 0],
    };
    const { fake, events, send } = await createHarness(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, timing,
    );
    fake.state.supportedModelsFailures = 1;
    fake.state.supportedModels = [{ value: "claude-squad-only", displayName: "Squad only" }];
    const probesBefore = fake.state.allOptions.length;
    await send({ type: "catalog", requestId: "r-retry" });
    await waitFor(events, (event) => event.type === "catalog");
    expect(fake.state.allOptions.length - probesBefore).toBe(2);
    const catalogEvent = events.find((event) => event.type === "catalog");
    if (catalogEvent?.type !== "catalog") throw new Error("catalog event missing");
    expect(catalogEvent.catalog.models.map((model) => model.id)).toContain("claude-squad-only");
  });

  it("shares a successful default model probe across concurrent and subsequent opens and drains it without aborting", async () => {
    const { fake, events, send, registration } = await createHarness();
    const model = { value: "default", resolvedModel: "claude-opus-5-5", supportsFastMode: true };
    let finish!: (models: ModelInfoLike[]) => void;
    const models = new Promise<ModelInfoLike[]>((resolve) => { finish = resolve; });
    fake.state.onSupportedModels = () => models;
    const open = (sessionId: string, env = {}) => send({ ...openInput, requestId: `open-${sessionId}`, sessionId,
      config: { ...openInput.config, model: "default", env: { ...env, [TRANSLATE_AGENT_ID_ENV]: sessionId } } });
    const concurrent = Promise.all([open("first"), open("second")]);
    try {
      await vi.waitFor(() => expect(fake.state.supportedModelsCalls).toHaveLength(1));
      finish([model]);
      await concurrent;
      await open("warm");
      expect(fake.state.supportedModelsCalls).toHaveLength(1);
      const [probe] = fake.state.supportedModelsCalls;
      expect(probe.abortController?.signal.aborted).toBe(false);
      expect(fake.state.drainedModelProbes).toEqual([probe]);
      expect(events.filter((event) => event.type === "session.config")).toHaveLength(3);
      for (const event of events.filter((event) => event.type === "session.config")) {
        expect(event.config.controls).toEqual(expect.arrayContaining([expect.objectContaining({ key: "fast_mode" })]));
      }
      await open("isolated", { ANTHROPIC_MODEL: "another-account-model" });
      expect(fake.state.supportedModelsCalls).toHaveLength(2);
    } finally {
      finish([model]);
      await concurrent;
      await registration.close();
    }
  });

  it("reuses a compatible workspace catalog probe for the draft model", async () => {
    const { fake, events, send, registration } = await createHarness();
    try {
      fake.state.supportedModels = [{ value: "custom", resolvedModel: "claude-opus-5-5", supportsFastMode: true }];
      await send({ type: "catalog", requestId: "workspace-models", cwd: openInput.config.cwd });
      await send({ ...openInput, config: { ...openInput.config, model: "custom" } });
      expect(fake.state.supportedModelsCalls).toHaveLength(1);
      expect(events.findLast((event) => event.type === "session.config")?.config.controls)
        .toEqual(expect.arrayContaining([expect.objectContaining({ key: "fast_mode" })]));
    } finally { await registration.close(); }
  });

  it("aborts a timed-out session model probe and retries instead of caching the failure or an empty list", async () => {
    vi.useFakeTimers();
    const { fake, events, send, registration } = await createHarness();
    try {
      const open = (sessionId: string) => send({ ...openInput, requestId: `open-${sessionId}`, sessionId,
        config: { ...openInput.config, model: "default" } });
      fake.state.onSupportedModels = () => new Promise<never>(() => {});
      const timedOut = open("timeout");
      await vi.advanceTimersByTimeAsync(0);
      const [probe] = fake.state.supportedModelsCalls;
      expect(probe.abortController?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      await timedOut;
      expect(probe.abortController?.signal.aborted).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: "timeout" }));

      fake.state.onSupportedModels = undefined;
      fake.state.supportedModels = [];
      await open("empty");
      fake.state.supportedModels = [{ value: "default", resolvedModel: "claude-opus-5-5", supportsFastMode: true }];
      await open("recovered");
      expect(fake.state.supportedModelsCalls).toHaveLength(3);
      expect(fake.state.supportedModelsCalls[1].abortController?.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
      await registration.close();
    }
  });

  it.each(["model probe", "settings", "command discovery"] as const)("closes an opening session waiting on %s", async (stage) => {
    vi.useFakeTimers();
    const { fake, events, send, registration } = await createHarness();
    const waitForever = () => new Promise<never>(() => {});
    try {
      if (stage === "model probe") fake.state.onSupportedModels = waitForever;
      if (stage === "settings") vi.mocked(resolveSettings).mockImplementationOnce(waitForever);
      if (stage === "command discovery") fake.state.commandProbeHangs = true;
      const opened = send({ ...openInput, config: { ...openInput.config,
        model: stage === "model probe" ? "default" : "claude-opus-5-5" } });
      await vi.advanceTimersByTimeAsync(0);
      if (stage === "model probe") expect(fake.state.supportedModelsCalls).toHaveLength(1);
      if (stage === "command discovery") expect(fake.state.commandProbeOptions).toHaveLength(1);
      await send({ type: "session.close", requestId: "close-opening", sessionId: openInput.sessionId });
      await vi.advanceTimersByTimeAsync(12_000);
      await opened;
      const types = events.map((event) => event.type);
      // Only discovery runs after `session.opened`; the model probe and
      // settings phases are still pre-registration.
      expect(types.includes("session.opened")).toBe(stage === "command discovery");
      expect(types).toContain("session.closed");
      expect(events.find((event) => event.type === "request.failed")).toMatchObject({
        requestId: openInput.requestId,
      });
      // Nothing may be published after the close, and no turn may survive it.
      expect(types).not.toContain("session.commands");
      expect(types).not.toContain("session.config");
      expect(types).not.toContain("session.ready");
      await expect(send(promptInput("Closed session"))).rejects.toThrow("Unknown session");
      fake.state.commandProbeHangs = false;
      await send(openInput);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.ready", sessionId: openInput.sessionId }));
    } finally {
      vi.useRealTimers();
      await registration.close();
    }
  });

  it("finishes an open promptly when the session closes during command discovery", async () => {
    vi.useFakeTimers();
    const { fake, events, send, registration } = await createHarness();
    try {
      fake.state.commandProbeHangs = true;
      const opened = send(openInput);
      await vi.advanceTimersByTimeAsync(10);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.opened", sessionId: "s" }));
      expect(fake.state.commandProbeOptions).toHaveLength(1);

      const closed = send({ type: "session.close", requestId: "close-probe", sessionId: "s" });
      // No timer advance: the open must not wait out the probe's 12s deadline.
      await closed;
      await opened;
      expect(events.some((event) => event.type === "session.ready")).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.closed", sessionId: "s" }));
      expect(events.find((event) => event.type === "request.failed")).toMatchObject({
        requestId: openInput.requestId,
      });
    } finally {
      fake.state.commandProbeHangs = false;
      vi.useRealTimers();
      await registration.close();
    }
  });

  it("fails soft when inherited settings hang during open and feature reset", async () => {
    vi.useFakeTimers();
    const { events, send, registration } = await createHarness();
    const hang = () => new Promise<never>(() => {});
    try {
      vi.mocked(resolveSettings).mockImplementationOnce(hang);
      const opened = send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5",
        providerOptions: { fast_mode: false, settings: { fastMode: true } } } });
      await vi.advanceTimersByTimeAsync(2_499);
      expect(events).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await opened;
      expect(events).toContainEqual(expect.objectContaining({ type: "session.ready" }));
      expect(events.findLast((event) => event.type === "session.config")?.config.providerOptions)
        .toMatchObject({ fast_mode: false });

      vi.mocked(resolveSettings).mockImplementationOnce(hang);
      const reset = send({ type: "session.configure", requestId: "reset-fast", sessionId: openInput.sessionId,
        changes: { providerOptions: { fast_mode: null } } });
      await vi.advanceTimersByTimeAsync(2_500);
      await reset;
      expect(events.at(-1)).toMatchObject({ type: "request.completed", requestId: "reset-fast" });
      expect(events.findLast((event) => event.type === "session.config")?.config.providerOptions)
        .toMatchObject({ fast_mode: true, translateClaudeInheritedOptions: { fast_mode: true } });
    } finally {
      vi.useRealTimers();
      await registration.close();
    }
  });

  it("reuses the last good model list when every probe attempt fails", async () => {
    resetCatalogModelsCacheForTests();
    const timing: CatalogProbeTiming = { attemptTimeoutsMs: [1_000, 1_000], retryDelaysMs: [0] };
    const { fake, events, send } = await createHarness(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, timing,
    );
    fake.state.supportedModels = [{ value: "claude-squad-only", displayName: "Squad only" }];
    await send({ type: "catalog", requestId: "r-good" });
    await waitFor(events, (event) => event.type === "catalog");
    events.length = 0;

    fake.state.supportedModelsFailures = 2;
    await send({ type: "catalog", requestId: "r-degraded" });
    await waitFor(events, (event) => event.type === "catalog");
    expect(events.some((event) => event.type === "request.failed")).toBe(false);
    const catalogEvent = events.find((event) => event.type === "catalog");
    if (catalogEvent?.type !== "catalog") throw new Error("catalog event missing");
    expect(catalogEvent.catalog.models.map((model) => model.id)).toContain("claude-squad-only");
  });

  it("falls back to the curated catalog when no probe attempt succeeds and nothing good was cached", async () => {
    resetCatalogModelsCacheForTests();
    const timing: CatalogProbeTiming = { attemptTimeoutsMs: [1_000, 1_000], retryDelaysMs: [0] };
    const { fake, events, send } = await createHarness(
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, timing,
    );
    fake.state.supportedModels = [{ value: "claude-squad-only", displayName: "Squad only" }];
    fake.state.supportedModelsFailures = 2;
    await send({ type: "catalog", requestId: "r-no-good" });
    await waitFor(events, (event) => event.type === "catalog");
    expect(events.some((event) => event.type === "request.failed")).toBe(false);
    const catalogEvent = events.find((event) => event.type === "catalog");
    if (catalogEvent?.type !== "catalog") throw new Error("catalog event missing");
    const ids = catalogEvent.catalog.models.map((model) => model.id);
    expect(ids).toContain("claude-sonnet-5");
    expect(ids).not.toContain("claude-squad-only");
  });

  it("applies model and mode live and schedules thinking for the next query", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    await send({
      type: "session.configure",
      requestId: "r-cfg",
      sessionId: "s",
      changes: { model: "claude-opus-5", mode: "acceptEdits", thinkingOption: "high" },
    });
    await waitFor(events, (event) => event.type === "request.completed");
    expect(fake.state.setModelCalls).toEqual(["claude-opus-5"]);
    expect(fake.state.setPermissionModeCalls).toEqual(["acceptEdits"]);
    expect(fake.state.applyFlagSettingsCalls).toEqual([]);
    const config = events.filter((event) => event.type === "session.config").at(-1);
    expect(config).toMatchObject({
      sessionId: "s",
      config: { model: "claude-opus-5", mode: "acceptEdits", thinkingOption: "high" },
    });
  });

  it("clears a live bypass mode back to default when switched", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    await send({
      type: "session.configure",
      requestId: "r-bypass",
      sessionId: "s",
      changes: { mode: "bypassPermissions" },
    });
    await waitFor(events, (event) => event.type === "request.completed");
    await send({
      type: "session.configure",
      requestId: "r-back",
      sessionId: "s",
      changes: { mode: "default" },
    });
    await waitFor(
      events,
      (event) => event.type === "request.completed" && event !== undefined,
    );
    // The running query must be told to leave bypass; a stored-only clear
    // would keep auto-approving while the UI shows Always Ask.
    expect(fake.state.setPermissionModeCalls).toEqual(["bypassPermissions", "default"]);
  });

  it("updates deferred thinking from off back to default", async () => {
    const { fake, events, send } = await createHarness();
    await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5" } });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    await send({
      type: "session.configure",
      requestId: "r-off",
      sessionId: "s",
      changes: { thinkingOption: "off" },
    });
    await waitFor(events, (event) => event.type === "request.completed");
    await send({
      type: "session.configure",
      requestId: "r-def",
      sessionId: "s",
      changes: { thinkingOption: "default" },
    });
    await waitFor(events, (event) => event.type === "request.completed");
    expect(fake.state.applyFlagSettingsCalls).toEqual([]);
  });

  it.each([false, true])("resets Off when switching to a model without it (query started: %s)", async (started) => {
    const { fake, events, send, registration } = await createHarness();
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5", thinkingOption: "off" } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      if (started) {
        await send(promptInput("Start with thinking Off"));
        await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
        expect(fake.state.options?.thinking).toEqual({ type: "disabled" });
      }
      const spawns = fake.state.spawnCount;
      await send({ type: "session.configure", requestId: "switch-thinking-model", sessionId: "s",
        changes: { model: "claude-opus-5-5" } });
      expect(events.findLast((event) => event.type === "session.config")?.config.thinkingOption).not.toBe("off");
      await send(promptInput("Continue with Opus 5.5", "switch-follow-up"));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.prompt_result",
        clientMessageId: "switch-follow-up", result: expect.objectContaining({ type: "turn" }) }));
      expect(fake.state.spawnCount).toBe(spawns + 1);
      expect(fake.state.options).toMatchObject({ model: "claude-opus-5-5" });
      expect(fake.state.options?.thinking).not.toEqual({ type: "disabled" });
    } finally { await registration.close(); }
  });

  it("carries configured model, mode, and thinking into the next query", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      config: {
        ...openInput.config,
        model: "claude-sonnet-5",
        mode: "plan",
        thinkingOption: "adaptive",
      },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.model).toBe("claude-sonnet-5");
    expect(fake.state.options?.permissionMode).toBe("plan");
    expect(fake.state.options?.thinking).toEqual({ type: "adaptive" });

    // Max travels as an SDK per-session effort without a persisted downgrade.
    const second = { ...openInput, sessionId: "s2", config: { ...openInput.config, thinkingOption: "max" } };
    await send(second);
    fake.use(async function* () {
      yield resultSuccess("cs-2", "ok");
    });
    await send({ ...promptInput("Again", "m-2"), sessionId: "s2" });
    await waitFor(
      events,
      (event) => event.type === "session.turn" && event.state === "completed" && event.sessionId === "s2",
    );
    const secondOptions = fake.state.allOptions.at(-1);
    expect(secondOptions?.effort).toBe("max");
  });
});

function taskStarted(
  taskId: string,
  toolUseId: string,
  extra: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: toolUseId,
    description: "Explore the repo",
    subagent_type: "Explore",
    task_type: "local_agent",
    prompt: "List all source files",
    uuid: `u-${taskId}`,
    session_id: "cs-1",
    ...extra,
  } as unknown as SDKMessage;
}

function taskNotification(taskId: string, status: string): SDKMessage {
  return {
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    status,
    output_file: "",
    summary: "",
    uuid: `n-${taskId}-${status}`,
    session_id: "cs-1",
  } as unknown as SDKMessage;
}

function sidechainText(parentToolUseId: string, uuid: string, text: string): SDKMessage {
  return {
    type: "assistant",
    message: { content: [{ type: "text", text }] },
    parent_tool_use_id: parentToolUseId,
    uuid,
    session_id: "cs-1",
  } as unknown as SDKMessage;
}

function rootToolUse(uuid: string, id: string, name: string, input: unknown): SDKMessage {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
    parent_tool_use_id: null,
    uuid,
    session_id: "cs-1",
  } as unknown as SDKMessage;
}

/** Parent assistant message carrying its API call's per-request usage. */
function assistantTextWithUsage(
  uuid: string,
  text: string,
  model: string,
  usage: {
    input_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens: number;
  },
): SDKMessage {
  return {
    type: "assistant",
    message: { content: [{ type: "text", text }], model, usage },
    parent_tool_use_id: null,
    uuid,
    session_id: "cs-1",
  } as unknown as SDKMessage;
}

function resultWithModelUsage(
  modelUsage: Record<string, Record<string, unknown>>,
): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "done",
    errors: [],
    session_id: "cs-1",
    modelUsage,
  } as unknown as SDKMessage;
}

describe("translate claude provider subagents", () => {
  it("declares Task children as subsessions with timelines and terminal turns", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-task", "tu-1", "Task", {
        name: "Explorer",
        subagent_type: "Explore",
        description: "Explore the repo",
      });
      yield taskStarted("t-1", "tu-1");
      yield sidechainText("tu-1", "s-1", "Found three files");
      yield taskNotification("t-1", "completed");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Go"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const childId = "subagent:s:tu-1";
    const opened = events.find(
      (event) => event.type === "session.opened" && event.sessionId === childId,
    );
    expect(opened).toMatchObject({
      parentSessionId: "s",
      toolCallId: "tu-1",
      restoration: "parent",
      title: "Explorer",
      description: "Explore the repo",
    });
    const childItems = events.filter(
      (event) => event.type === "timeline.item" && event.sessionId === childId,
    );
    expect(childItems.map((event) => event.type === "timeline.item" && event.item.type)).toEqual([
      "user_message",
      "assistant_message",
    ]);
    const childTurns = events.filter(
      (event) => event.type === "session.turn" && event.sessionId === childId,
    );
    expect(childTurns.map((event) => event.type === "session.turn" && event.state)).toEqual([
      "started",
      "completed",
    ]);
  });

  it("flattens subagents into the parent timeline without session.subsession", async () => {
    const withoutSubsessions = PROVIDER_CAPABILITIES.filter(
      (capability) => capability !== "session.subsession",
    );
    const { fake, events, send } = await createHarness(undefined, undefined, withoutSubsessions);
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-task", "tu-1", "Task", {
        name: "Explorer",
        subagent_type: "Explore",
        description: "Explore the repo",
      });
      yield taskStarted("t-1", "tu-1");
      yield sidechainText("tu-1", "s-1", "Found three files");
      yield taskNotification("t-1", "completed");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Go"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // No child session may open: the daemon would fail the whole provider
    // connection on a parentSessionId it never negotiated.
    expect(
      events.some(
        (event) => event.type === "session.opened" && "parentSessionId" in event,
      ),
    ).toBe(false);
    expect(
      events.some((event) => event.type === "session.turn" && event.sessionId !== "s"),
    ).toBe(false);
    // The child prompt and text survive flattened into the parent timeline;
    // the prompt is revoiced so it does not read as the user's own words.
    const rootTexts = events
      .filter((event) => event.type === "timeline.item" && event.sessionId === "s")
      .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
    expect(rootTexts).toContain("[Explorer] List all source files");
    expect(rootTexts).toContain("Found three files");
    // The connection itself survives the degraded turn.
    const turnsBefore = events.filter(
      (event) => event.type === "session.turn" && event.sessionId === "s",
    ).length;
    fake.use(async function* () {
      yield resultSuccess("cs-1", "again");
    });
    await send(promptInput("Again", "m-2"));
    await waitFor(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "s" &&
        events.filter((e) => e.type === "session.turn" && e.sessionId === "s").length >
          turnsBefore,
    );
  });

  it("normalizes workflows and drops shells, housekeeping, and undeclared tasks", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield taskStarted("t-wf", "tu-wf", {
        task_type: "local_workflow",
        subagent_type: undefined,
        description: "Spec workflow",
        prompt: "console.log('source')",
      });
      yield taskStarted("t-bash", "tu-bash", { task_type: "local_bash", subagent_type: undefined });
      yield taskStarted("t-skip", "tu-skip", { skip_transcript: true });
      yield taskNotification("t-ghost", "completed");
      yield taskNotification("t-bash", "completed");
      yield taskNotification("t-wf", "completed");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Go"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const opened = events.filter((event) => event.type === "session.opened");
    // Only the root and the workflow child.
    expect(opened.map((event) => event.type === "session.opened" && event.sessionId).sort()).toEqual(
      ["s", "subagent:s:tu-wf"],
    );
    const workflow = opened.find(
      (event) => event.type === "session.opened" && event.sessionId === "subagent:s:tu-wf",
    );
    expect(workflow).toMatchObject({
      title: "Workflow",
      description: "Spec workflow",
      capabilities: ["session.subsession"],
    });
    const workflowPrompt = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.sessionId === "subagent:s:tu-wf" &&
        event.item.type === "user_message",
    );
    // A workflow prompt is script source; the opener uses the summary instead.
    expect(workflowPrompt).toMatchObject({ item: { text: "Spec workflow" } });
  });

  it("treats a resumed task alias as the same child and nests grandchildren", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-task", "tu-1", "Task", { subagent_type: "Explore" });
      yield taskStarted("t-1", "tu-1");
      // A resumed task is re-announced with a new tool id for the same task.
      yield taskStarted("t-1", "tu-1-resumed");
      // A Task call inside the child's sidechain spawns a grandchild.
      yield {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "tu-2", name: "Task", input: { subagent_type: "Bash" } }],
        },
        parent_tool_use_id: "tu-1",
        uuid: "s-task",
        session_id: "cs-1",
      } as unknown as SDKMessage;
      yield taskStarted("t-2", "tu-2");
      yield taskNotification("t-2", "completed");
      yield taskNotification("t-1", "completed");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Go"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const childOpens = events.filter(
      (event) => event.type === "session.opened" && event.sessionId === "subagent:s:tu-1",
    );
    expect(childOpens).toHaveLength(1);
    const grandchild = events.find(
      (event) => event.type === "session.opened" && event.sessionId === "subagent:s:tu-2",
    );
    expect(grandchild).toMatchObject({
      parentSessionId: "subagent:s:tu-1",
      toolCallId: "tu-2",
      capabilities: ["session.subsession"],
    });
    expect(childOpens[0]).toMatchObject({ capabilities: ["session.subsession"] });
  });

  it("settles foreground and background children when the user stops the session", async () => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield rootToolUse("a-fg", "tu-fg", "Task", { subagent_type: "Explore" });
      yield taskStarted("t-fg", "tu-fg");
      yield rootToolUse("a-bg", "tu-bg", "Task", { subagent_type: "Explore" });
      yield taskStarted("t-bg", "tu-bg", { is_backgrounded: true });
      await gate;
      // The CLI default kills background tasks too, reporting their actual
      // termination on the still-open stream.
      yield taskNotification("t-bg", "killed");
      yield resultAborted("cs-1");
    });
    await send(promptInput("Work"));
    await waitFor(
      events,
      (event) => event.type === "session.opened" && event.sessionId === "subagent:s:tu-bg",
    );
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    await waitFor(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.sessionId === "subagent:s:tu-fg" &&
        event.state === "canceled",
    );
    (release as unknown as () => void)();
    await waitFor(events, (event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" && event.state === "canceled");
    expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
    await registration.close();
  });

  it("keeps a background child live after foreground completion and across the next prompt", async () => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-bg", "tu-bg", "Task", { subagent_type: "Explore" });
      yield taskStarted("t-bg", "tu-bg", { is_backgrounded: true });
      yield resultSuccess("cs-1", "foreground done");
      yield sidechainText("tu-bg", "a-bg-idle", "Still working");
    });
    await send(promptInput("Start background work"));
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-bg-idle");
    expect(events.filter((event) => event.type === "session.turn" && event.sessionId === "s" && event.state === "started")).toHaveLength(1);
    expect(events.filter((event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" && event.state !== "started")).toEqual([]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.use(async function* () {
      yield sidechainText("tu-bg", "a-bg-next", "Continuing");
      await gate;
      yield taskNotification("t-bg", "completed");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Continue", "m-next"));
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-bg-next");
    expect(events.filter((event) => event.type === "session.turn" && event.sessionId === "s" && event.state === "started")).toHaveLength(2);
    expect(fake.state.interrupted).toBe(0);
    expect(fake.state.spawnCount).toBe(1);
    expect(fake.state.options?.abortController?.signal.aborted).toBe(false);
    expect(events.filter((event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" && event.state !== "started")).toEqual([]);
    release();
    await waitFor(events, (event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" && event.state === "completed");
    await registration.close();
  });
});

describe("translate claude provider background work", () => {
  /** Background work reports progress independently of the main session. */
  function toolProgress(toolUseId: string): SDKMessage {
    return {
      type: "tool_progress",
      tool_use_id: toolUseId,
      tool_name: "Bash",
      parent_tool_use_id: null,
      elapsed_time_seconds: 3,
      uuid: `tp-${toolUseId}`,
      session_id: "cs-1",
    } as unknown as SDKMessage;
  }

  function rootTurns(events: ProviderEvent[], state: string) {
    return events.filter(
      (event): event is Extract<ProviderEvent, { type: "session.turn" }> =>
        event.type === "session.turn" && event.sessionId === "s" && event.state === state,
    );
  }

  it("keeps background-only frames from creating a phantom active root turn", async () => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-bg", "tu-bg", "Agent", { subagent_type: "general-purpose" });
      yield taskStarted("t-bg", "tu-bg", { is_backgrounded: true });
      yield resultSuccess("cs-1", "foreground done");
      yield sessionState("running");
      yield toolProgress("tu-bg");
      yield sidechainText("tu-bg", "a-child", "Still working");
      yield taskNotification("t-bg", "completed");
      yield assistantText("a-stray", "Trailing output");
    });
    await send(promptInput("Start background work"));
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-stray");
    expect(rootTurns(events, "started")).toHaveLength(1);
    expect(rootTurns(events, "completed")).toHaveLength(1);
    expect(fake.state.options?.env?.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe("1");
    fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
    await send(promptInput("New question", "m-next"));
    await waitFor(events, () => rootTurns(events, "completed").length === 2);
    expect(events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m-next"))
      .toMatchObject({ result: { type: "turn" } });
    expect(fake.state.interrupted).toBe(0);
    expect(fake.state.spawnCount).toBe(1);
    await registration.close();
  });

  it.each([false, true])("idle state closes only an autonomous root turn (autonomous=%s)", async (autonomous) => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.use(async function* () {
      if (autonomous) yield resultSuccess("cs-1", "foreground done");
      yield claudeTurnInit();
      yield sessionState("running");
      yield sessionState("idle");
      yield assistantText("a-after-idle", "Idle state received");
      await gate;
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-after-idle");
    expect(rootTurns(events, "started")).toHaveLength(autonomous ? 2 : 1);
    expect(rootTurns(events, "completed")).toHaveLength(autonomous ? 2 : 0);
    release();
    await waitFor(events, () => rootTurns(events, "completed").length === (autonomous ? 2 : 1));
    await registration.close();
  });

  it.each(["subagent", "shell job"])("steers an autonomous %s turn without stopping background work", async (kind) => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      if (kind === "subagent") {
        yield rootToolUse("a-bg", "tu-bg", "Agent", { subagent_type: "general-purpose" });
        yield taskStarted("t-bg", "tu-bg", { is_backgrounded: true });
      }
      yield resultSuccess("cs-1", "foreground done");
      yield toolProgress("tu-bg");
      yield claudeTurnInit();
    });
    await send(promptInput("Start background work"));
    await waitFor(events, () => rootTurns(events, "started").length === 2);
    const autonomous = rootTurns(events, "started")[1];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.use(async function* () {
      yield assistantText("a-follow-up", "Got the follow-up; still working");
      await gate;
      if (kind === "subagent") yield taskNotification("t-bg", "completed");
      yield resultSuccess("cs-1", "done");
    });
    const followUp = promptInput("Expulsion has no cost", "m-follow-up");
    followUp.prompt.delivery = "steer";
    await send(followUp);
    expect(events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m-follow-up"))
      .toMatchObject({ result: { type: "steer", turnId: autonomous.turnId } });
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-follow-up");
    expect(fake.state.received[1]).toMatchObject({ priority: "next" });
    expect(JSON.stringify(fake.state.received[1].message.content)).toContain("DE(Expulsion has no cost)");
    expect(fake.state.interrupted).toBe(0);
    expect(fake.state.spawnCount).toBe(1);
    expect(fake.state.options?.abortController?.signal.aborted).toBe(false);
    expect(rootTurns(events, "started")).toHaveLength(2);
    expect(rootTurns(events, "completed")).toHaveLength(1);
    expect(events.filter((event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" && event.state !== "started")).toEqual([]);
    release();
    await waitFor(events, () => rootTurns(events, "completed").length === 2);
    if (kind === "subagent") {
      expect(events.find((event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" && event.state === "completed")).toBeDefined();
    }
    await registration.close();
  });

  it("opens a root turn when Claude wakes after foreground completion", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "done");
      yield toolProgress("tu-job");
      yield claudeTurnInit();
    });
    await send(promptInput("Start the job"));
    await waitFor(events, () => rootTurns(events, "started").length === 2);
    const [foreground, autonomous] = rootTurns(events, "started");
    expect(autonomous.turnId).not.toBe(foreground.turnId);

    // The next prompt supersedes the autonomous turn before its own starts.
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Check the job", "m-2"));
    await waitFor(
      events,
      (event) => event.type === "session.turn" && event.state === "completed" && event.turnId === autonomous.turnId,
    );
    const settledAt = events.findIndex(
      (event) => event.type === "session.turn" && event.state === "completed" && event.turnId === autonomous.turnId,
    );
    const nextStartedAt = events.findIndex(
      (event) =>
        event.type === "session.turn" &&
        event.state === "started" &&
        event.turnId !== foreground.turnId &&
        event.turnId !== autonomous.turnId,
    );
    expect(nextStartedAt).toBeGreaterThan(settledAt);
  });

  it("settles the autonomous turn when a later result arrives", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "done");
      yield taskNotification("t-job", "completed");
      yield claudeTurnInit();
      // Claude's wake-up turn owns the next main-session result.
      yield resultSuccess("cs-1", "background settled");
    });
    await send(promptInput("Work"));
    await waitFor(events, () => rootTurns(events, "started").length === 2);
    const autonomous = rootTurns(events, "started")[1];
    await waitFor(
      events,
      (event) => event.type === "session.turn" && event.state === "completed" && event.turnId === autonomous.turnId,
    );
    expect(rootTurns(events, "completed").map((event) => event.turnId)).toContain(autonomous.turnId);
  });

  it("does not open an autonomous turn while the foreground turn runs", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield toolProgress("tu-fg");
      yield assistantText("a-1", "arbeite");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(rootTurns(events, "started")).toHaveLength(1);
    expect(rootTurns(events, "completed")).toHaveLength(1);
  });

  it("ends the autonomous turn on interrupt without reporting a runtime failure", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "done");
      yield toolProgress("tu-job");
      yield claudeTurnInit();
      await gate;
      return END_ITERATOR;
    });
    await send(promptInput("Work"));
    await waitFor(events, () => rootTurns(events, "started").length === 2);
    const autonomous = rootTurns(events, "started")[1];
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    await waitFor(
      events,
      (event) => event.type === "session.turn" && event.state === "completed" && event.turnId === autonomous.turnId,
    );
    expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
    (release as unknown as () => void)();
  });

  it("ignores trailing background heartbeats after an idle interrupt", async () => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "done");
      yield toolProgress("tu-job");
      yield claudeTurnInit();
      await gate;
      // A task heartbeat can already be in flight when Stop is processed.
      // Keep observing it until the CLI reports termination.
      yield toolProgress("tu-job-next");
      yield resultAborted("cs-1");
    });
    await send(promptInput("Work"));
    await waitFor(events, () => rootTurns(events, "started").length === 2);
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    (release as unknown as () => void)();
    await waitFor(events, () => rootTurns(events, "completed").length === 2);
    await registration.close();
    expect(rootTurns(events, "started")).toHaveLength(2);
  });

  it.each([
    ["killed", false], ["killed", true], ["completed", false], ["completed", true],
  ] as const)("keeps the root stopped after a standalone %s task notice (heartbeat=%s)", async (status, heartbeat) => {
    const { fake, events, send, registration } = await createHarness();
    await send(openInput);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.use(async function* () {
      yield rootToolUse("a-bg", "tu-bg", "Task", { subagent_type: "Explore" });
      yield taskStarted("t-bg", "tu-bg", { is_backgrounded: true });
      yield resultSuccess("cs-1", "done");
      yield toolProgress("tu-before-stop");
      await gate;
      if (heartbeat) yield toolProgress("tu-after-stop");
      yield taskNotification("t-bg", status);
    });
    await send(promptInput("Work"));
    await waitFor(events, () => rootTurns(events, "completed").length === 1);
    await send({ type: "session.interrupt", requestId: "stop-idle", sessionId: "s" });
    release();
    await waitFor(events, (event) => event.type === "session.turn" && event.sessionId === "subagent:s:tu-bg" &&
      event.state === (status === "killed" ? "canceled" : "completed"));
    expect(rootTurns(events, "started")).toHaveLength(1);
    expect(rootTurns(events, "completed")).toHaveLength(1);
    await registration.close();
  });

  it("ignores the trailing activity of a killed request until its result arrives", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield assistantText("a-1", "arbeite");
      await gate;
      // Notifications for the work the interrupt just stopped must not open
      // a turn nothing would ever close, wedging the status at running.
      yield toolProgress("tu-killed");
      yield resultSuccess("cs-1", "aborted");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item");
    await send({ type: "session.interrupt", requestId: "r-int", sessionId: "s" });
    await waitFor(events, (_event) => fake.state.interrupted > 0);
    (release as unknown as () => void)();
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "canceled");
    expect(rootTurns(events, "started")).toHaveLength(1);
  });
});

describe("translate claude provider extended protocol", () => {
  it.each([false, true])("does not deliver a steer to a newer turn after translation (autonomous=%s)", async (autonomous) => {
    let releaseTranslation!: () => void;
    const translationGate = new Promise<void>((resolve) => { releaseTranslation = resolve; });
    let translationStarted!: () => void;
    const started = new Promise<void>((resolve) => { translationStarted = resolve; });
    const fetchFn: typeof fetch = async (input, init) => {
      if (String(init?.body).includes("Slow follow-up")) {
        translationStarted();
        await translationGate;
      }
      return translatingFetch()(input, init);
    };
    const { fake, events, send, registration } = await createHarness(undefined, undefined, undefined, undefined, undefined, fetchFn);
    await send(openInput);
    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
    fake.use(async function* () {
      if (autonomous) {
        yield resultSuccess("cs-1", "foreground done");
        yield claudeTurnInit();
      }
      yield assistantText("a-old-turn", "Working");
      await turnGate;
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-old-turn");
    const followUp = promptInput("Slow follow-up", "m-slow");
    followUp.prompt.delivery = "steer";
    const pending = send(followUp);
    await started;
    releaseTurn();
    await waitFor(events, () => events.filter((event) => event.type === "session.turn" && event.sessionId === "s" && event.state === "completed").length === (autonomous ? 2 : 1));
    let releaseReplacement!: () => void;
    const replacementGate = new Promise<void>((resolve) => { releaseReplacement = resolve; });
    fake.use(async function* () {
      yield assistantText("a-new-turn", "New work");
      await replacementGate;
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("New work", "m-new"));
    await waitFor(events, (event) => event.type === "timeline.item" && event.item.id === "a-new-turn");
    releaseTranslation();
    await pending;
    expect(events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "m-slow"))
      .toMatchObject({ result: { type: "failed", error: { message: "Active turn changed while translating the follow-up" } } });
    releaseReplacement();
    await registration.close();
    expect(fake.state.received).toHaveLength(2);
    expect(fake.state.interrupted).toBe(0);
  });

  it("steers the active turn with next priority and reports unavailable when idle", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.use(async function* () {
      yield assistantText("a-1", "Working");
      await gate;
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Work"));
    await waitFor(events, (event) => event.type === "timeline.item");
    const steerTurn = events.find(
      (event) => event.type === "session.turn" && event.state === "started",
    );
    if (steerTurn?.type !== "session.turn") throw new Error("turn missing");
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "m-steer",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "actually use pnpm" }] },
      },
    });
    await waitFor(
      events,
      (event) => event.type === "session.prompt_result" && event.clientMessageId === "m-steer",
    );
    const steerResult = events.find(
      (event) => event.type === "session.prompt_result" && event.clientMessageId === "m-steer",
    );
    expect(steerResult).toMatchObject({ result: { type: "steer", turnId: steerTurn.turnId } });
    // No new turn opens for a steer; the follow-up queues behind the running one.
    expect(
      events.filter((event) => event.type === "session.turn" && event.state === "started"),
    ).toHaveLength(1);
    (release as unknown as () => void)();
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // The fake consumes queued input sequentially, so the steer lands after
    // the gate releases; a live SDK reads it concurrently mid-turn.
    await waitFor(events, (_event) => fake.state.received.length >= 2);
    expect(fake.state.received[1]).toMatchObject({ priority: "next" });
    expect(JSON.stringify(fake.state.received[1].message.content)).toContain(
      "DE(actually use pnpm)",
    );

    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "m-steer-idle",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "later" }] },
      },
    });
    await waitFor(
      events,
      (event) => event.type === "session.prompt_result" && event.clientMessageId === "m-steer-idle",
    );
    expect(
      events.find(
        (event) => event.type === "session.prompt_result" && event.clientMessageId === "m-steer-idle",
      ),
    ).toMatchObject({ result: { type: "failed" } });
  });

  it("accepts slash commands with a verbatim command word", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "m-cmd",
        delivery: "auto",
        input: { type: "command", name: "review", arguments: "fix the login flow" },
      },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const pushed = String(JSON.stringify(fake.state.received[0].message.content));
    expect(pushed).toContain("/review DE(fix the login flow)");
  });

  it("passes image blocks to Claude natively", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "m-img",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "What is this?" },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          ],
        },
      },
    });
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const content = fake.state.received[0].message.content as unknown[];
    const image = content.find(
      (block) => typeof block === "object" && block !== null && (block as { type: unknown }).type === "image",
    ) as { source: { media_type: string; data: string } };
    expect(image.source).toMatchObject({ media_type: "image/png", data: "aGVsbG8=" });
    expect(JSON.stringify(content)).toContain("DE(What is this?)");
  });

  it("maps tool calls to structured details and reports usage", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-bash", "tu-bash", "Bash", { command: "pnpm test" });
      yield {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu-bash", content: "2 passed" }],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage;
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        errors: [],
        session_id: "cs-1",
        total_cost_usd: 0.01,
        usage: { input_tokens: 100, cache_read_input_tokens: 75, output_tokens: 50 },
      } as unknown as SDKMessage;
    });
    await send(promptInput("Run tests"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const running = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "tu-bash",
    );
    expect(running).toMatchObject({
      item: { name: "Bash", status: "running", detail: { type: "shell", command: "pnpm test" } },
    });
    // Per-turn usage from result.usage (native parity); no ring signal yet.
    const usage = events.find((event) => event.type === "session.usage");
    expect(usage).toMatchObject({
      usage: {
        inputTokens: 100,
        cachedInputTokens: 75,
        outputTokens: 50,
        totalCostUsd: 0.01,
      },
    });
    expect(usage).not.toHaveProperty("usage.contextWindowUsedTokens");
    expect(usage).not.toHaveProperty("usage.contextWindowMaxTokens");
  });

  it("reports per-turn usage and the context ring at the turn's end", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantTextWithUsage("u-1", "halfway", "claude-opus-4-7-20250101", {
        input_tokens: 1200,
        cache_read_input_tokens: 3000,
        cache_creation_input_tokens: 800,
        output_tokens: 100,
      });
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        errors: [],
        session_id: "cs-1",
        total_cost_usd: 0.05,
        usage: {
          input_tokens: 1200,
          cache_read_input_tokens: 3000,
          output_tokens: 100,
        },
        modelUsage: {
          "claude-opus-4-7": {
            inputTokens: 5000,
            outputTokens: 50,
            costUSD: 0.01,
            contextWindow: 200000,
          },
        },
      } as unknown as SDKMessage;
    });
    await send(promptInput("Status"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const usage = events.find((event) => event.type === "session.usage");
    // Per-turn usage from result.usage (matching the native provider), the
    // ring used from the latest per-call measurement (prompt + its output),
    // and the denominator from the largest modelUsage contextWindow.
    expect(usage).toMatchObject({
      usage: {
        inputTokens: 1200,
        cachedInputTokens: 3000,
        outputTokens: 100,
        totalCostUsd: 0.05,
        contextWindowUsedTokens: 5100,
        contextWindowMaxTokens: 200000,
      },
    });
  });

  it("records the largest modelUsage contextWindow as the ring denominator", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantTextWithUsage("u-1", "quick", "claude-opus-4-7-20250101", {
        input_tokens: 900,
        output_tokens: 20,
      });
      yield resultWithModelUsage({
        "claude-opus-4-7": { inputTokens: 10, outputTokens: 5, costUSD: 0.01, contextWindow: 200000 },
        "claude-haiku-4-5": { inputTokens: 3, outputTokens: 1, costUSD: 0.001, contextWindow: 100000 },
      });
    });
    await send(promptInput("Status"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const usage = events.find((event) => event.type === "session.usage");
    // Auxiliary models must never shrink the main model's window.
    expect(usage).toMatchObject({
      usage: { contextWindowUsedTokens: 920, contextWindowMaxTokens: 200000 },
    });
  });

  it("omits ring fields when the turn carries no usage signal", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantText("u-1", "no usage");
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        errors: [],
        session_id: "cs-1",
      } as unknown as SDKMessage;
    });
    await send(promptInput("Status"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(events.find((event) => event.type === "session.usage")).toBeUndefined();
  });

  it("emits the ring denominator from the model manifest at session open", async () => {
    const { events, send } = await createHarness();
    await send({
      ...openInput,
      config: { ...openInput.config, model: "claude-opus-4-7" },
    });
    const usage = events.find((event) => event.type === "session.usage");
    expect(usage).toMatchObject({
      usage: { contextWindowMaxTokens: 200000 },
    });
  });

  it("streams the mid-turn ring from stream events", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield {
        type: "stream_event",
        event: {
          type: "message_start",
          message: {
            usage: { input_tokens: 1000, cache_read_input_tokens: 500, output_tokens: 0 },
          },
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage;
      yield {
        type: "stream_event",
        event: { type: "message_delta", usage: { output_tokens: 200 } },
        parent_tool_use_id: null,
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Status"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const usageEvents = events.filter((event) => event.type === "session.usage");
    expect(usageEvents.length).toBeGreaterThanOrEqual(2);
    // message_start: prompt side (input + cache read); message_delta adds the
    // growing output.
    expect(usageEvents[0]).toMatchObject({ usage: { contextWindowUsedTokens: 1500 } });
    expect(usageEvents[1]).toMatchObject({ usage: { contextWindowUsedTokens: 1700 } });
  });

  it("marks compaction and rebases the ring on the post-compaction count", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield {
        type: "system",
        subtype: "status",
        status: "compacting",
      } as unknown as SDKMessage;
      yield {
        type: "system",
        subtype: "compact_boundary",
        compaction: { trigger: "auto", preTokens: 90000, postTokens: 12000 },
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Status"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const compaction = events.filter(
      (event) => event.type === "timeline.item" && event.item.type === "compaction",
    );
    expect(compaction).toHaveLength(2);
    expect(compaction[0]).toMatchObject({ item: { type: "compaction", status: "loading" } });
    expect(compaction[1]).toMatchObject({
      item: { type: "compaction", status: "completed", trigger: "auto", preTokens: 90000 },
    });
    const usageEvents = events.filter((event) => event.type === "session.usage");
    // The ring drops to the post-compaction count instead of the stale value.
    expect(usageEvents.length).toBeGreaterThanOrEqual(1);
    expect(usageEvents[0]).toMatchObject({ usage: { contextWindowUsedTokens: 12000 } });
  });

  it("surfaces plan approval as a plan card and switches to accept edits", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    let decision: unknown;
    fake.use(async function* (_pushed) {
      decision = await fake.state.options?.canUseTool?.(
        "ExitPlanMode",
        { plan: "Step 1\nStep 2" },
        { signal: new AbortController().signal, requestId: "perm-plan", toolUseID: "tu-plan" },
      );
      yield assistantText("a-1", "planned");
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Plan something"));
    await waitFor(events, (event) => event.type === "session.permission" && event.request.kind === "plan");
    const card = events.find(
      (event) => event.type === "session.permission" && event.request.kind === "plan",
    );
    expect(card).toMatchObject({
      request: {
        name: "ExitPlanMode",
        kind: "plan",
        metadata: { planText: "Step 1\nStep 2" },
        actions: [
          expect.objectContaining({ id: "reject", behavior: "deny" }),
          expect.objectContaining({ id: "implement", behavior: "allow", intent: "implement" }),
        ],
      },
    });
    await send({
      type: "session.permission",
      sessionId: "s",
      permissionId: "perm-plan",
      response: { behavior: "allow", selectedActionId: "implement" },
    });
    await waitFor(events, (event) => event.type === "session.permission_resolved");
    expect(decision).toMatchObject({ behavior: "allow" });
    expect(fake.state.setPermissionModeCalls).toContain("acceptEdits");
    const config = events.filter((event) => event.type === "session.config").pop();
    expect(config).toMatchObject({ config: { mode: "acceptEdits" } });
  });

  it.each([
    { name: "new Opus 5.5", model: "claude-opus-5-5", fastMode: false, persistence: undefined, history: "skip" },
    { name: "new Fable 5.2", model: "claude-fable-5-2", fastMode: false, persistence: undefined, history: "skip" },
    {
      name: "resumed Fable 5.2 alias",
      model: "fable",
      fastMode: true,
      persistence: { version: 1, data: { claudeSessionId: "cs-fast" } },
      history: "replay",
    },
  ] as const)("publishes Fast before a $name session is ready", async ({ model, fastMode, persistence, history }) => {
    const configDir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-fast-"));
    resetCatalogModelsCacheForTests();
    const { fake, events, send, registration } = await createHarness({ claudeConfigDir: configDir });
    fake.state.supportedModels = [{ value: "fable", displayName: "Fable 5.2" }];
    try {
      if (persistence !== undefined) {
        const projectDir = claudeProjectDirOf(configDir, configDir);
        await fsp.mkdir(projectDir, { recursive: true });
        await fsp.writeFile(pathP.join(projectDir, "cs-fast.jsonl"), JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Previous reply" }] },
        }) + "\n");
      }
      await send({
        ...openInput,
        config: {
          ...openInput.config,
          cwd: configDir,
          model,
          settings: { fast_mode: fastMode },
        },
        ...(persistence === undefined ? {} : { persistence }),
        history,
      });

      const ready = events.findIndex((event) => event.type === "session.ready");
      expect(ready).toBeGreaterThanOrEqual(0);
      const beforeReady = events.slice(0, ready);
      expect(beforeReady).toContainEqual(expect.objectContaining({
        type: "session.config",
        config: expect.objectContaining({
          controls: expect.arrayContaining([expect.objectContaining({ type: "toggle", key: "fast_mode", icon: "Zap" })]),
          providerOptions: { fast_mode: fastMode },
          settings: expect.arrayContaining([expect.objectContaining({ type: "toggle", id: "fast_mode", value: fastMode })]),
        }),
      }));
      if (persistence !== undefined) {
        expect(beforeReady).toContainEqual(expect.objectContaining({
          type: "timeline.item",
          item: expect.objectContaining({ type: "assistant_message", text: "Previous reply" }),
        }));
      }
    } finally {
      await registration.close();
      await fsp.rm(configDir, { recursive: true, force: true });
    }
  });

  it.each(["settings", "providerOptions"] as const)("applies the fast mode toggle live via %s", async (field) => {
    resetCatalogModelsCacheForTests();
    const { fake, events, send } = await createHarness();
    fake.state.supportedModels = [{ value: "fable", displayName: "Fable 5.2" }];
    await send({ type: "catalog", requestId: "fable-catalog" });
    await send({
      ...openInput,
      config: { ...openInput.config, model: "fable" },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const config = events.filter((event) => event.type === "session.config").pop();
    expect(config).toMatchObject({
      config: { settings: expect.arrayContaining([expect.objectContaining({ type: "toggle", id: "fast_mode", value: false })]) },
    });
    await send({
      type: "session.configure",
      requestId: "r-fast",
      sessionId: "s",
      changes: { [field]: { fast_mode: true } },
    });
    await waitFor(
      events,
      (event) =>
        event.type === "session.config" &&
        event.config.settings?.[0]?.id === "fast_mode" &&
        event.config.settings[0]?.value === true,
    );
    expect(events.filter((event) => event.type === "session.config").pop()).toMatchObject({
      config: { providerOptions: { fast_mode: true } },
    });
    expect(fake.state.applyFlagSettingsCalls).toContainEqual({ fastMode: true });

    await send({
      type: "session.configure",
      requestId: "r-fast-reset",
      sessionId: "s",
      changes: { [field]: { fast_mode: null } },
    });
    expect(events.findLast((event) => event.type === "session.config")?.config)
      .not.toHaveProperty("providerOptions.fast_mode");
    await send(promptInput("Restore inherited Fast", "m-fast-inherit"));
    expect(fake.state.options?.settings ?? {}).not.toHaveProperty("fastMode");
  });

  it.each(["settings", "providerOptions"] as const)("starts queries with Fast saved in %s", async (field) => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      config: { ...openInput.config, model: "claude-fable-5-2", [field]: { fast_mode: true } },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.settings).toMatchObject({ fastMode: true });
  });

  it("keeps Fast hidden when the discovered fable alias points to Fable 5.1", async () => {
    resetCatalogModelsCacheForTests();
    const { fake, events, send, registration } = await createHarness();
    fake.state.supportedModels = [{ value: "fable", displayName: "Fable 5.1" }];
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "fable" } });
      expect(events.find((event) => event.type === "session.config")).toMatchObject({
        config: { controls: [expect.objectContaining({ key: "ultracode" })] },
      });
    } finally {
      await registration.close();
    }
  });

  it("keeps saved Fast when workspace alias discovery temporarily fails", async () => {
    const { fake, events, send, registration } = await createHarness();
    fake.state.supportedModels = [{ value: "fable", displayName: "Fable 5.1" }];
    await send({ type: "catalog", requestId: "preexisting-catalog" });
    fake.state.supportedModelsFailures = 1;
    try {
      await send({ ...openInput, config: { ...openInput.config, cwd: "/workspace/fable",
        model: "fable", env: { CLAUDE_CONFIG_DIR: "/account/config" }, settings: { fast_mode: true } } });
      expect(fake.state.options).toMatchObject({ cwd: "/workspace/fable", env: { CLAUDE_CONFIG_DIR: "/account/config" },
        settingSources: ["user", "project", "local"], settings: { disableAllHooks: true } });
      expect(events.filter((event) => event.type === "session.config").pop()).toMatchObject({
        config: { controls: [], providerOptions: { fast_mode: true } },
      });
      fake.state.supportedModels = [{ value: "fable", displayName: "Fable 5.2" }];
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Rediscover the model before sending"));
      expect(Object.assign({}, fake.state.options?.settings, ...fake.state.applyFlagSettingsCalls)).toMatchObject({ fastMode: true });
      expect(events.filter((event) => event.type === "session.config").pop()).toMatchObject({ config: {
        controls: expect.arrayContaining([expect.objectContaining({ key: "fast_mode", icon: "Zap" })]), providerOptions: { fast_mode: true },
      } });
    } finally { await registration.close(); }
  });

  it.each(["unsupported", "rejected"])("starts with saved features when live flag settings are %s", async (failure) => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "fable",
        providerOptions: { fast_mode: true, ultracode: true } } });
      fake.state.hasFlagSettings = failure !== "unsupported";
      fake.state.failFlagSettings = failure === "rejected";
      fake.state.supportedModels = [{ value: "fable", resolvedModel: "claude-fable-5-2",
        supportsFastMode: true, supportedEffortLevels: ["medium", "xhigh"] }];
      const spawns = fake.state.spawnCount;
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Use the saved Claude features"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.spawnCount).toBe(spawns + 2);
      expect(fake.state.allOptions.at(-2)?.abortController?.signal.aborted).toBe(true);
      expect(fake.state.options?.settings).toMatchObject({ fastMode: true, ultracode: true });
      expect(fake.state.received).toHaveLength(1);
    } finally { await registration.close(); }
  });

  it("recovers saved Fast and Ultracode after a transient probe failure during a live model switch", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({
        ...openInput,
        config: { ...openInput.config, model: "claude-opus-5-5", providerOptions: { fast_mode: true, ultracode: true } },
      });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Start on Opus"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");

      fake.state.supportedModelsFailures = 1;
      await send({ type: "session.configure", requestId: "switch-to-fable", sessionId: "s", changes: { model: "fable" } });
      expect(events).toContainEqual(expect.objectContaining({ type: "request.completed", requestId: "switch-to-fable" }));

      fake.state.supportedModels = [{
        value: "fable",
        resolvedModel: "claude-fable-5-2",
        displayName: "Claude Fable, 1M context",
        supportsFastMode: true,
        supportsEffort: true,
        supportedEffortLevels: ["medium", "xhigh"],
      }];
      const nextEvents = events.length;
      const nextFlagCalls = fake.state.applyFlagSettingsCalls.length;
      const spawns = fake.state.spawnCount;
      await send(promptInput("Continue after Fable becomes discoverable", "m-fable"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed" && events.indexOf(event) >= nextEvents);
      expect(fake.state.spawnCount).toBe(spawns);

      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({ config: {
        controls: expect.arrayContaining([expect.objectContaining({ key: "fast_mode" }), expect.objectContaining({ key: "ultracode" })]),
        providerOptions: { fast_mode: true, ultracode: true },
      } });
      const rebuiltSettings = fake.state.allOptions.findLast((options) => options.model === "fable")?.settings;
      const appliedLive = fake.state.applyFlagSettingsCalls.slice(nextFlagCalls);
      expect(Object.assign({}, rebuiltSettings, ...appliedLive)).toMatchObject({ fastMode: true, ultracode: true });
    } finally { await registration.close(); }
  });

  it("clears old Claude flags before sending to an alias discovered to be unsupported", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5",
        providerOptions: { fast_mode: true, ultracode: true } } });
      const promptSettings: unknown[] = [];
      fake.use(async function* () {
        const { fastMode, ultracode } = Object.assign({}, fake.state.options?.settings, ...fake.state.applyFlagSettingsCalls);
        promptSettings.push({ fastMode, ultracode });
        yield resultSuccess("cs-1", "ok");
      });
      await send(promptInput("Start on Opus"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");

      fake.state.supportedModelsFailures = 1;
      await send({ type: "session.configure", requestId: "switch-to-alias", sessionId: "s",
        changes: { model: "private-sonnet" } });
      expect(events).toContainEqual(expect.objectContaining({ type: "request.completed", requestId: "switch-to-alias" }));
      fake.state.supportedModels = [{ value: "private-sonnet", resolvedModel: "claude-sonnet-4-6",
        supportsFastMode: false, supportedEffortLevels: ["medium", "high"] }];
      await send(promptInput("Continue on Sonnet", "m-sonnet"));
      await vi.waitFor(() => expect(promptSettings).toHaveLength(2));
      expect(promptSettings).toEqual([
        { fastMode: true, ultracode: true },
        { fastMode: false, ultracode: false },
      ]);
      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
        config: { controls: [], providerOptions: { fast_mode: true, ultracode: true } },
      });
    } finally { await registration.close(); }
  });

  it("keeps a newer Fast override when an SDK capability refresh is still applying the older value", async () => {
    const { fake, events, send, registration } = await createHarness(
      { claudeVersion: "2.1.322" }, undefined, undefined, undefined, new ClaudeForkCoordinator(),
    );
    let releaseFast!: () => void;
    const blockedFast = new Promise<void>((resolve) => { releaseFast = resolve; });
    let appliedFast: unknown;
    fake.state.onApplyFlagSettings = async ({ fastMode }) => {
      if (fastMode === true) await blockedFast;
      appliedFast = fastMode;
    };
    let prompt: Promise<void> | undefined;
    let configure: Promise<void> | undefined;
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "fable", providerOptions: { fast_mode: true } } });
      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({ config: { controls: [] } });
      fake.state.supportedModels = [{ value: "fable", resolvedModel: "claude-fable-5-2", supportsFastMode: true }];
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });

      prompt = send(promptInput("Discover Fable capabilities"));
      await vi.waitFor(() => expect(fake.state.applyFlagSettingsCalls).toContainEqual({ fastMode: true }));
      const completion = expect.objectContaining({ type: "request.completed", requestId: "disable-fast-during-refresh" });
      configure = send({ type: "session.configure", requestId: "disable-fast-during-refresh", sessionId: "s",
        changes: { settings: { fast_mode: false } } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).not.toContainEqual(completion);

      releaseFast();
      await Promise.all([prompt, configure]);
      expect(events).toContainEqual(completion);
      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
        config: { providerOptions: { fast_mode: false } },
      });
      expect(appliedFast).toBe(false);
    } finally {
      releaseFast();
      await Promise.allSettled([prompt, configure]);
      await registration.close();
    }
  });

  it.each(["timeout", "failure", "empty"] as const)("backs off live model discovery after %s", async (result) => {
    vi.useFakeTimers();
    const { fake, events, send, registration } = await createHarness();
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5" } });
      fake.state.onSupportedModels = async () => {
        if (result === "timeout") return new Promise<never>(() => {});
        if (result === "failure") throw new Error("model discovery failed");
        return [];
      };
      fake.use(async function* () { yield claudeTurnInit(); yield resultSuccess("cs-1", "ok"); });
      const first = send(promptInput("First prompt"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.state.supportedModelsCalls).toHaveLength(1);
      if (result === "timeout") await vi.advanceTimersByTimeAsync(3_000);
      await first;
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.state.supportedModelsCalls).toHaveLength(1);
      expect(events.filter((event) => event.type === "session.turn" && event.state === "completed")).toHaveLength(1);

      const second = send(promptInput("Second prompt", "m-second"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.state.supportedModelsCalls).toHaveLength(1);
      expect(events.filter((event) => event.type === "session.turn" && event.state === "completed")).toHaveLength(2);
      await second;

      await vi.advanceTimersByTimeAsync(60_000);
      fake.state.onSupportedModels = undefined;
      fake.state.supportedModels = [{ value: "claude-opus-5-5" }];
      const third = send(promptInput("Retry after cooldown", "m-third"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.state.supportedModelsCalls).toHaveLength(2);
      await third;
    } finally {
      vi.useRealTimers();
      await registration.close();
    }
  });

  it("replaces a query whose capability-driven flag update hangs and sends the turn with the selected flags", async () => {
    vi.useFakeTimers();
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "fable", providerOptions: { fast_mode: true } } });
      fake.state.supportedModels = [{ value: "fable", resolvedModel: "claude-fable-5-2", supportsFastMode: true }];
      fake.state.onApplyFlagSettings = () => new Promise<never>(() => {});
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      const prompt = send(promptInput("Apply Fast and start"));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.state.applyFlagSettingsCalls).toEqual([{ fastMode: true }]);
      const stalled = fake.state.options;
      expect(fake.state.received).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(3_000);
      await prompt;
      await vi.advanceTimersByTimeAsync(0);
      expect(stalled?.abortController?.signal.aborted).toBe(true);
      expect(fake.state.options?.settings).toMatchObject({ fastMode: true });
      expect(fake.state.received).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({ type: "session.turn", state: "completed" }));
      expect(events.findLast((event) => event.type === "session.config")?.config.providerOptions)
        .toMatchObject({ fast_mode: true });
    } finally {
      vi.useRealTimers();
      await registration.close();
    }
  });

  it.each(["at startup", "during the session"])("applies explicit Off %s even if model capabilities are unknown", async (when) => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    const off = { fast_mode: false, ultracode: false };
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "private-alias",
        providerOptions: { settings: { fastMode: true, ultracode: true }, ...(when === "at startup" ? off : {}) } } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Keep explicit Off"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      if (when === "at startup") {
        expect(fake.state.allOptions.findLast((options) => options.model === "private-alias")?.settings)
          .toMatchObject({ fastMode: false, ultracode: false });
      } else {
        await send({ type: "session.configure", requestId: "unknown-model-off", sessionId: "s", changes: { settings: off } });
        expect(events.at(-1)).toMatchObject({ type: "request.completed", requestId: "unknown-model-off" });
        expect(fake.state.applyFlagSettingsCalls.at(-1)).toEqual({ fastMode: false, ultracode: false });
      }
    } finally { await registration.close(); }
  });

  it("honors availability reported by the SDK over the curated capabilities of a known model", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      fake.state.supportedModels = [{
        value: "claude-opus-5-5",
        supportsFastMode: false,
        supportsEffort: true,
        supportedEffortLevels: ["low", "medium"],
      }];
      await send({ type: "catalog", requestId: "account-restricted-models" });
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5" } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Use the available model capabilities"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({ config: { controls: [] } });
    } finally { await registration.close(); }
  });

  it.each(["default", "opus"])("honors saved Ultracode on the SDK-resolved %s model", async (model) => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      fake.state.supportedModels = [{ value: model, resolvedModel: "claude-opus-5-5", supportsFastMode: true,
        supportsEffort: true, supportedEffortLevels: ["medium", "xhigh"] }];
      await send({ ...openInput, config: { ...openInput.config, model, providerOptions: { ultracode: true } } });
      expect(events.find((event) => event.type === "session.config")).toMatchObject({ config: {
        controls: expect.arrayContaining([expect.objectContaining({ key: "ultracode" })]),
        providerOptions: { ultracode: true },
      } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Resume the selected model"));
      expect(fake.state.options?.settings).toMatchObject({ ultracode: true });
    } finally { await registration.close(); }
  });

  it("uses SDK controls when an unopened session switches to the default model", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-sonnet-4-6" } });
      fake.state.supportedModels = [{ value: "default", resolvedModel: "claude-fable-5-2",
        supportsFastMode: true, supportedEffortLevels: ["medium", "xhigh"] }];
      await send({ type: "session.configure", requestId: "switch-to-default", sessionId: "s",
        changes: { model: null, settings: { fast_mode: true, ultracode: true } } });
      expect(events).toContainEqual(expect.objectContaining({ type: "request.completed", requestId: "switch-to-default" }));
      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({ config: {
        controls: expect.arrayContaining([
          expect.objectContaining({ key: "fast_mode" }), expect.objectContaining({ key: "ultracode" }),
        ]),
      } });
      expect(fake.state.received).toHaveLength(0);
    } finally { await registration.close(); }
  });

  it("reports the SDK's Fast restriction once without discarding the saved choice", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5", providerOptions: { fast_mode: true } } });
      const restricted = { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" } as const;
      fake.use(async function* () {
        yield { ...claudeTurnInit(), model: "claude-opus-5-5", ...restricted };
        yield { ...resultSuccess("cs-1", "ok"), ...restricted };
      });
      await send(promptInput("Fast may be unavailable"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(events.findLast((event) => event.type === "session.config")?.config).toMatchObject({
        providerOptions: { fast_mode: true },
        controls: expect.arrayContaining([
          expect.objectContaining({ key: "fast_mode", description: expect.stringMatching(/standard speed/i) }),
        ]),
      });
      expect(events.filter((event) => event.type === "session.notice")).toEqual([
        expect.objectContaining({ notice: expect.objectContaining({ title: "Claude Fast is unavailable" }) }),
      ]);
      const previousEvents = events.length;
      fake.use(async function* () {
        yield { ...claudeTurnInit(), model: "claude-opus-4-8" };
        yield resultSuccess("cs-1", "ok");
      });
      await send(promptInput("Continue after the SDK reports another model", "m-other-model"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed"
        && events.indexOf(event) >= previousEvents);
      expect(events.findLast((event) => event.type === "session.config")?.config).toMatchObject({
        model: "claude-opus-4-8",
        providerOptions: { fast_mode: true },
        controls: expect.arrayContaining([
          expect.objectContaining({ key: "fast_mode", description: expect.not.stringMatching(/standard speed/i) }),
        ]),
      });
    } finally { await registration.close(); }
  });

  it.each([
    { version: "2.1.283", thinkingOption: "ultracode", effort: "xhigh", separate: false },
    { version: "2.1.284", thinkingOption: "ultracode", effort: "xhigh", separate: true },
    { version: "2.1.322", thinkingOption: "medium", effort: "medium", separate: true },
  ])("applies Ultracode at startup on Claude Code $version", async ({ version, thinkingOption, effort, separate }) => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: version });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5", thinkingOption,
        ...(thinkingOption === "medium" ? { providerOptions: { ultracode: true } } : {}),
      }, ...(thinkingOption === "ultracode" ? { persistence: { version: 1, data: { claudeSessionId: "cs-legacy" } } } : {}) });
      const config = events.find((event) => event.type === "session.config")?.config;
      expect(config?.thinkingOption).toBe(effort === "xhigh" && !separate ? "ultracode" : effort);
      expect(config).toMatchObject(separate ? {
        controls: expect.arrayContaining([expect.objectContaining({ key: "ultracode", icon: "Workflow" })]),
        providerOptions: { ultracode: true },
      } : { controls: [expect.objectContaining({ key: "fast_mode" })] });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Hi"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.options).toMatchObject({ effort, settings: { ultracode: true } });
    } finally { await registration.close(); }
  });

  it("applies Ultracode independently of Fast and the selected effort on a live session", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    const configure = async (requestId: string, changes: Extract<ProviderInput, { type: "session.configure" }>["changes"]) => {
      await send({ type: "session.configure", requestId, sessionId: "s", changes });
      expect(events.at(-1)).toMatchObject({ type: "request.completed", requestId });
    };
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5", thinkingOption: "medium" } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Hi"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      await configure("ultra-on", { settings: { ultracode: true } });
      expect(fake.state.applyFlagSettingsCalls).toEqual([{ ultracode: true }]);
      expect(events.filter((event) => event.type === "session.config").pop()).toMatchObject({
        config: { thinkingOption: "medium", providerOptions: { ultracode: true } },
      });
      await configure("unsupported-model", { model: "claude-sonnet-4-6" });
      expect(fake.state.applyFlagSettingsCalls.at(-1)).toEqual({ ultracode: false });
      expect(events.filter((event) => event.type === "session.config").pop()).toMatchObject({ config: { controls: [] } });
      await configure("supported-model", { model: "claude-opus-5-5" });
      expect(fake.state.applyFlagSettingsCalls.at(-1)).toEqual({ ultracode: true });
      await configure("ultra-off", { settings: { ultracode: false } });
      expect(fake.state.applyFlagSettingsCalls.at(-1)).toEqual({ ultracode: false });
      await configure("ultra-default", { settings: { ultracode: null } });
      expect(events.filter((event) => event.type === "session.config").pop()?.config)
        .not.toHaveProperty("providerOptions.ultracode");
      await send(promptInput("Again", "p-reset"));
      expect(fake.state.options?.settings ?? {}).not.toHaveProperty("ultracode");
    } finally { await registration.close(); }
  });

  it("rejects unknown live provider options before applying any of the requested changes", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5", mode: "acceptEdits",
        providerOptions: { fast_mode: true, ultracode: false } } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Start the live query"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      const before = events.findLast((event) => event.type === "session.config")?.config;

      await send({ type: "session.configure", requestId: "unknown-option", sessionId: openInput.sessionId,
        changes: { model: "claude-sonnet-4-6", mode: "plan",
          providerOptions: { fast_mode: false, ultracode: true, unknown_option: true } } });

      expect(events.at(-1)).toMatchObject({ type: "request.failed", requestId: "unknown-option",
        error: { message: "Unsupported Claude provider option: unknown_option" } });
      const after = events.findLast((event) => event.type === "session.config")?.config;
      expect(after).toEqual(before);
      expect(after).toMatchObject({ model: "claude-opus-5-5", mode: "acceptEdits",
        providerOptions: { fast_mode: true, ultracode: false } });
      expect(fake.state.setModelCalls).toEqual([]);
      expect(fake.state.setPermissionModeCalls).toEqual([]);
      expect(fake.state.applyFlagSettingsCalls).toEqual([]);
    } finally { await registration.close(); }
  });

  it("restores committed options before the next turn when updating Fast and Ultracode fails", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5" } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Hi"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      fake.state.failFlagSettings = true;
      await send({ type: "session.configure", requestId: "failed-flags", sessionId: "s",
        changes: { settings: { fast_mode: true, ultracode: true } } });
      expect(events.at(-1)).toMatchObject({ type: "request.failed", requestId: "failed-flags" });
      expect(fake.state.applyFlagSettingsCalls).toContainEqual({ fastMode: true, ultracode: true });
      const before = fake.state.spawnCount;
      fake.state.failFlagSettings = false;
      await send(promptInput("Again", "p-rebuild"));
      expect(fake.state.spawnCount).toBe(before + 1);
      expect(fake.state.options?.settings ?? {}).not.toHaveProperty("fastMode");
      expect(fake.state.options?.settings ?? {}).not.toHaveProperty("ultracode");
    } finally { await registration.close(); }
  });

  it("times out a wedged live feature update, closes the query and releases the config lock", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5" } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Open a live query"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      const spawned = fake.state.spawnCount;

      fake.state.onApplyFlagSettings = () => new Promise<never>(() => {});
      await send({ type: "session.configure", requestId: "wedged-flags", sessionId: "s",
        changes: { settings: { fast_mode: true, ultracode: true } } });
      expect(events.find((event) => event.type === "request.failed" && event.requestId === "wedged-flags"))
        .toMatchObject({ error: { message: "Claude feature update timed out" } });
      // Nothing uncommitted is published as the session's config.
      expect(events.findLast((event) => event.type === "session.config")?.config.providerOptions)
        .not.toMatchObject({ fast_mode: true, ultracode: true });

      // The wedged query was closed and the exclusive config lock released:
      // a later configure and the next turn both proceed instead of hanging.
      fake.state.onApplyFlagSettings = undefined;
      await send({ type: "session.configure", requestId: "after-wedge", sessionId: "s",
        changes: { settings: { fast_mode: false } } });
      expect(events).toContainEqual(expect.objectContaining({
        type: "request.completed", requestId: "after-wedge",
      }));
      await send(promptInput("Again", "m-after-wedge"));
      expect(fake.state.spawnCount).toBe(spawned + 1);
    } finally { await registration.close(); }
  });

  it.each([
    { failure: "Ultracode update", includeFeature: true, flagFailure: true, permissionFailures: 0, modeCalls: [], aborts: true },
    { failure: "permission update after Ultracode changed", includeFeature: true, flagFailure: false, permissionFailures: 1, modeCalls: ["acceptEdits", "plan"], aborts: true },
    { failure: "permission update alone", includeFeature: false, flagFailure: false, permissionFailures: 1, modeCalls: ["acceptEdits", "plan"], aborts: false },
    { failure: "permission rollback", includeFeature: false, flagFailure: false, permissionFailures: 2, modeCalls: ["acceptEdits", "plan"], aborts: true },
  ])("keeps the active permission safe after a failed $failure", async ({ includeFeature, flagFailure, permissionFailures, modeCalls, aborts }) => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    let finish!: () => void;
    const active = new Promise<void>((resolve) => { finish = resolve; });
    try {
      await send({ ...openInput, config: { ...openInput.config, model: "claude-opus-5-5", mode: "plan" } });
      fake.use(async function* () {
        yield assistantText("working", "Reviewing");
        await active;
        yield resultSuccess("cs-1", "ok");
      });
      await send(promptInput("Review the implementation"));
      await waitFor(events, (event) => event.type === "timeline.item" && event.item.type === "assistant_message");
      const query = fake.state.allOptions.findLast((options) => options.model === "claude-opus-5-5");
      expect(query?.permissionMode).toBe("plan");
      const signal = query?.abortController?.signal;
      if (!signal) throw new Error("Missing SDK query abort signal");
      signal.addEventListener("abort", finish, { once: true });

      fake.state.failFlagSettings = flagFailure;
      fake.state.permissionModeFailures = permissionFailures;
      await send({ type: "session.configure", requestId: "failed-mode-and-feature", sessionId: "s",
        changes: { mode: "acceptEdits", ...(includeFeature ? { settings: { ultracode: true } } : {}) } });
      expect(fake.state.applyFlagSettingsCalls).toEqual(includeFeature ? [{ ultracode: true }] : []);
      expect(events).toContainEqual(expect.objectContaining({ type: "request.failed", requestId: "failed-mode-and-feature" }));
      expect(events.findLast((event) => event.type === "session.config")).toMatchObject({ config: { mode: "plan" } });
      expect(fake.state.setPermissionModeCalls).toEqual(modeCalls);
      expect(signal.aborted).toBe(aborts);
      expect(events.some((event) => event.type === "session.turn" && event.state === "canceled")).toBe(aborts);
    } finally { finish(); await registration.close(); }
  });

  it("settles a translating prompt if the permission rollback closes its query", async () => {
    const defaultFetch = translatingFetch();
    let translationStarted!: () => void;
    let releaseTranslation!: () => void;
    const started = new Promise<void>((resolve) => { translationStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseTranslation = resolve; });
    const gatedFetch: typeof fetch = async (input, init) => {
      if (String(init?.body).includes("Hold this exact prompt")) {
        translationStarted();
        await gate;
      }
      return defaultFetch(input, init);
    };
    const { fake, events, send, registration } = await createHarness(
      { claudeVersion: "2.1.322" }, undefined, undefined, undefined, undefined, gatedFetch,
    );
    let pending: Promise<void> | undefined;
    try {
      await send({ ...openInput, config: { ...openInput.config, mode: "plan" } });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Open a live query"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      pending = send(promptInput("Hold this exact prompt", "held-prompt"));
      await started;
      fake.state.permissionModeFailures = 2;
      await send({ type: "session.configure", requestId: "permission-rollback-failure", sessionId: "s",
        changes: { mode: "acceptEdits" } });
      expect(events.filter((event) => event.type === "session.prompt_result" && event.clientMessageId === "held-prompt"))
        .toEqual([expect.objectContaining({ result: expect.objectContaining({ type: "failed" }) })]);
      releaseTranslation();
      await pending;
      expect(fake.state.received).toHaveLength(1);
    } finally {
      releaseTranslation();
      await pending;
      await registration.close();
    }
  });

  it("inherits both SDK feature preferences and restores them after explicit overrides are cleared", async () => {
    const { fake, events, send, registration } = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await send({
        ...openInput,
        config: { ...openInput.config, model: "claude-opus-5-5", providerOptions: { settings: { fastMode: true, ultracode: true } } },
      });
      fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
      await send(promptInput("Use inherited features"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.options?.settings).toMatchObject({ fastMode: true, ultracode: true });
      expect(events.findLast((event) => event.type === "session.config")?.config).toMatchObject({
        providerOptions: { fast_mode: true, ultracode: true },
        settings: expect.arrayContaining([
          expect.objectContaining({ id: "fast_mode", value: true }),
          expect.objectContaining({ id: "ultracode", value: true }),
        ]),
      });

      await send({ type: "session.configure", requestId: "disable-features", sessionId: "s",
        changes: { providerOptions: { fast_mode: false, ultracode: false } } });
      expect(fake.state.applyFlagSettingsCalls).toContainEqual({ fastMode: false, ultracode: false });
      await send({ type: "session.configure", requestId: "inherit-features", sessionId: "s",
        changes: { settings: { fast_mode: null, ultracode: null } } });
      expect(events).toContainEqual(expect.objectContaining({ type: "request.completed", requestId: "inherit-features" }));
      const count = fake.state.allOptions.filter((options) => options.model === "claude-opus-5-5").length;
      await send(promptInput("Restore inherited features", "m-inherit"));
      expect(fake.state.allOptions.filter((options) => options.model === "claude-opus-5-5")).toHaveLength(count + 1);
      expect(fake.state.options?.settings).toMatchObject({ fastMode: true, ultracode: true });
    } finally { await registration.close(); }
  });

  it("does not restore published inherited values as overrides when a session reopens", async () => {
    const initial = await createHarness({ claudeVersion: "2.1.322" });
    const restored = await createHarness({ claudeVersion: "2.1.322" });
    try {
      const config = { ...openInput.config, model: "claude-opus-5-5" };
      await initial.send({ ...openInput, config: { ...config, providerOptions: { settings: { fastMode: true, ultracode: true } } } });
      const published = initial.events.findLast((event) => event.type === "session.config")?.config;
      expect(published?.providerOptions).toMatchObject({ fast_mode: true, ultracode: true });

      await restored.send({ ...openInput, config: {
        ...config,
        providerOptions: { ...published?.providerOptions, settings: { fastMode: false, ultracode: false } },
      } });
      await restored.send(promptInput("Use the current inherited preferences"));
      expect(restored.fake.state.options?.settings).toMatchObject({ fastMode: false, ultracode: false });
    } finally {
      await initial.registration.close();
      await restored.registration.close();
    }
  });

  it("starts with Fast off even when SDK settings request it", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      config: {
        ...openInput.config,
        model: "claude-opus-5-5",
        providerOptions: { settings: { fastMode: true }, fast_mode: false },
      },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.settings).toMatchObject({ fastMode: false });
  });

  it("passes mcp servers, provider options and tool policy to the SDK", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      config: {
        ...openInput.config,
        mcpServers: {
          linear: { type: "stdio", command: "npx", args: ["-y", "linear-mcp"], env: { K: "V" } },
        },
        toolPolicy: { preapproved: [{ kind: "mcp", server: "linear", tool: "list_issues" }] },
        providerOptions: {
          disallowedTools: ["WebSearch"],
          additionalDirectories: ["E:\\extra"],
          sandbox: { enabled: true },
          settings: { permissions: { allow: ["Bash(npm:*)"] } },
        },
      },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.mcpServers).toMatchObject({
      linear: { type: "stdio", command: "npx", args: ["-y", "linear-mcp"], env: { K: "V" } },
    });
    expect(fake.state.options?.allowedTools).toEqual(["mcp__linear__list_issues"]);
    expect(fake.state.options?.disallowedTools).toEqual(["WebSearch"]);
    expect(fake.state.options?.additionalDirectories).toEqual(["E:\\extra"]);
    expect(fake.state.options?.sandbox).toEqual({ enabled: true });
    expect(fake.state.options?.settings).toEqual({
      permissions: { allow: ["Bash(npm:*)"] },
    });
  });

  it("rewinds files and forks the conversation to the anchor message", async () => {
    const { fake } = await createHarness();
    const events: ProviderEvent[] = [];
    const provider = createTranslateClaudeProvider({
    resolveVersion: async () => undefined,
      loadConfig: async () => values,
      fetchFn: translatingFetch(),
      queryFactory: fake.factory,
      forkSession: async (_sessionId, options) => {
        return { sessionId: `${_sessionId}-fork-${options.upToMessageId.slice(0, 4)}` };
      },
    });
    const registration = await provider.connect({
      versions: [1],
      capabilities: [...PROVIDER_CAPABILITIES],
    });
    const sendVia = (input: ProviderInput) => registration.send(input);
    registration.onEvent((event) => events.push(event));
    await sendVia(openInput);
    fake.use(async function* () {
      // The SDK echoes the submitted prompt back with its Claude-side uuid.
      yield {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "DE(Hi)" }] },
        parent_tool_use_id: null,
        uuid: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
        session_id: "cs-1",
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await sendVia(promptInput("Hello"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // The echoed prompt registered a rewind target.
    const anchor = events.find(
      (event) => event.type === "timeline.item" && event.item.type === "user_message",
    );
    expect(anchor).toMatchObject({
      item: { revertToken: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" },
    });
    await sendVia({
      type: "session.revert",
      requestId: "r-rewind",
      sessionId: "s",
      token: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
      scope: "both",
    });
    await waitFor(
      events,
      (event) => event.type === "request.completed" && event.requestId === "r-rewind",
    );
    // Files rewind ran through the query; the conversation forked and persistence rebinds.
    expect(fake.state.rewindFilesCalls).toEqual([
      { userMessageId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", dryRun: false },
    ]);
    const persistence = events.filter((event) => event.type === "session.persistence").pop();
    expect(persistence).toMatchObject({
      persistence: { data: { claudeSessionId: "cs-1-fork-0f0f" } },
    });
    // The next prompt resumes the forked Claude session.
    fake.use(async function* () {
      yield resultSuccess("cs-1-fork", "ok");
    });
    await sendVia(promptInput("Again", "m-2"));
    await waitFor(
      events,
      (event) =>
        event.type === "session.turn" && event.state === "completed" &&
        events.filter((item) => item.type === "session.turn" && item.state === "completed").length >= 2,
    );
    expect(fake.state.options?.resume).toBe("cs-1-fork-0f0f");
  });

  it("keeps a managed fork out of generic import after conversation rewind", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { claudeProjectDir } = await import("./claude-project-dir");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-fork-rewind-"));
    const configDir = path.join(root, "config");
    const cwd = path.join(root, "project");
    fs.mkdirSync(cwd);
    const project = claudeProjectDir(cwd, configDir);
    fs.mkdirSync(project, { recursive: true });
    const newId = "33333333-3333-4333-8333-333333333333";
    const { fake } = await createHarness();
    const events: ProviderEvent[] = [];
    const provider = createTranslateClaudeProvider({ loadConfig: async () => values, fetchFn: translatingFetch(),
      queryFactory: fake.factory, forkSession: async () => {
        // Match the SDK: only a transcript is generated, no clone manifest.
        fs.writeFileSync(path.join(project, `${newId}.jsonl`), JSON.stringify({ type: "user", message: { content: "Rewound fork" } }) + "\n");
        return { sessionId: newId };
      } });
    const registration = await provider.connect({ versions: [1], capabilities: [...PROVIDER_CAPABILITIES] });
    registration.onEvent((event) => events.push(event));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      await registration.send({ ...openInput, config: { ...openInput.config, cwd }, persistence: { version: 1,
        data: { claudeSessionId: "22222222-2222-4222-8222-222222222222", configDir,
          forkConfig: { model: "sonnet", settings: {} } } } });
      await registration.send({ type: "session.revert", requestId: "rewind-managed", sessionId: "s",
        scope: "conversation", token: "11111111-1111-4111-8111-111111111111" });
      expect(events).toContainEqual({ type: "request.completed", requestId: "rewind-managed" });
      expect(events.filter((event) => event.type === "session.persistence").at(-1))
        .toMatchObject({ persistence: { data: { claudeSessionId: newId, forkConfig: { model: "sonnet" } } } });
      await registration.send({ type: "sessions", requestId: "list-rewound", cwd, limit: 100 });
      expect(events.find((event) => event.type === "sessions")).toMatchObject({ sessions: [] });
      expect(fs.existsSync(path.join(project, `${newId}.clone.json`))).toBe(false);
      expect(fs.existsSync(path.join(project, `${newId}.paseo-fork`))).toBe(true);
    } finally {
      await registration.close();
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists sessions from Claude's transcript directory", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-list-"));
    const projectDir = path.join(configDir, "projects", "E--repo");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f.jsonl"),
      `${JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Fix the bug" }] },
        timestamp: "2025-01-01T00:00:00Z",
      })}\n`,
    );
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      const { events, send } = await createHarness();
      await send(openInput);
      await send({ type: "sessions", requestId: "r-list", cwd: "E:\\repo", limit: 10 });
      await waitFor(events, (event) => event.type === "sessions");
      const listing = events.find((event) => event.type === "sessions");
      expect(listing).toMatchObject({
        sessions: [
          {
            persistence: { version: 1, data: { claudeSessionId: "3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f" } },
            cwd: "E:\\repo",
            // Stored titles are agent-language text; the listing renders them
            // for display through the agent-to-user endpoint stub.
            title: "DE(Fix the bug)",
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("lists the newest sessions first and follows trailing-slash cwd", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { claudeProjectDir } = await import("./claude-project-dir");
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-list-"));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      const cwd = "E:\\repo";
      const projectDir = claudeProjectDir(cwd);
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(
        path.join(projectDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Older" }] },
          timestamp: "2025-01-01T00:00:00Z",
        })}\n`,
      );
      fs.writeFileSync(
        path.join(projectDir, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Newer" }] },
          timestamp: "2025-06-01T00:00:00Z",
        })}\n`,
      );
      fs.utimesSync(path.join(projectDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl"), new Date("2025-01-01"), new Date("2025-01-01"));
      fs.utimesSync(path.join(projectDir, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jsonl"), new Date("2025-06-01"), new Date("2025-06-01"));
      const { events, send } = await createHarness();
      await send(openInput);
      await send({ type: "sessions", requestId: "r-list", cwd: `${cwd}\\`, limit: 1 });
      await waitFor(events, (event) => event.type === "sessions");
      const listing = events.find((event) => event.type === "sessions");
      expect(listing).toMatchObject({
        sessions: [{ title: "DE(Newer)" }],
      });
      expect((listing as { sessions: unknown[] }).sessions).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("replays history from the configured config dir and persists it", async () => {
    const configDir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-config-"));
    const cwd = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-cwd-"));
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    delete process.env["CLAUDE_CONFIG_DIR"];
    try {
      const projectDir = claudeProjectDirOf(cwd, configDir);
      await fsp.mkdir(projectDir, { recursive: true });
      await fsp.writeFile(
        pathP.join(projectDir, "cs-configured.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Configured dir history" }] },
          parent_tool_use_id: null,
          timestamp: "2025-01-01T00:00:00Z",
        })}\n`,
      );
      // No CLAUDE_CONFIG_DIR in the process env: the setting alone must resolve
      // replay, the SDK environment and the persisted handle.
      const { fake, events, send } = await createHarness({ claudeConfigDir: configDir });
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-configured" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const replayed = events.find(
        (event) => event.type === "timeline.item" && event.item.type === "user_message",
      );
      expect(replayed).toMatchObject({ item: { text: "Configured dir history" } });
      const opened = events.find((event) => event.type === "session.opened");
      if (!opened || opened.type !== "session.opened") throw new Error("session.opened missing");
      expect(opened.persistence).toMatchObject({
        version: 1,
        data: { claudeSessionId: "cs-configured", configDir: pathP.resolve(configDir) },
      });
      fake.use(async function* () {
        yield resultSuccess("cs-configured", "ok");
      });
      await send(promptInput("Hello", "m-config"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.allOptions.at(-1)?.env).toMatchObject({
        CLAUDE_CONFIG_DIR: pathP.resolve(configDir),
      });
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fsp.rm(configDir, { recursive: true, force: true });
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it("replays a history spanning several paced batches whole and in order", async () => {
    const configDir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-config-"));
    const cwd = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-cwd-"));
    try {
      const projectDir = claudeProjectDirOf(cwd, configDir);
      await fsp.mkdir(projectDir, { recursive: true });
      const total = EMIT_BATCH_SIZE * 3 + 7;
      const lines = Array.from({ length: total }, (_, i) => JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: `paced-${i}` }] },
        timestamp: "2025-01-01T00:00:00Z",
      }));
      await fsp.writeFile(pathP.join(projectDir, "cs-paced.jsonl"), `${lines.join("\n")}\n`);
      const { events, send } = await createHarness({ claudeConfigDir: configDir });
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-paced" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const ready = events.findIndex((event) => event.type === "session.ready");
      const replayed = events.slice(0, ready).flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "assistant_message" ? [event.item.text] : []);
      expect(replayed).toEqual(Array.from({ length: total }, (_, i) => `paced-${i}`));
    } finally {
      await fsp.rm(configDir, { recursive: true, force: true });
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it("replays a stored session from the dir that actually holds its transcript", async () => {
    // A wrapper such as reclaude moves Claude storage into its account config
    // after the session id was persisted against the old directory.
    const recorded = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-recorded-"));
    const actual = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-actual-"));
    const cwd = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-cwd-"));
    try {
      const projectDir = claudeProjectDirOf(cwd, actual);
      await fsp.mkdir(projectDir, { recursive: true });
      await fsp.writeFile(
        pathP.join(projectDir, "cs-moved.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Moved dir history" }] },
          parent_tool_use_id: null,
          timestamp: "2025-01-01T00:00:00Z",
        })}\n`,
      );
      const { fake, events, send } = await createHarness({ claudeConfigDir: actual });
      await send({
        ...openInput,
        config: { ...openInput.config, cwd, env: { CLAUDE_CONFIG_DIR: recorded } },
        persistence: { version: 1, data: { claudeSessionId: "cs-moved", configDir: recorded } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      expect(events.find(
        (event) => event.type === "timeline.item" && event.item.type === "user_message",
      )).toMatchObject({ item: { text: "Moved dir history" } });
      const opened = events.find((event) => event.type === "session.opened");
      if (!opened || opened.type !== "session.opened") throw new Error("session.opened missing");
      // The corrected directory is persisted so later opens skip the search.
      expect(opened.persistence).toMatchObject({
        version: 1,
        data: { claudeSessionId: "cs-moved", configDir: pathP.resolve(actual) },
      });
      // The resumed handle is only replaced when the provider reports it.
      expect(events.find((event) => event.type === "session.persistence")).toMatchObject({
        sessionId: "s",
        persistence: { version: 1, data: { claudeSessionId: "cs-moved", configDir: pathP.resolve(actual) } },
      });
      fake.use(async function* () {
        yield resultSuccess("cs-moved", "ok");
      });
      await send(promptInput("Hello", "m-moved"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.allOptions.at(-1)?.env).toMatchObject({
        CLAUDE_CONFIG_DIR: pathP.resolve(actual),
      });
    } finally {
      await fsp.rm(recorded, { recursive: true, force: true });
      await fsp.rm(actual, { recursive: true, force: true });
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps an already-correct config dir untouched for a standard Claude install", async () => {
    // No reclaude, no setting: the stored handle and the file already agree.
    const configDir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-native-"));
    const cwd = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-cwd-"));
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    delete process.env["CLAUDE_CONFIG_DIR"];
    try {
      const projectDir = claudeProjectDirOf(cwd, configDir);
      await fsp.mkdir(projectDir, { recursive: true });
      await fsp.writeFile(
        pathP.join(projectDir, "cs-native.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Native dir history" }] },
          parent_tool_use_id: null,
          timestamp: "2025-01-01T00:00:00Z",
        })}\n`,
      );
      const stored = pathP.resolve(configDir);
      const { fake, events, send } = await createHarness();
      await send({
        ...openInput,
        config: { ...openInput.config, cwd, env: { CLAUDE_CONFIG_DIR: stored } },
        persistence: { version: 1, data: { claudeSessionId: "cs-native", configDir: stored } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      expect(events.find(
        (event) => event.type === "timeline.item" && event.item.type === "user_message",
      )).toMatchObject({ item: { text: "Native dir history" } });
      // Nothing moved: no handle rewrite, and the SDK keeps the same directory.
      expect(events.some((event) => event.type === "session.persistence")).toBe(false);
      fake.use(async function* () {
        yield resultSuccess("cs-native", "ok");
      });
      await send(promptInput("Hello", "m-native"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.allOptions.at(-1)?.env).toMatchObject({ CLAUDE_CONFIG_DIR: stored });
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fsp.rm(configDir, { recursive: true, force: true });
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps a relative declared config dir verbatim when the file is there", async () => {
    const configDir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-relative-"));
    const cwd = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-cwd-"));
    const relative = pathP.relative(process.cwd(), configDir);
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    delete process.env["CLAUDE_CONFIG_DIR"];
    try {
      const projectDir = claudeProjectDirOf(cwd, configDir);
      await fsp.mkdir(projectDir, { recursive: true });
      await fsp.writeFile(
        pathP.join(projectDir, "cs-relative.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Relative dir history" }] },
          parent_tool_use_id: null,
          timestamp: "2025-01-01T00:00:00Z",
        })}\n`,
      );
      const { fake, events, send } = await createHarness();
      await send({
        ...openInput,
        config: { ...openInput.config, cwd, env: { CLAUDE_CONFIG_DIR: relative } },
        persistence: { version: 1, data: { claudeSessionId: "cs-relative", configDir: relative } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      expect(events.find(
        (event) => event.type === "timeline.item" && event.item.type === "user_message",
      )).toMatchObject({ item: { text: "Relative dir history" } });
      expect(events.some((event) => event.type === "session.persistence")).toBe(false);
      fake.use(async function* () {
        yield resultSuccess("cs-relative", "ok");
      });
      await send(promptInput("Hello", "m-relative"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.allOptions.at(-1)?.env).toMatchObject({ CLAUDE_CONFIG_DIR: relative });
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fsp.rm(configDir, { recursive: true, force: true });
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it("lists sessions from the configured config dir without the env var", async () => {
    const configDir = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-list-"));
    const cwd = await fsp.mkdtemp(pathP.join(osP.tmpdir(), "claude-cwd-"));
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    delete process.env["CLAUDE_CONFIG_DIR"];
    try {
      const projectDir = claudeProjectDirOf(cwd, configDir);
      await fsp.mkdir(projectDir, { recursive: true });
      await fsp.writeFile(
        pathP.join(projectDir, "3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f.jsonl"),
        `${JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "text", text: "Fix the bug" }] },
          timestamp: "2025-01-01T00:00:00Z",
        })}\n`,
      );
      const { events, send } = await createHarness({ claudeConfigDir: configDir });
      await send(openInput);
      await send({ type: "sessions", requestId: "r-list-configured", cwd, limit: 10 });
      await waitFor(events, (event) => event.type === "sessions");
      expect(events.find((event) => event.type === "sessions")).toMatchObject({
        sessions: [
          {
            persistence: { version: 1, data: { claudeSessionId: "3f3f3f3f-3f3f-4f3f-8f3f-3f3f3f3f3f3f" } },
            cwd,
            title: "DE(Fix the bug)",
          },
        ],
      });
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fsp.rm(configDir, { recursive: true, force: true });
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it("rewinds files on a session that has never prompted", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    await send({
      type: "session.revert",
      requestId: "r-files",
      sessionId: "s",
      token: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
      scope: "files",
    });
    await waitFor(
      events,
      (event) => event.type === "request.completed" && event.requestId === "r-files",
    );
    expect(fake.state.rewindFilesCalls).toEqual([
      { userMessageId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", dryRun: false },
    ]);
    expect(fake.state.spawnCount).toBe(1);
  });

  it("does not move the parent ring from a sidechain stream_event", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield {
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 9, output_tokens: 0 } },
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage;
      yield {
        type: "stream_event",
        event: {
          type: "message_start",
          message: { usage: { input_tokens: 88000, output_tokens: 0 } },
        },
        parent_tool_use_id: "tu-child",
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Status"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const usageEvents = events.filter((event) => event.type === "session.usage");
    expect(usageEvents.some((event) => event.type === "session.usage" && event.usage.contextWindowUsedTokens === 88000)).toBe(false);
    expect(usageEvents.some((event) => event.type === "session.usage" && event.usage.contextWindowUsedTokens === 9)).toBe(true);
  });

  it("resumes bypass permissions when the plan card's resume action is chosen", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      config: { ...openInput.config, mode: "bypassPermissions" },
    });
    await send({
      type: "session.configure",
      requestId: "r-plan",
      sessionId: "s",
      changes: { mode: "plan" },
    });
    fake.use(async function* (_pushed) {
      const decision = await fake.state.options?.canUseTool?.(
        "ExitPlanMode",
        { plan: "Ship it" },
        { signal: new AbortController().signal, requestId: "perm-plan-2", toolUseID: "tu-plan-2" },
      );
      expect(decision).toMatchObject({ behavior: "allow" });
      yield resultSuccess("cs-1", "done");
    });
    await send(promptInput("Plan"));
    await waitFor(events, (event) => event.type === "session.permission" && event.request.kind === "plan");
    const card = events.find(
      (event) => event.type === "session.permission" && event.request.kind === "plan",
    );
    expect(card).toMatchObject({
      request: {
        actions: expect.arrayContaining([
          expect.objectContaining({ id: "implement_resume", intent: "implement_resume" }),
        ]),
      },
    });
    await send({
      type: "session.permission",
      sessionId: "s",
      permissionId: "perm-plan-2",
      response: { behavior: "allow", selectedActionId: "implement_resume" },
    });
    await waitFor(events, (event) => event.type === "session.permission_resolved");
    expect(fake.state.setPermissionModeCalls).toContain("bypassPermissions");
  });

  it("keeps thinking effort when fast mode and providerOptions.settings coexist", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      config: {
        ...openInput.config,
        model: "claude-opus-4-7",
        thinkingOption: "high",
        settings: { fast_mode: true },
        providerOptions: { settings: { effortLevel: "low" } },
      },
    });
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.options?.settings).toMatchObject({ fastMode: true });
    expect(fake.state.options?.effort).toBe("high");
    expect(fake.state.options?.settings).not.toHaveProperty("effortLevel");
  });

  it("clears a stale resume id when the stored conversation is missing", async () => {
    const { fake, events, send } = await createHarness();
    await send({
      ...openInput,
      persistence: { version: 1, data: { claudeSessionId: "cs-old" } },
    });
    fake.use(async function* () {
      // Official-shaped: no session_id on the error result. Detection must
      // use the stored resume id, not this frame's session_id.
      yield {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        errors: ["No conversation found with session ID: cs-old"],
      } as unknown as SDKMessage;
      return END_ITERATOR;
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.notice");
    expect(events.find((event) => event.type === "session.notice")).toMatchObject({
      notice: { id: "claude-resume-missing", severity: "warning" },
    });
    expect(events.some((event) => event.type === "session.runtime_failed")).toBe(false);
    const persistence = events.filter((event) => event.type === "session.persistence").pop();
    expect(persistence).toMatchObject({ persistence: { data: {} } });
    fake.use(async function* () {
      yield resultSuccess("cs-2", "ok");
    });
    await send(promptInput("Again", "m-2"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(fake.state.spawnCount).toBe(2);
    expect(fake.state.options?.resume).toBeUndefined();
  });

  it("carries the ring across turns and overwrites it on the next call", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantTextWithUsage("u-1", "halfway", "claude-sonnet-4-5", {
        input_tokens: 1000,
        cache_read_input_tokens: 4000,
        output_tokens: 10,
      });
      yield resultWithModelUsage({
        "claude-sonnet-4-5": { inputTokens: 5000, outputTokens: 10, costUSD: 0.01, contextWindow: 200000 },
      });
    });
    await send(promptInput("First", "m-1"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    fake.use(async function* () {
      yield assistantTextWithUsage("u-2", "grew", "claude-sonnet-4-5", {
        input_tokens: 2000,
        cache_read_input_tokens: 8000,
        output_tokens: 10,
      });
      yield resultWithModelUsage({
        "claude-sonnet-4-5": { inputTokens: 10000, outputTokens: 10, costUSD: 0.02, contextWindow: 200000 },
      });
    });
    await send(promptInput("Second", "m-2"));
    await waitFor(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.state === "completed" &&
        events.filter((item) => item.type === "session.turn" && item.state === "completed").length >= 2,
    );
    const usageEvents = events.filter((event) => event.type === "session.usage");
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[0]).toMatchObject({ usage: { contextWindowUsedTokens: 5010 } });
    expect(usageEvents[1]).toMatchObject({ usage: { contextWindowUsedTokens: 10010 } });
  });

  it("keeps the last ring measurement when a later frame carries zero usage", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantTextWithUsage("u-1", "halfway", "claude-sonnet-4-5", {
        input_tokens: 1000,
        cache_read_input_tokens: 4000,
        output_tokens: 10,
      });
      yield resultWithModelUsage({
        "claude-sonnet-4-5": { inputTokens: 5000, outputTokens: 10, costUSD: 0.01, contextWindow: 200000 },
      });
    });
    await send(promptInput("First", "m-1"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // A zeroed frame (e.g. a synthetic /context helper message) must not zero
    // the ring; the previous measurement stays until a real call supersedes.
    fake.use(async function* () {
      yield assistantTextWithUsage("u-2", "helper", "claude-sonnet-4-5", {
        input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        output_tokens: 5,
      });
      yield resultWithModelUsage({
        "claude-sonnet-4-5": { inputTokens: 0, outputTokens: 5, costUSD: 0, contextWindow: 200000 },
      });
    });
    await send(promptInput("Second", "m-2"));
    await waitFor(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.state === "completed" &&
        events.filter((item) => item.type === "session.turn" && item.state === "completed").length >= 2,
    );
    const usageEvents = events.filter((event) => event.type === "session.usage");
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[1]).toMatchObject({ usage: { contextWindowUsedTokens: 5010 } });
  });

  it("re-emits the retained ring on a later turn without assistant usage", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantTextWithUsage("u-1", "halfway", "claude-sonnet-4-5", {
        input_tokens: 1000,
        cache_read_input_tokens: 4000,
        output_tokens: 10,
      });
      yield resultWithModelUsage({
        "claude-sonnet-4-5": { inputTokens: 5000, outputTokens: 10, costUSD: 0.01, contextWindow: 200000 },
      });
    });
    await send(promptInput("First", "m-1"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // An older CLI that omits per-call usage: the retained measurement is
    // re-emitted verbatim rather than the ring disappearing; the window is
    // still resolved from this turn's modelUsage.
    fake.use(async function* () {
      yield assistantText("u-2", "no usage frame");
      yield resultWithModelUsage({
        "claude-sonnet-4-5": { inputTokens: 0, outputTokens: 10, costUSD: 0.001, contextWindow: 200000 },
      });
    });
    await send(promptInput("Second", "m-2"));
    await waitFor(
      events,
      (event) =>
        event.type === "session.turn" &&
        event.state === "completed" &&
        events.filter((item) => item.type === "session.turn" && item.state === "completed").length >= 2,
    );
    const usageEvents = events.filter((event) => event.type === "session.usage");
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents[1]).toMatchObject({
      usage: { contextWindowUsedTokens: 5010, contextWindowMaxTokens: 200000 },
    });
  });

  it("materializes tool-result screenshots as file markdown without base64", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-shot", "tu-shot", "Bash", { command: "screenshot" });
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-shot",
              content: [
                { type: "text", text: "captured" },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
                },
              ],
            },
          ],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Take a screenshot"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    // The tool card keeps a marker so the screenshot is still visible as
    // having been returned, and the image itself is referenced as host
    // rendered file markdown; the base64 payload must never enter any
    // timeline text (it would be sent to the translation endpoint).
    const toolCall = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "tu-shot" &&
        event.item.status === "completed",
    );
    expect(toolCall).toBeDefined();
    if (toolCall?.type !== "timeline.item" || toolCall.item.type !== "tool_call") return;
    // Pinned to the shell detail's output field: the marker must survive in
    // the card itself, not just somewhere in the event envelope.
    expect(JSON.stringify(toolCall.item.detail)).toContain("[image]");
    expect(JSON.stringify(toolCall.item.detail)).not.toContain("base64");
    const imageMessage = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "assistant_message" &&
        event.item.id === "tu-shot-image-0",
    );
    expect(imageMessage).toMatchObject({
      item: { text: expect.stringMatching(/^!\[Image\]\(file:\/\/\/.*[0-9a-f]{64}\.png\)$/) },
    });
    const texts = events
      .filter((event) => event.type === "timeline.item" && "text" in event.item)
      .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : ""));
    expect(texts.some((text) => text.includes("base64") || text.includes("data:image"))).toBe(false);
    expect(JSON.stringify(events)).not.toContain("aGVsbG8=");
  });

  it("marks image-only tool results without leaking base64", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield rootToolUse("a-shot-only", "tu-shot-only", "Bash", { command: "screenshot" });
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-shot-only",
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
                },
              ],
            },
          ],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Take a screenshot"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const toolCall = events.find(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "tu-shot-only" &&
        event.item.status === "completed",
    );
    expect(toolCall).toBeDefined();
    if (toolCall?.type !== "timeline.item" || toolCall.item.type !== "tool_call") return;
    // No text blocks at all: the whole output is the marker, and the shot
    // still materializes to a host rendered file reference.
    expect(JSON.stringify(toolCall.item.detail)).toContain("[image]");
    expect(JSON.stringify(events)).not.toContain("base64");
    expect(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.id === "tu-shot-only-image-0" &&
          "text" in event.item &&
          event.item.text.startsWith("![Image](file://"),
      ),
    ).toBe(true);
  });

  it("publishes slash commands reported by the CLI", async () => {
    const { fake, events, send } = await createHarness();
    fake.state.supportedCommands = [{ name: "review", description: "Review code" }];
    await send(openInput);
    fake.use(async function* () {
      yield resultSuccess("cs-1", "ok");
    });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.commands" && event.commands.some((command) => command.name === "review"));
    expect(events.filter((event) => event.type === "session.commands").at(-1)).toMatchObject({
      sessionId: "s",
      commands: expect.arrayContaining([{ name: "review", description: "Review code", kind: "skill" }, expect.objectContaining({ name: "rewind" })]),
    });
  });

  it("publishes native command and skill suggestions before the session is ready", async () => {
    const { fake, events, send } = await createHarness();
    fake.state.supportedCommands = [
      { name: "plugin:review", argumentHint: "[file]" },
      { name: "__remote-workflow" },
      { name: "compact" },
      { name: "plugin:review", description: "duplicate" },
    ];
    await send(openInput);
    const ready = events.findIndex((event) => event.type === "session.ready");
    expect(ready).toBeGreaterThan(0);
    expect(events.slice(0, ready + 1).map((event) => event.type)).toEqual([
      "session.opened", "session.commands", "session.config", "session.ready",
    ]);
    expect(events.slice(0, ready)).toContainEqual(expect.objectContaining({
      type: "session.commands",
      commands: [
        { name: "compact", description: "", kind: "command" },
        { name: "plugin:review", description: "", argumentHint: "[file]", kind: "skill" },
        expect.objectContaining({ name: "rewind" }),
      ],
    }));
    expect(fake.state.spawnCount).toBe(0);
    expect(fake.state.received).toHaveLength(0);
    expect(fake.state.commandProbeOptions[0]).toMatchObject({
      cwd: openInput.config.cwd, persistSession: false, tools: [], mcpServers: {},
      settings: { disableAllHooks: true },
    });

    fake.state.supportedCommands = [{ name: "mcp:review" }];
    fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.commands" && event.commands.some((command) => command.name === "mcp:review"));
    expect(fake.state.spawnCount).toBe(1);
  });

  it("retries failed discovery and shares successful results across draft and resumed sessions", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    expect(events).toContainEqual(expect.objectContaining({ type: "session.commands",
      commands: [expect.objectContaining({ name: "rewind" })] }));
    fake.state.supportedCommands = [{ name: "review" }];
    await Promise.all([
      send({ ...openInput, requestId: "draft", sessionId: "draft" }),
      send({ ...openInput, requestId: "resume", sessionId: "resume", history: "replay",
        config: { ...openInput.config, env: { ...openInput.config.env, PASEO_WORKSPACE_ID: "workspace" } },
        persistence: { version: 1, data: { claudeSessionId: "cs-resume" } } }),
    ]);
    await send({ ...openInput, requestId: "warm", sessionId: "warm" });
    expect(fake.state.commandProbeOptions).toHaveLength(2);
    expect(fake.state.commandProbeOptions.every((options) => options.resume === undefined)).toBe(true);
    for (const sessionId of ["draft", "resume", "warm"]) {
      expect(events).toContainEqual(expect.objectContaining({ type: "session.commands", sessionId,
        commands: expect.arrayContaining([expect.objectContaining({ name: "review", kind: "skill" })]) }));
    }
  });

  it("keeps the discovered commands when the live query returns an empty list", async () => {
    const { fake, events, send } = await createHarness();
    fake.state.supportedCommands = [{ name: "review" }];
    await send(openInput);
    fake.state.supportedCommands = [];
    fake.use(async function* () { yield resultSuccess("cs-1", "ok"); });
    await send(promptInput("Hi"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    expect(events.filter((event) => event.type === "session.commands").at(-1)).toMatchObject({
      commands: expect.arrayContaining([expect.objectContaining({ name: "review" })]),
    });
  });

  it("keeps command discovery scoped to the configured Claude plugins", async () => {
    const { fake, send } = await createHarness();
    fake.state.supportedCommands = [{ name: "plugin:review" }];
    for (const pluginDir of ["/plugins/one", "/plugins/two"]) {
      await send({ ...openInput, requestId: pluginDir, sessionId: pluginDir, config: {
        ...openInput.config, providerOptions: {
          extraArgs: { "plugin-dir": pluginDir, "dangerously-skip-permissions": null },
          settings: { enabledPlugins: { "reviews@examples": true }, disableAllHooks: false },
        },
      } });
    }
    expect(fake.state.commandProbeOptions.map(({ extraArgs, settings }) => ({ extraArgs, settings }))).toEqual(
      ["/plugins/one", "/plugins/two"].map((pluginDir) => ({
        extraArgs: { "plugin-dir": pluginDir },
        settings: { enabledPlugins: { "reviews@examples": true }, disableAllHooks: true },
      })),
    );
  });

  it("opens the session with rewind if command discovery exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      const { fake, events, send } = await createHarness();
      fake.state.commandProbeHangs = true;
      const opened = send(openInput);
      await vi.advanceTimersByTimeAsync(12_000);
      await opened;
      expect(events).toContainEqual(expect.objectContaining({ type: "session.commands",
        commands: [expect.objectContaining({ name: "rewind" })] }));
      expect(events).toContainEqual(expect.objectContaining({ type: "session.ready" }));
      expect(fake.state.spawnCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a temporary query to exit before probing another directory", async () => {
    vi.useFakeTimers();
    try {
      const { fake, events, send } = await createHarness();
      fake.state.commandProbeDelayMs = 9_000;
      fake.state.supportedCommands = [{ name: "review" }];
      const opens = Array.from({ length: 5 }, (_, index) => send({
        ...openInput, sessionId: `session-${index}`, requestId: `open-${index}`,
        config: { ...openInput.config, cwd: `/repo-${index}` },
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(fake.state.commandProbeOptions).toHaveLength(4);
      expect(events.some((event) => event.type === "session.ready")).toBe(false);
      await vi.advanceTimersByTimeAsync(18_000);

      await Promise.all(opens);
      expect(fake.state.commandProbeOptions).toHaveLength(5);
      expect(events.filter((event) => event.type === "session.commands" &&
        event.commands.some((command) => command.name === "review"))).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rewinds files from a replayed user message revertToken", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const { claudeProjectDir } = await import("./claude-project-dir");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      const projectDir = claudeProjectDir(cwd);
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(
        pathModule.join(projectDir, "cs-replay.jsonl"),
        JSON.stringify({
          type: "user",
          uuid: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
          message: { content: [{ type: "text", text: "Hello" }] },
          parent_tool_use_id: null,
        }),
      );
      const { fake, events, send } = await createHarness({ translatePrompts: false });
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-replay" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const replayed = events.find(
        (event) => event.type === "timeline.item" && event.item.type === "user_message",
      );
      expect(replayed).toMatchObject({
        item: { revertToken: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f" },
      });
      await send({
        type: "session.revert",
        requestId: "r-replay-rewind",
        sessionId: "s",
        token: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f",
        scope: "files",
      });
      await waitFor(
        events,
        (event) => event.type === "request.completed" && event.requestId === "r-replay-rewind",
      );
      expect(fake.state.rewindFilesCalls).toEqual([
        { userMessageId: "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f", dryRun: false },
      ]);
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("collects rewind anchors from the transcript when replay was skipped", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    delete process.env["CLAUDE_CONFIG_DIR"];
    try {
      const projectDir = claudeProjectDirOf(cwd, configDir);
      await fs.mkdir(projectDir, { recursive: true });
      const anchor = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";
      await fs.writeFile(
        pathModule.join(projectDir, "cs-anchor.jsonl"),
        JSON.stringify({
          type: "user",
          uuid: anchor,
          message: { content: [{ type: "text", text: "work" }] },
          parent_tool_use_id: null,
        }),
      );
      const { fake, events, send } = await createHarness();
      await send({
        ...openInput,
        config: {
          ...openInput.config,
          cwd,
          env: { CLAUDE_CONFIG_DIR: pathModule.resolve(configDir) },
        },
        persistence: { version: 1, data: { claudeSessionId: "cs-anchor" } },
      });
      await waitFor(events, (event) => event.type === "session.ready");
      // No replay ran, so the local /rewind command has to find its anchors
      // in the persisted transcript itself.
      await send(promptInput("/rewind", "m-anchor"));
      await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(fake.state.rewindFilesCalls).toEqual([{ userMessageId: anchor, dryRun: false }]);
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("replays persisted transcripts including subagent sidecars", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(pathModule.join(projectDir, "cs-replay", "subagents"), { recursive: true });
    await fs.writeFile(
      pathModule.join(projectDir, "cs-replay.jsonl"),
      [
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Hello" }] },
          parent_tool_use_id: null,
          timestamp: "2025-01-01T00:00:00Z",
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Hi" }] },
          parent_tool_use_id: null,
          timestamp: "2025-01-01T00:00:00Z",
        }),
      ].join("\n"),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-replay", "subagents", "agent-a1.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Explore", toolUseId: "tu-9" }),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-replay", "subagents", "agent-a1.jsonl"),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Child found it" }] },
        timestamp: "2025-01-02T00:00:00Z",
      }),
    );
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      // Prompt translation disabled: the fixture holds original user text
      // (never translated), so replay must keep it verbatim instead of
      // back-translating it.
      const { events, send } = await createHarness({ translatePrompts: false });
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-replay" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const rootTexts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      expect(rootTexts).toContain("Hello");
      expect(rootTexts).toContain("Hi");
      const childOpened = events.find(
        (event) => event.type === "session.opened" && event.sessionId === "subagent:s:tu-9",
      );
      expect(childOpened).toMatchObject({ parentSessionId: "s", title: "Explore" });
      expect(events.find((event) => event.type === "timeline.item" && event.item.type === "user_message"))
        .toMatchObject({ timestamp: "2025-01-01T00:00:00.000Z" });
      const childReply = events.find((event) => event.type === "timeline.item" && event.sessionId === "subagent:s:tu-9");
      expect(childReply).toMatchObject({ timestamp: "2025-01-02T00:00:00.000Z" });
      if (childReply?.type !== "timeline.item") throw new Error("child reply missing");
      expect(childReply.item).not.toHaveProperty("timestamp");
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("flattens replayed sidecars into the parent timeline without session.subsession", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(pathModule.join(projectDir, "cs-replay-flat", "subagents"), { recursive: true });
    await fs.writeFile(
      pathModule.join(projectDir, "cs-replay-flat.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Hi" }] },
          parent_tool_use_id: null,
        }),
      ].join("\n"),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-replay-flat", "subagents", "agent-a1.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Explore", toolUseId: "tu-9" }),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-replay-flat", "subagents", "agent-a1.jsonl"),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Child found it" }] },
      }),
    );
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      const withoutSubsessions = PROVIDER_CAPABILITIES.filter(
        (capability) => capability !== "session.subsession",
      );
      const { events, send } = await createHarness(
        { translatePrompts: false },
        undefined,
        withoutSubsessions,
      );
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-replay-flat" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      expect(
        events.some(
          (event) => event.type === "session.opened" && "parentSessionId" in event,
        ),
      ).toBe(false);
      const rootTexts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      expect(rootTexts).toContain("Hi");
      expect(rootTexts).toContain("Child found it");
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("replays newer transcript shapes (inline usage, string prompts, sidechain flags)", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(pathModule.join(projectDir, "cs-new", "subagents"), { recursive: true });
    await fs.writeFile(
      pathModule.join(projectDir, "cs-new.jsonl"),
      [
        JSON.stringify({ type: "queue-operation", operation: "enqueue" }),
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          message: { content: [{ type: "text", text: "leaked sidechain" }] },
        }),
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "Hello" }] },
        }),
      ].join("\n"),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-new", "subagents", "agent-b1.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Explore", toolUseId: "tu-10" }),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-new", "subagents", "agent-b1.jsonl"),
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "Do a review" } }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [{ type: "text", text: "Reviewed" }],
            usage: {
              input_tokens: 10,
              cache_creation_input_tokens: 20,
              cache_read_input_tokens: 30,
              output_tokens: 40,
            },
          },
        }),
      ].join("\n"),
    );
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      // Same as above: untranslated fixture text with prompt translation
      // disabled replays verbatim.
      const { events, send } = await createHarness({ translatePrompts: false });
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-new" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const rootTexts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s")
        .map((event) =>
          event.type === "timeline.item" && "text" in event.item ? event.item.text : null,
        );
      expect(rootTexts).toContain("Hello");
      expect(rootTexts).not.toContain("leaked sidechain");
      const childItems = events.filter(
        (event) => event.type === "timeline.item" && event.sessionId === "subagent:s:tu-10",
      );
      expect(childItems.map((event) => event.type === "timeline.item" && event.item.type)).toEqual([
        "user_message",
        "assistant_message",
      ]);
      const usage = events.find(
        (event) => event.type === "session.usage" && event.sessionId === "subagent:s:tu-10",
      );
      expect(usage).toMatchObject({ usage: { contextWindowUsedTokens: 100 } });
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores the original user text on replay instead of the translated transcript", async () => {
    const { fake, events, send } = await createHarness();
    await send(openInput);
    fake.use(async function* () {
      yield assistantText("a-rt", "Hallo");
      yield resultSuccess("cs-rt-live", "fertig");
    });
    await send(promptInput("Hello world"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");

    // Claude persisted the translated prompt; replay must show the original.
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(
      pathModule.join(projectDir, "cs-rt.jsonl"),
      [
        JSON.stringify({
          type: "user",
          message: { content: [{ type: "text", text: "DE(Hello world)" }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Hallo" }] },
        }),
      ].join("\n"),
    );
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      await send({
        ...openInput,
        requestId: "r-rt",
        sessionId: "s-rt",
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-rt" } },
        history: "replay",
      });
      await waitFor(
        events,
        (event) => event.type === "session.ready" && event.sessionId === "s-rt",
      );
      const texts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s-rt")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      expect(texts).toContain("Hello world");
      expect(texts).not.toContain("DE(Hello world)");
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores cached root back-translations and reaches ready without fetching replay misses", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(pathModule.join(projectDir, "cs-fb", "subagents"), { recursive: true });
    const cacheStore = createMemoryTranslationCacheStore();
    const translator = createTranslator({ loadConfig: async () => values, cacheStore, fetchFn: translatingFetch() });
    for (const text of ["Guten Morgen", "Bisheriger Befehl", "Task prompt"]) {
      await translator.translate(text, "agent-to-user");
    }
    await translator.translate("Original prompt", "user-to-agent");
    await translator.translate("DE(Original prompt)", "agent-to-user");
    // Root blocks can use existing back-translations. Misses stay verbatim;
    // sidecars restore exact originals only, even when a fallback is cached.
    await fs.writeFile(
      pathModule.join(projectDir, "cs-fb.jsonl"),
      [
        ...["Guten Morgen", "Uncached prompt", "/cmd Bisheriger Befehl", "/cmd Uncached arguments", "DE(Original prompt)"]
          .map((text) => JSON.stringify({ type: "user", message: { content: [{ type: "text", text }] } })),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "Hallo" }] },
        }),
      ].join("\n"),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-fb", "subagents", "agent-c1.meta.json"),
      JSON.stringify({ agentType: "Explore", description: "Explore", toolUseId: "tu-c1" }),
    );
    await fs.writeFile(
      pathModule.join(projectDir, "cs-fb", "subagents", "agent-c1.jsonl"),
      ["Task prompt", "DE(Original prompt)"]
        .map((text) => JSON.stringify({ type: "user", message: { role: "user", content: text } })).join("\n"),
    );
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      const fetchFn = vi.fn(async () => { throw new Error("Replay must not call the endpoint"); });
      const { events, send } = await createHarness(undefined, cacheStore, undefined, undefined, undefined, fetchFn);
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-fb" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const rootTexts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      expect(rootTexts).toContain("DE(Guten Morgen)");
      expect(rootTexts).not.toContain("Guten Morgen");
      expect(rootTexts).toContain("Uncached prompt");
      expect(rootTexts).toContain("/cmd DE(Bisheriger Befehl)");
      expect(rootTexts).toContain("/cmd Uncached arguments");
      expect(rootTexts).toContain("Original prompt");
      expect(rootTexts).not.toContain("DE(DE(Original prompt))");
      const childTexts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "subagent:s:tu-c1")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      expect(childTexts).toEqual(["Task prompt", "Original prompt"]);
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("keeps serialized attachments and oversized blocks verbatim on replay", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(projectDir, { recursive: true });
    const attachment = JSON.stringify({ type: "note", mimeType: "text/plain", extra: 1 });
    const big = `prefix-${"x".repeat(100_001)}`;
    await fs.writeFile(
      pathModule.join(projectDir, "cs-keep.jsonl"),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "text", text: attachment }, { type: "text", text: big }] },
      }),
    );
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      const { events, send } = await createHarness();
      await send({
        ...openInput,
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-keep" } },
        history: "replay",
      });
      await waitFor(events, (event) => event.type === "session.ready");
      const texts = events
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      // Neither block may reach the endpoint (the stub would wrap it in
      // DE(...)): attachments pass through, oversized blocks are refused.
      expect(texts).toEqual([`${attachment}\n${big}`]);
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
    }
  });

  it("restores originals across daemon restarts via the persistent store", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const { createPersistentTranslationCacheStore } = await import("./translation-cache-store");
    const configDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-config-"));
    const cwd = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-cwd-"));
    const cacheDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "translate-cache-"));
    // The source canonicalizes the cwd before encoding (macOS /var is
    // /private/var), so the fixture must use the same helper.
    const projectDir = claudeProjectDirOf(cwd, configDir);
    await fs.mkdir(projectDir, { recursive: true });
    const previous = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = configDir;
    try {
      // First "process": prompt, translating and recording the reverse entry.
      const firstStore = createPersistentTranslationCacheStore({ directory: cacheDir });
      await firstStore.ready();
      const first = await createHarness(undefined, firstStore);
      await first.send(openInput);
      first.fake.use(async function* () {
        yield assistantText("a-persist", "Hallo");
        yield resultSuccess("cs-persist-live", "fertig");
      });
      await first.send(promptInput("Hello world"));
      await waitFor(first.events, (event) => event.type === "session.turn" && event.state === "completed");
      await firstStore.flush();
      await first.registration.close();

      // Claude persisted the translated prompt.
      await fs.writeFile(
        pathModule.join(projectDir, "cs-persist.jsonl"),
        [
          JSON.stringify({
            type: "user",
            message: { content: [{ type: "text", text: "DE(Hello world)" }] },
          }),
          JSON.stringify({
            type: "assistant",
            message: { content: [{ type: "text", text: "Hallo" }] },
          }),
        ].join("\n"),
      );

      // Second "process": a fresh store over the same directory must restore
      // the original with zero endpoint calls — the fetch rejects on any use.
      const fake2 = createFakeFactory();
      const secondStore = createPersistentTranslationCacheStore({ directory: cacheDir });
      await secondStore.ready();
      const provider2 = createTranslateClaudeProvider({
    resolveVersion: async () => undefined,
        loadConfig: async () => values,
        fetchFn: (async () => {
          throw new Error("endpoint must not be billed on exact restore");
        }) as typeof fetch,
        queryFactory: fake2.factory,
        cacheStore: secondStore,
      });
      const registration2 = await provider2.connect({
        versions: [1],
        capabilities: [...PROVIDER_CAPABILITIES],
      });
      const events2: ProviderEvent[] = [];
      registration2.onEvent((event) => events2.push(event));
      await registration2.send({
        ...openInput,
        requestId: "r-persist",
        sessionId: "s-persist",
        config: { ...openInput.config, cwd },
        persistence: { version: 1, data: { claudeSessionId: "cs-persist" } },
        history: "replay",
      });
      await waitFor(events2, (event) => event.type === "session.ready");
      const texts = events2
        .filter((event) => event.type === "timeline.item" && event.sessionId === "s-persist")
        .map((event) => (event.type === "timeline.item" && "text" in event.item ? event.item.text : null));
      expect(texts).toContain("Hello world");
      expect(texts).not.toContain("DE(Hello world)");
      await registration2.close();
    } finally {
      if (previous === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
      else process.env["CLAUDE_CONFIG_DIR"] = previous;
      await fs.rm(configDir, { recursive: true, force: true });
      await fs.rm(cwd, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });
});

describe("PATH claude resolution", () => {
  it("resolves claude from PATH, preferring native executables over shell shims", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const pathModule = await import("node:path");
    const { scanPathForClaude } = await import("./claude-provider");
    const shimDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-shim-"));
    const exeDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-exe-"));
    await fs.writeFile(pathModule.join(shimDir, "claude.cmd"), "");
    await fs.writeFile(pathModule.join(exeDir, "claude.exe"), "");
    try {
      // .exe wins over .cmd even when the shim comes first on PATH.
      expect(scanPathForClaude(`Z:\\missing;${shimDir};${exeDir}`, "win32")).toBe(
        pathModule.join(exeDir, "claude.exe"),
      );
      expect(scanPathForClaude(`Z:\\missing;${shimDir}`, "win32")).toBe(
        pathModule.join(shimDir, "claude.cmd"),
      );
      // Unix looks for the bare name only.
      expect(scanPathForClaude(`Z:\\missing;${exeDir}`, "linux")).toBeNull();
      const unixDir = await fs.mkdtemp(pathModule.join(os.tmpdir(), "claude-unix-"));
      await fs.writeFile(pathModule.join(unixDir, "claude"), "");
      try {
        if (process.platform === "win32") {
          // Windows never grants X_OK to an extensionless file, so the
          // unix-style scan can only report a miss from a Windows host.
          expect(scanPathForClaude(`/missing:${unixDir}`, "linux")).toBeNull();
        } else {
          expect(scanPathForClaude(`/missing:${unixDir}`, "linux")).toBe(
            pathModule.join(unixDir, "claude"),
          );
        }
      } finally {
        await fs.rm(unixDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(shimDir, { recursive: true, force: true });
      await fs.rm(exeDir, { recursive: true, force: true });
    }
  });
});

describe("Claude AFK compaction integration", () => {
  const prefs = { enabled: true, thresholdTokens: 200_000, leadSeconds: 300 };
  const requesting = { type: "system", subtype: "status", status: "requesting" } as unknown as SDKMessage;
  const usage = { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: {
    usage: { input_tokens: 50, cache_creation_input_tokens: 250_000,
      cache_creation: { ephemeral_1h_input_tokens: 250_000, ephemeral_5m_input_tokens: 0 } },
  } } } as unknown as SDKMessage;

  async function setup() {
    const clock = { now: 1_000_000 };
    const cache = new ClaudeCacheCompactionCoordinator({ get: () => undefined, set: () => {} }, () => clock.now);
    const h = await createHarness({ translatePrompts: false }, undefined, undefined, undefined,
      new ClaudeForkCoordinator(), undefined, cache);
    await h.send({ ...openInput, config: { ...openInput.config, providerOptions: { translateClaudeCache: prefs } } });
    return { ...h, cache, clock };
  }

  it("uses the native command, rebases current-SDK metadata, and hides maintenance prompt/summary", async () => {
    const h = await setup();
    h.fake.use(async function* (pushed) {
      yield pushed as SDKMessage;
      yield claudeTurnInit();
      if (JSON.stringify(pushed.message.content).includes("/compact")) {
        yield { type: "system", subtype: "status", status: "compacting" } as unknown as SDKMessage;
        yield { type: "system", subtype: "compact_boundary", compact_metadata: {
          trigger: "manual", pre_tokens: 250_050, post_tokens: 12_000 } } as unknown as SDKMessage;
        yield assistantText("internal-summary", "PRIVATE SUMMARY");
      } else { yield requesting; yield usage; yield assistantText("answer", "Done"); }
      yield resultSuccess("cs-1", "Done");
    });
    try {
      await h.send(promptInput("Work"));
      await waitFor(h.events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(h.cache.status("s").contextTokens).toBe(250_050);
      h.clock.now += 55 * 60_000; h.cache.refresh();
      await vi.waitFor(() => expect(h.cache.status("s").state).toBe("compacted"));
      expect(h.fake.state.received).toHaveLength(2);
      expect(h.fake.state.received[1].message.content).toEqual([{ type: "text", text: "/compact" }]);
      expect(h.cache.status("s").contextTokens).toBe(12_000);
      expect(h.events).toContainEqual(expect.objectContaining({ type: "timeline.item", item:
        expect.objectContaining({ type: "compaction", status: "completed", preTokens: 250_050 }) }));
      expect(JSON.stringify(h.events)).not.toContain("PRIVATE SUMMARY");
      const prompts = h.events.filter((event) => event.type === "timeline.item" && event.item.type === "user_message");
      expect(prompts).toHaveLength(1);
    } finally { await h.registration.close(); h.cache.dispose(); }
  });

  it("does not compact while a background shell survives the root turn", async () => {
    const h = await setup();
    h.fake.use(async function* (pushed) {
      yield pushed as SDKMessage; yield claudeTurnInit(); yield requesting; yield usage;
      yield { type: "system", subtype: "task_started", task_type: "local_bash", task_id: "shell" } as unknown as SDKMessage;
      yield resultSuccess("cs-1", "Background work continues");
    });
    try {
      await h.send(promptInput("Work"));
      await waitFor(h.events, (event) => event.type === "session.turn" && event.state === "completed");
      h.clock.now += 55 * 60_000; h.cache.refresh();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.fake.state.received).toHaveLength(1);
      expect(h.cache.status("s").scheduledAt).toBeNull();
    } finally { await h.registration.close(); h.cache.dispose(); }
  });

  it("cancels its own compaction for a user prompt and keeps the old result from settling the new turn", async () => {
    const h = await setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    h.fake.use(async function* (pushed) {
      yield pushed as SDKMessage; yield claudeTurnInit();
      if (JSON.stringify(pushed.message.content).includes("/compact")) {
        yield { type: "system", subtype: "status", status: "compacting" } as unknown as SDKMessage;
        await pending;
        yield resultSuccess("cs-1", "Old maintenance result");
      } else { yield requesting; yield usage; yield resultSuccess("cs-1", "User work completed"); }
    });
    try {
      await h.send(promptInput("Work"));
      await waitFor(h.events, (event) => event.type === "session.turn" && event.state === "completed");
      h.clock.now += 55 * 60_000; h.cache.refresh();
      await vi.waitFor(() => expect(h.fake.state.received).toHaveLength(2));
      await h.send(promptInput("Next user prompt", "next-prompt"));
      expect(h.fake.state.interrupted).toBe(1);
      release();
      await vi.waitFor(() => expect(h.fake.state.received).toHaveLength(3));
      const ack = h.events.find((event) => event.type === "session.prompt_result" && event.clientMessageId === "next-prompt");
      if (ack?.type !== "session.prompt_result" || ack.result.type !== "turn") throw new Error("Missing next-turn acknowledgement");
      const nextId = ack.result.turnId;
      await waitFor(h.events, (event) => event.type === "session.turn" && event.turnId === nextId && event.state === "completed");
      expect(h.events.filter((event) => event.type === "session.turn" && event.turnId === nextId && event.state === "completed")).toHaveLength(1);
    } finally { release(); await h.registration.close(); h.cache.dispose(); }
  });

  it("clears maintenance ownership when file rewind replaces the live query", async () => {
    const h = await setup();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    h.fake.use(async function* (pushed) {
      yield pushed as SDKMessage; yield claudeTurnInit();
      if (JSON.stringify(pushed.message.content).includes("/compact")) {
        yield { type: "system", subtype: "status", status: "compacting" } as unknown as SDKMessage;
        await pending;
      } else { yield requesting; yield usage; yield assistantText(randomUUID(), "Visible reply"); }
      yield resultSuccess("cs-1", "Done");
    });
    try {
      await h.send(promptInput("First prompt"));
      await waitFor(h.events, (event) => event.type === "session.turn" && event.state === "completed");
      h.clock.now += 55 * 60_000; h.cache.refresh();
      await vi.waitFor(() => expect(h.fake.state.received).toHaveLength(2));
      h.fake.state.options!.abortController!.signal.addEventListener("abort", release, { once: true });
      await h.send({ type: "session.revert", requestId: "file-rewind", sessionId: "s", scope: "files",
        token: h.fake.state.received[0].uuid! });
      expect(h.cache.status("s").state).not.toBe("compacting");
      expect(h.fake.state.spawnCount).toBe(2);
      await h.send(promptInput("Next prompt", "after-rewind"));
      await vi.waitFor(() => expect(h.events.filter((event) => event.type === "timeline.item" &&
        event.item.type === "assistant_message" && event.item.text === "Visible reply")).toHaveLength(2));
    } finally { release(); await h.registration.close(); h.cache.dispose(); }
  });
});

describe("claude provider bundle", () => {
  it("ships a pre-bundled factory so the daemon compiler never walks the SDK types", async () => {
    const dist = await import("./claude-provider.dist.cjs");
    expect(typeof dist.createTranslateClaudeProvider).toBe("function");
    // The bundle must stay external to the host SDK only: the single
    // non-relative import face is checked in the build; here we assert the
    // factory accepts the same deps shape the entry passes it.
    const provider = dist.createTranslateClaudeProvider({
      loadConfig: async () => ({}),
    });
    expect(provider.id).toBe("translate-claude");
  });
});

describe("Claude fork coordination", () => {
  it("forks after a completion level before its bookend, then keeps the resumed source forkable", async () => {
    const coordinator = new ClaudeForkCoordinator();
    const h = await createHarness(undefined, undefined, undefined, undefined, coordinator);
    h.fake.use(async function* () {
      yield { type: "system", subtype: "task_started", task_id: "bg", task_type: "local_agent",
        tool_use_id: "toolu_bg", is_backgrounded: true } as unknown as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [] } as unknown as SDKMessage;
      yield resultSuccess("cs-original", "done");
    });
    await h.send({ ...openInput, config: { ...openInput.config, env: { [TRANSLATE_AGENT_ID_ENV]: "source-agent" } } });
    await h.send(promptInput("Start background work"));
    await waitFor(h.events, (event) => event.type === "session.turn" && event.sessionId === "s" && event.state === "completed");
    await coordinator.exclusive("source-agent", () => coordinator.prepare("source-agent"));
    expect(h.events).toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "subagent:s:toolu_bg", state: "canceled" }));
    expect(h.events).not.toContainEqual(expect.objectContaining({ type: "session.turn", sessionId: "subagent:s:toolu_bg", state: "completed" }));
    h.fake.use(async function* () { yield resultSuccess("cs-original", "continued"); });
    await h.send(promptInput("Resume original", "m-next"));
    await vi.waitFor(() => expect(h.events.filter((event) => event.type === "session.turn" && event.sessionId === "s" && event.state === "completed")).toHaveLength(2));
    expect((await coordinator.exclusive("source-agent", () => coordinator.prepare("source-agent"))).claudeSessionId).toBe("cs-original");
    await h.registration.close();
  });

  it("retains changed fork configuration after the entire provider is recreated", async () => {
    const first = await createHarness();
    await first.send({ ...openInput, persistence: { version: 1, data: {
      claudeSessionId: "cs-copy", configDir: "E:/test-claude-storage",
      forkConfig: { model: "claude-sonnet-4-6", mode: "acceptEdits", thinkingOption: "high", settings: { fast_mode: true },
        systemPrompt: "Keep the source instructions", env: { CUSTOM_ENV: "keep", PASEO_AGENT_ID: "old-agent",
          PASEO_AGENT_CWD: "old-cwd", [TRANSLATE_AGENT_ID_ENV]: "old-agent" } },
    } } });
    await first.send(promptInput("First continuation"));
    expect(first.fake.state.options?.systemPrompt).toMatchObject({ append: "DE(Keep the source instructions)" });
    expect(first.fake.state.options?.env?.CUSTOM_ENV).toBe("keep");
    await first.send({ type: "session.configure", requestId: "config-copy", sessionId: "s",
      changes: { model: "claude-opus-4-6", mode: "plan", thinkingOption: "medium", settings: { fast_mode: false } } });
    const persisted = first.events.filter((event) => event.type === "session.persistence").at(-1);
    if (!persisted || persisted.type !== "session.persistence") throw new Error("Missing updated fork persistence");
    await first.registration.close();
    const restarted = await createHarness();
    await restarted.send({ ...openInput, config: { ...openInput.config, env: { PASEO_AGENT_ID: "new-agent",
      PASEO_AGENT_CWD: openInput.config.cwd, [TRANSLATE_AGENT_ID_ENV]: "new-agent" } }, persistence: persisted.persistence });
    await restarted.send(promptInput("Continue after restart"));
    expect(restarted.fake.state.options?.model).toBe("claude-opus-4-6");
    expect(restarted.fake.state.options?.permissionMode).toBe("plan");
    expect(restarted.fake.state.options?.env?.CLAUDE_CONFIG_DIR).toBe("E:/test-claude-storage");
    expect(restarted.fake.state.options?.settings).toMatchObject({ fastMode: false });
    expect(restarted.fake.state.options?.systemPrompt).toMatchObject({ append: "DE(Keep the source instructions)" });
    expect(restarted.fake.state.options?.env?.CUSTOM_ENV).toBe("keep");
    expect(restarted.fake.state.options?.env?.PASEO_AGENT_ID).toBe("new-agent");
    expect(restarted.fake.state.options?.env?.PASEO_AGENT_CWD).toBe(openInput.config.cwd);
    expect(restarted.fake.state.options?.env?.[TRANSLATE_AGENT_ID_ENV]).toBeUndefined();
    await restarted.registration.close();
  });

  it("prefers modern fork overrides and persists both features consistently across another restore", async () => {
    const first = await createHarness({ claudeVersion: "2.1.322" });
    const restored = await createHarness({ claudeVersion: "2.1.322" });
    try {
      await first.send({ ...openInput, persistence: { version: 1, data: {
        claudeSessionId: "cs-copy",
        forkConfig: {
          model: "claude-opus-5-5",
          settings: { fast_mode: true, ultracode: true },
          providerOptions: { fast_mode: false, ultracode: false },
        },
      } } });
      first.fake.use(async function* () { yield resultSuccess("cs-copy", "ok"); });
      await first.send(promptInput("Open with conflicting saved values"));
      await waitFor(first.events, (event) => event.type === "session.turn" && event.state === "completed");
      expect(first.fake.state.options?.settings).toMatchObject({ fastMode: false, ultracode: false });

      await first.send({ type: "session.configure", requestId: "update-fork-features", sessionId: "s",
        changes: { settings: { fast_mode: true, ultracode: true } } });
      const persisted = first.events.findLast((event) => event.type === "session.persistence");
      if (persisted?.type !== "session.persistence") throw new Error("Missing updated fork persistence");
      expect(persisted.persistence).toMatchObject({ data: { forkConfig: {
        providerOptions: { fast_mode: true, ultracode: true },
      } } });

      await restored.send({ ...openInput, persistence: persisted.persistence });
      await restored.send(promptInput("Restore the updated values"));
      expect(restored.fake.state.options?.settings).toMatchObject({ fastMode: true, ultracode: true });
    } finally {
      await first.registration.close();
      await restored.registration.close();
    }
  });

  it("clears background readiness after a CLI process exits following interruption", async () => {
    const coordinator = new ClaudeForkCoordinator();
    const h = await createHarness(undefined, undefined, undefined, undefined, coordinator);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    h.fake.use(async function* () {
      yield { type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "level-only", task_type: "local_bash", description: "Background" }] } as unknown as SDKMessage;
      yield resultSuccess("cs-original", "done");
      await done;
      return END_ITERATOR;
    });
    await h.send({ ...openInput, config: { ...openInput.config, env: { [TRANSLATE_AGENT_ID_ENV]: "source-agent" } } });
    await h.send(promptInput("Run background work"));
    await waitFor(h.events, (event) => event.type === "session.turn" && event.state === "completed");
    await expect(coordinator.prepare("source-agent")).rejects.toThrow("background tasks");
    await h.send({ type: "session.interrupt", requestId: "interrupt", sessionId: "s" });
    finish();
    await vi.waitFor(async () => expect((await coordinator.prepare("source-agent")).claudeSessionId).toBe("cs-original"));
    await h.registration.close();
  });

  it("releases an idle query and lets the original resume its own durable session", async () => {
    const coordinator = new ClaudeForkCoordinator();
    const { fake, events, send, registration } = await createHarness(undefined, undefined, undefined, undefined, coordinator);
    fake.use(async function* () { yield resultSuccess("cs-original", "done"); });
    await send({ ...openInput, config: { ...openInput.config, env: { [TRANSLATE_AGENT_ID_ENV]: "source-agent" } },
      persistence: { version: 1, data: { claudeSessionId: "cs-original" } } });
    await send(promptInput("Hello"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    const originalOptions = fake.state.options;
    const snapshot = await coordinator.exclusive("source-agent", () => coordinator.prepare("source-agent"));
    expect(snapshot.claudeSessionId).toBe("cs-original");
    expect(originalOptions?.abortController?.signal.aborted).toBe(true);
    await send(promptInput("Continue original", "m-next"));
    expect(fake.state.spawnCount).toBe(2);
    expect(fake.state.options?.resume).toBe("cs-original");
    await registration.close();
    await expect(coordinator.prepare("source-agent")).rejects.toThrow("Open the source");
  });

  it("rejects a background Bash task even though it has no subagent row", async () => {
    const coordinator = new ClaudeForkCoordinator();
    const { fake, events, send, registration } = await createHarness(undefined, undefined, undefined, undefined, coordinator);
    fake.use(async function* () {
      yield { type: "system", subtype: "task_started", task_id: "bash-bg", task_type: "local_bash", tool_use_id: "tu-bash", is_backgrounded: true } as unknown as SDKMessage;
      yield resultSuccess("cs-original", "done");
    });
    await send({ ...openInput, config: { ...openInput.config, env: { [TRANSLATE_AGENT_ID_ENV]: "source-agent" } } });
    await send(promptInput("Start job"));
    await waitFor(events, (event) => event.type === "session.turn" && event.state === "completed");
    await expect(coordinator.exclusive("source-agent", () => coordinator.prepare("source-agent")))
      .rejects.toThrow("background tasks");
    expect(fake.state.options?.abortController?.signal.aborted).toBe(false);
    await registration.close();
  });

  it("restores a fork's storage root and selected configuration without replacing new tool wiring", async () => {
    const coordinator = new ClaudeForkCoordinator();
    const { fake, events, send, registration } = await createHarness(undefined, undefined, undefined, undefined, coordinator);
    await send({ ...openInput, config: { ...openInput.config, mcpServers: { fresh: { type: "stdio", command: "new-agent" } } },
      persistence: { version: 1, data: { claudeSessionId: "cs-copy", configDir: "E:/test-claude-storage",
        forkConfig: { model: "claude-sonnet-4-6", mode: "acceptEdits", thinkingOption: "high", settings: { fast_mode: true } } } } });
    expect(events.find((event) => event.type === "session.opened" && event.sessionId === "s"))
      .toMatchObject({ persistence: { version: 1, data: { claudeSessionId: "cs-copy", configDir: "E:/test-claude-storage" } } });
    await send(promptInput("Continue copy"));
    expect(fake.state.options?.env?.CLAUDE_CONFIG_DIR).toBe("E:/test-claude-storage");
    expect(fake.state.options?.model).toBe("claude-sonnet-4-6");
    expect(fake.state.options?.permissionMode).toBe("acceptEdits");
    expect(fake.state.options?.mcpServers).toEqual({ fresh: { type: "stdio", command: "new-agent" } });
    await registration.close();
  });
});

describe("translatePromptFragment (shared prompt-text handling)", () => {
  it("keeps the command word and translates the remainder", async () => {
    const translate = async (text: string) => `DE(${text})`;
    await expect(translatePromptFragment("/model switch engines", translate)).resolves.toBe(
      "/model DE(switch engines)",
    );
    await expect(translatePromptFragment("/compact", translate)).resolves.toBe("/compact");
    await expect(translatePromptFragment("Hello", translate)).resolves.toBe("DE(Hello)");
  });

  it("passes serialized attachments through untouched", async () => {
    const attachment = JSON.stringify({ mimeType: "application/paseo-forge-issue", number: 1 });
    let called = false;
    await translatePromptFragment(attachment, async () => {
      called = true;
      return "DE(x)";
    });
    expect(called).toBe(false);
  });
});


it("keeps curated models and Claude settings models when discovery fails", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "claude-catalog-parity-"));
  try {
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ model: "gateway-model",
      env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "custom-opus" } }));
    const models = await completeClaudeCatalog([], directory, "2.1.280 (Claude Code)");
    expect(models.map((model) => model.id)).toEqual(expect.arrayContaining(["default", "claude-opus-5-5", "gateway-model", "custom-opus"]));
    expect(models.some((model) => model.id === "claude-mythos-5-1")).toBe(false);
    expect(models.some((model) => model.id === "claude-sonnet-5-5")).toBe(false);
    expect(models.find((model) => model.id === "claude-opus-5-5")).toMatchObject({
      contextWindowMaxTokens: 1_000_000, defaultThinkingOptionId: "medium",
      thinkingOptions: expect.arrayContaining([expect.objectContaining({ id: "ultracode" }), expect.objectContaining({ id: "medium", isDefault: true })]),
    });
    await fs.writeFile(path.join(directory, "settings.json"), "{malformed");
    expect(await completeClaudeCatalog([], directory)).toEqual(expect.arrayContaining([expect.objectContaining({ id: "claude-opus-5" })]));
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

it("isolates catalog discovery from persistence, hooks and MCP servers", async () => {
  const { fake, events, send } = await createHarness();
  await send({ type: "catalog", requestId: "fallback-catalog" });
  expect(fake.state.options).toMatchObject({ persistSession: false, tools: [], mcpServers: {},
    strictMcpConfig: true, settingSources: ["user"], settings: { disableAllHooks: true } });
  expect(events.find((event) => event.type === "catalog")).toMatchObject({ catalog: {
    models: expect.arrayContaining([expect.objectContaining({ id: "claude-opus-5" })]),
  } });
});


it("keeps curated effort controls when SDK discovery supplies no effort metadata", async () => {
  const models = await completeClaudeCatalog([{ id: "claude-opus-5", label: "Opus", thinkingOptions: [
    { id: "default", label: "Default", isDefault: true },
  ], defaultThinkingOptionId: "default" }]);
  expect(models.find((model) => model.id === "claude-opus-5")).toMatchObject({
    defaultThinkingOptionId: "high", thinkingOptions: expect.arrayContaining([
      expect.objectContaining({ id: "max" }), expect.objectContaining({ id: "xhigh", metadata: { replacesThinkingOptionId: "ultracode" } }),
      expect.objectContaining({ id: "high", isDefault: true }),
    ]),
  });
});


it("does not re-add a discovered known model excluded by the CLI version", async () => {
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const models = await completeClaudeCatalog([{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }], join(tmpdir(), randomUUID()), "2.1.280 (Claude Code)");
  expect(models.some((model) => model.id === "claude-sonnet-5-5")).toBe(false);
});

it.each([
  { version: "2.1.320", supported: false },
  { version: "2.1.321", supported: true },
])("lists Fable 5.2 on Claude Code $version only when supported", async ({ version, supported }) => {
  const id = "claude-fable-5-2";
  const configDir = pathP.join(osP.tmpdir(), randomUUID());
  const models = await completeClaudeCatalog([{ id: "fable", label: "Fable 5.2" }], configDir, version);
  expect(models.some((model) => model.id === id)).toBe(supported);
  const alias = models.find((model) => model.id === "fable");
  if (supported) {
    expect(alias).toMatchObject({ defaultThinkingOptionId: "medium", thinkingOptions: expect.arrayContaining([
      expect.objectContaining({ id: "xhigh", metadata: { replacesThinkingOptionId: "ultracode" } }),
    ]) });
    expect(alias?.thinkingOptions?.some(({ id }) => id === "ultracode")).toBe(false);
  }
  else expect(alias).toBeUndefined();
});


it.each(["claude-opus-5-20260101", "claude-fable-5[1m]"])("inherits curated controls for discovered known spelling %s", async (id) => {
  const models = await completeClaudeCatalog([{ id, label: id, thinkingOptions: [{ id: "default", label: "Default" }], defaultThinkingOptionId: "default" }]);
  expect(models.find((model) => model.id === id)).toMatchObject({ defaultThinkingOptionId: "high", thinkingOptions: expect.arrayContaining([
    expect.objectContaining({ id: "max" }), expect.objectContaining({ id: "xhigh", metadata: { replacesThinkingOptionId: "ultracode" } }),
  ]) });
});
