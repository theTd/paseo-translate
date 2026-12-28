import { tmpdir } from "node:os";
import path from "node:path";
import { lstat } from "node:fs/promises";
import { resolveSettings, type SDKMessage, type SDKUserMessage, type Options } from "@anthropic-ai/claude-agent-sdk";
import { resolveClaudeConfigDir } from "./claude-project-dir";
import { LlmRequestCanceledError } from "./llm-client";
import { withTimeout } from "./with-timeout";
import type { TranslationBackend, TranslationBackendRequest } from "./translation-backend";

// Do not forward the daemon's environment (including unrelated provider keys).
const launchKeys = new Set([
  "HOME", "USER", "USERPROFILE", "PATH", "Path", "SystemRoot", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP", "LANG",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
]);

function hasHelper(settings: Record<string, unknown>): boolean {
  return Boolean(settings.apiKeyHelper || settings.proxyAuthHelper || settings.otelHeadersHelper ||
    settings.customHeadersHelper || settings.awsCredentialExport ||
    settings.awsAuthRefresh || settings.gcpAuthRefresh || settings.policyHelper || settings.policyHelpers);
}

/** Keep the main account, without executing helpers or importing project instructions. */
export async function resolveHiddenOptions(
  cwd: string, sessionEnv: Record<string, string>, settings: Record<string, unknown>,
  extraArgs: Options["extraArgs"], model: string | null, executable: string | null,
): Promise<Options> {
  const unsupported = () => new Error("Cannot isolate the Claude account for translation");
  function normalize(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (process.platform !== "win32") return env;
    // Windows treats names as case-insensitive. Never guess between conflicting aliases.
    const result: NodeJS.ProcessEnv = Object.create(null);
    for (const [key, value] of Object.entries(env)) {
      const name = key.toUpperCase();
      if (name in result && result[name] !== value) throw unsupported();
      result[name] = value;
    }
    return result;
  }
  const env = normalize({ ...process.env, ...sessionEnv });
  const configDir = path.resolve(cwd, env.CLAUDE_CONFIG_DIR || resolveClaudeConfigDir());
  const custom = configDir !== path.resolve(resolveClaudeConfigDir());
  // The SDK can skip cached remote policy and only reads the daemon user
  // directory. Decline either uninspected source without reading its contents.
  const unchecked = ["remote-settings.json"];
  if (custom) unchecked.push("settings.json");
  for (const file of unchecked) {
    const present = await lstat(path.join(configDir, file)).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (present) throw unsupported();
  }
  if (extraArgs && ("settings" in extraArgs || "setting-sources" in extraArgs || "managed-settings" in extraArgs)) throw unsupported();
  const resolved = await withTimeout(resolveSettings({
    cwd, settingSources: custom ? ["project", "local"] : ["user", "project", "local"],
  }), 2000, "Claude account resolution timed out");
  // Managed policy still applies with settingSources: [] and can override
  // disableAllHooks. The CLI can also execute per-platform policyHelpers.
  if (resolved.effective.forceRemoteSettingsRefresh || settings.forceRemoteSettingsRefresh) throw unsupported();
  if (resolved.sources.some(({ source, settings }) => source === "managed" &&
      (settings.forceRemoteSettingsRefresh || settings.disableAllHooks === false || (settings.hooks && settings.disableAllHooks !== true) ||
       hasHelper(settings)))) throw unsupported();
  // Never promote untrusted project settings to privileged CLI launch flags.
  if (resolved.sources.some(({ source, settings }) =>
    (source === "project" || source === "local") && (settings.env || settings.apiKeyHelper || settings.model)
  )) throw unsupported();
  const effective = { ...resolved.effective, ...settings };
  if (hasHelper(effective)) throw unsupported();
  const inline = normalize({ ...resolved.effective.env, ...(settings.env as Record<string, string> | undefined) });
  function select(input: NodeJS.ProcessEnv): Record<string, string> {
    const selected: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined) continue;
      if (key === "CLAUDE_CODE_HOST_CREDS_FILE" || key === "CLAUDE_CODE_HOST_AUTH_ENV_VAR" ||
          key === "CLAUDE_CODE_CUSTOM_OAUTH_URL" || key === "CLAUDE_CODE_REMOTE_SETTINGS_PATH" ||
          key === "CLAUDE_CODE_MANAGED_SETTINGS_PATH" || key === "CLAUDE_CODE_MOCK_REMOTE_SETTINGS") throw unsupported();
      if (launchKeys.has(key)) selected[key] = value;
      else if (/^(CLAUDE_CODE_USE_|ANTHROPIC_.*(BASE_URL|AUTH|TOKEN$|API_KEY)|CLAUDE_CODE_OAUTH_)/.test(key)) {
        throw unsupported();
      }
    }
    return selected;
  }
  if (inline.CLAUDE_CONFIG_DIR || inline.HOME || inline.USERPROFILE) throw unsupported();
  return {
    cwd: tmpdir(),
    env: { ...select(env), CLAUDE_CONFIG_DIR: configDir },
    settings: { env: select(inline), model: effective.model },
    ...(model !== null ? { model } : {}),
    ...(executable !== null ? { pathToClaudeCodeExecutable: executable } : {}),
  };
}

interface ClaudeQuery extends AsyncIterable<SDKMessage> {
  close?(): void;
}

/** Each request runs in a tool-free query owned by one open provider session. */
export function createClaudeHiddenTranslationBackend(options: {
  queryFactory(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): ClaudeQuery;
  optionsFactory(): Options | Promise<Options>;
}): TranslationBackend {
  const lifetime = new AbortController();

  async function run(request: TranslationBackendRequest): Promise<string> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (request.signal.aborted || lifetime.signal.aborted) throw new LlmRequestCanceledError();
    request.signal.addEventListener("abort", abort, { once: true });
    lifetime.signal.addEventListener("abort", abort, { once: true });
    let query: ClaudeQuery | undefined;
    try {
      const pending = options.optionsFactory();
      const base = pending instanceof Promise ? await pending : pending;
      if (controller.signal.aborted) throw new LlmRequestCanceledError();
      query = options.queryFactory({
        prompt: { async *[Symbol.asyncIterator]() { yield toUserMessage(request.messages); } },
        options: {
          ...base,
          systemPrompt: request.messages.find((message) => message.role === "system")?.content,
          abortController: controller,
          persistSession: false,
          maxTurns: 1,
          tools: [],
          skills: [],
          strictMcpConfig: true,
          mcpServers: {},
          canUseTool: async () => ({ behavior: "deny", message: "Translation has no tools" }),
          settingSources: [],
          settings: { ...(typeof base.settings === "object" ? base.settings : {}), disableAllHooks: true },
          permissionMode: "dontAsk",
        },
      });
      let text = "";
      for await (const message of query) {
        if (controller.signal.aborted) throw new LlmRequestCanceledError();
        if (isUnsafeMessage(message)) throw new Error("Claude translation session emitted a tool or permission event");
        if (message.type === "result") {
          if (message.subtype !== "success" || message.is_error) throw new Error("Claude translation failed");
          // The SDK normally repeats the assistant text in its terminal result.
          const translated = (message.result || text).trim();
          if (!translated) throw new Error("Claude translation returned no text");
          if (!text) request.onDelta?.(translated);
          return translated;
        }
        const delta = messageText(message);
        if (delta) { text += delta; request.onDelta?.(delta); }
      }
      throw new Error("Claude translation ended without a result");
    } catch (error) {
      if (controller.signal.aborted) throw new LlmRequestCanceledError();
      throw error;
    } finally {
      request.signal.removeEventListener("abort", abort);
      lifetime.signal.removeEventListener("abort", abort);
      query?.close?.();
    }
  }

  return {
    kind: "claude",
    closedSignal: lifetime.signal,
    complete: run,
    stream: run,
    close: async () => lifetime.abort(),
  };
}

function isUnsafeMessage(message: SDKMessage): boolean {
  const value = message as unknown as { type?: unknown; message?: { content?: unknown } };
  if (value.type === "permission_request" || value.type === "tool_use" || value.type === "tool_result") return true;
  const content = value.message?.content;
  return Array.isArray(content) && content.some((block) =>
    typeof block === "object" && block !== null && ["tool_use", "tool_result", "server_tool_use"].includes(String((block as { type?: unknown }).type)),
  );
}

function toUserMessage(messages: readonly { role: string; content: string }[]): SDKUserMessage {
  const text = messages.filter((message) => message.role !== "system")
    .map((message) => `${message.role}:\n${message.content}`).join("\n\n");
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "translation" } as SDKUserMessage;
}

function messageText(message: SDKMessage): string {
  const value = message as unknown as { type?: string; result?: unknown; message?: { content?: unknown } };
  if (value.type !== "assistant") return "";
  const content = value.message?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((block): block is { type: "text"; text: string } =>
    typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string",
  ).map((block) => block.text).join("");
}
