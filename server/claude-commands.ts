import { createHash } from "node:crypto";
import type { Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderCommand } from "@getpaseo/plugin/server/provider";
import type { ClaudeQueryFactory, CommandInfoLike } from "./claude-provider";
import { ClaudeMessageInput } from "./claude-message-input";

const PROBE_TIMEOUT_MS = 12_000;
const QUEUE_TIMEOUT_MS = 12_000;
const EXIT_GRACE_MS = 60_000;
const CACHE_TTL_MS = 60_000;
const CACHE_LIMIT = 32;
const CONCURRENT_PROBES = 4;

// Match native Paseo's Claude composer classification. The SDK reports a flat list.
const ROOT_COMMANDS = new Set([
  "clear", "compact", "context", "debug", "extra-usage", "heapdump",
  "init", "loop", "schedule", "usage",
]);

// Older Paseo SDK types omit kind. Newer hosts read it, while older hosts ignore it.
type ComposerCommand = ProviderCommand & { kind: "command" | "skill" };
const REWIND: ComposerCommand = {
  name: "rewind",
  description: "Rewind tracked files to a previous user message",
  argumentHint: "[user_message_uuid]",
  kind: "command",
};

export function normalizeClaudeCommands(commands: readonly CommandInfoLike[]): ComposerCommand[] {
  const seen = new Map([[REWIND.name, REWIND]]);
  for (const command of commands) {
    if (!command || typeof command.name !== "string" || !command.name ||
      command.name.startsWith("__") || seen.has(command.name)) continue;
    seen.set(command.name, {
      name: command.name,
      description: typeof command.description === "string" ? command.description : "",
      ...(typeof command.argumentHint === "string" && command.argumentHint
        ? { argumentHint: command.argumentHint } : {}),
      kind: ROOT_COMMANDS.has(command.name) ? "command" : "skill",
    });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

interface CommandProbeOptions {
  cwd: string;
  env: NonNullable<Options["env"]>;
  executable: string | null;
  model: string | null;
  additionalDirectories?: string[];
  pluginDir?: string;
  enabledPlugins?: Settings["enabledPlugins"];
}

export function createClaudeCommandDiscovery(queryFactory: ClaudeQueryFactory) {
  const cached = new Map<string, { until: number; commands: ComposerCommand[] }>();
  const pending = new Map<string, Promise<ComposerCommand[]>>();
  const running = new Set<Promise<void>>();

  async function runProbe(options: CommandProbeOptions) {
    const deadline = Date.now() + QUEUE_TIMEOUT_MS;
    while (running.size >= CONCURRENT_PROBES) {
      const exited = await beforeTimeout(Promise.race(running).then(() => true), deadline - Date.now());
      if (!exited) return null;
    }
    return probeCommands(queryFactory, options, running);
  }

  return (options: CommandProbeOptions): Promise<ComposerCommand[]> => {
    const env = { ...process.env, ...options.env };
    delete env.PASEO_AGENT_ID;
    delete env.PASEO_AGENT_CWD;
    delete env.PASEO_WORKSPACE_ID;
    const key = createHash("sha256").update(JSON.stringify({
      ...options, env: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
    })).digest("hex");
    const hit = cached.get(key);
    if (hit && hit.until > Date.now()) return Promise.resolve(hit.commands);
    const existing = pending.get(key);
    if (existing) return existing;
    const request = runProbe({ ...options, env }).then((commands) => {
      if (commands === null) {
        // Prefer a recent catalog over losing suggestions on a transient refresh failure.
        return hit && hit.until + CACHE_TTL_MS > Date.now() ? hit.commands : [REWIND];
      }
      cached.delete(key);
      if (cached.size >= CACHE_LIMIT) {
        const oldest = cached.keys().next();
        if (!oldest.done) cached.delete(oldest.value);
      }
      cached.set(key, { until: Date.now() + CACHE_TTL_MS, commands });
      return commands;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  };
}

async function probeCommands(
  queryFactory: ClaudeQueryFactory,
  options: CommandProbeOptions,
  running: Set<Promise<void>>,
) {
  const input = new ClaudeMessageInput();
  try {
    const query = queryFactory({ prompt: input.iterable, options: {
      cwd: options.cwd,
      env: options.env,
      model: options.model ?? undefined,
      additionalDirectories: options.additionalDirectories,
      pathToClaudeCodeExecutable: options.executable ?? undefined,
      settingSources: ["user", "project", "local"],
      settings: { disableAllHooks: true, ...(options.enabledPlugins && { enabledPlugins: options.enabledPlugins }) },
      ...(options.pluginDir && { extraArgs: { "plugin-dir": options.pluginDir } }),
      persistSession: false,
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      permissionMode: "dontAsk",
    } });
    const ended = (async () => {
      for await (const _ of query) { /* Drain the temporary query until it exits. */ }
    })().catch(() => undefined);
    running.add(ended);
    // Finish stdin first so the CLI can finish writing a refreshed OAuth token.
    const closeTimer = setTimeout(() => {
      try { query.close?.(); } catch { /* Cleanup must not crash the plugin worker. */ }
    }, PROBE_TIMEOUT_MS + EXIT_GRACE_MS);
    closeTimer.unref();
    void ended.then(() => {
      running.delete(ended);
      clearTimeout(closeTimer);
    });
    const commands = await beforeTimeout(query.supportedCommands?.(), PROBE_TIMEOUT_MS);
    return commands?.length ? normalizeClaudeCommands(commands) : null;
  } catch {
    return null;
  } finally {
    input.close();
  }
}

async function beforeTimeout<T>(promise: Promise<T> | undefined, duration: number): Promise<T | undefined> {
  if (!promise) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), duration); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
