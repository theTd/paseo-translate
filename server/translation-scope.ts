import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { TRANSLATE_CLAUDE_PROVIDER_ID, TRANSLATE_PROVIDER_IDS, type TranslateSettingsValues } from "../shared/translate";

export function usesEndpointOrder(provider: string | undefined, settings: TranslateSettingsValues): boolean {
  return provider === TRANSLATE_CLAUDE_PROVIDER_ID ||
    (settings.endpointOrderScope !== "claude" && TRANSLATE_PROVIDER_IDS.some(id => id === provider));
}

/** Only the host can identify a display session. Never trust a provider from a client RPC. */
export function createTranslationScope() {
  const live = new Map<string, string>();
  const history = new Map<string, string>();
  return {
    record(id: string, provider: string) {
      history.delete(id);
      live.set(id, provider);
    },
    close(id: string) {
      live.delete(id);
    },
    providerFor: (id?: string) => id ? live.get(id) ?? history.get(id) : undefined,
    async resolve(id: string | undefined, context: PluginHandlerContext) {
      if (!id || live.has(id) || history.has(id)) return;
      try {
        const source = await context.paseo.agents.ref(id).refresh();
        if (source && !live.has(id)) {
          history.set(id, source.agent.provider);
          if (history.size > 512) history.delete(history.keys().next().value!);
        }
      } catch {
        // A missing or inaccessible agent keeps the original endpoint only.
      }
    },
  };
}
