import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { TRANSLATE_CLAUDE_PROVIDER_ID } from "../shared/translate";

/** Only the host can identify an agent. History lookups never evict live sessions. */
export function createTranslationScope() {
  const live = new Set<string>();
  const history = new Map<string, boolean>();
  return {
    record(id: string, provider: string) {
      history.delete(id);
      if (provider === TRANSLATE_CLAUDE_PROVIDER_ID) live.add(id);
      else live.delete(id);
    },
    close(id: string) {
      live.delete(id);
    },
    allowFallback: (id?: string) => !!id && (live.has(id) || history.get(id) === true),
    async resolve(id: string | undefined, context: PluginHandlerContext) {
      if (!id || live.has(id) || history.has(id)) return;
      try {
        const source = await context.paseo.agents.ref(id).refresh();
        if (source && !live.has(id)) {
          history.set(id, source.agent.provider === TRANSLATE_CLAUDE_PROVIDER_ID);
          if (history.size > 512) history.delete(history.keys().next().value!);
        }
      } catch {
        // A missing or inaccessible agent keeps the primary endpoint only.
      }
    },
  };
}
