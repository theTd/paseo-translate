import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** Only the host can identify a display session. Never trust a provider from a client RPC. */
export function createTranslationScope() {
  type Entry = { provider: string; generation: number };
  let generation = 0;
  const live = new Map<string, Entry>();
  const history = new Map<string, Entry>();
  const entry = (id?: string) => id ? live.get(id) ?? history.get(id) : undefined;
  const pending = new Map<string, Promise<void>>();
  return {
    record(id: string, provider: string) {
      const current = entry(id);
      pending.delete(id);
      history.delete(id);
      live.set(id, current?.provider === provider ? current : { provider, generation: ++generation });
    },
    close(id: string) {
      pending.delete(id);
      live.delete(id);
      history.delete(id);
    },
    providerFor: (id?: string) => entry(id)?.provider,
    // Resolving the same provider after close must never revive a pending route.
    scopeGeneration: (id?: string) => entry(id)?.generation ?? 0,
    async resolve(id: string | undefined, context: PluginHandlerContext) {
      if (!id || live.has(id) || history.has(id)) return;
      const existing = pending.get(id);
      if (existing) return existing;
      const lookup = Promise.resolve().then(async () => {
        const source = await context.paseo.agents.ref(id).refresh();
        if (source && pending.get(id) === lookup) {
          history.set(id, { provider: source.agent.provider, generation: ++generation });
          if (history.size > 512) history.delete(history.keys().next().value!);
        }
      }).catch(() => {
        // A missing or inaccessible agent keeps the first endpoint only.
      }).finally(() => {
        if (pending.get(id) === lookup) pending.delete(id);
      });
      pending.set(id, lookup);
      return lookup;
    },
  };
}
