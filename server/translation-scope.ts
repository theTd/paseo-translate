import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** Only the host can identify a display session. Never trust a provider from a client RPC. */
export function createTranslationScope() {
  const live = new Map<string, string>();
  const history = new Map<string, string>();
  const pending = new Map<string, Promise<void>>();
  return {
    record(id: string, provider: string) {
      pending.delete(id);
      history.delete(id);
      live.set(id, provider);
    },
    close(id: string) {
      pending.delete(id);
      live.delete(id);
      history.delete(id);
    },
    providerFor: (id?: string) => id ? live.get(id) ?? history.get(id) : undefined,
    async resolve(id: string | undefined, context: PluginHandlerContext) {
      if (!id || live.has(id) || history.has(id)) return;
      const existing = pending.get(id);
      if (existing) return existing;
      const lookup = Promise.resolve().then(async () => {
        const source = await context.paseo.agents.ref(id).refresh();
        if (source && pending.get(id) === lookup) {
          history.set(id, source.agent.provider);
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
