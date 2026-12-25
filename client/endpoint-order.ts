import { GOOGLE_NMT_URL, googleLanguagePair, validGoogleModel, translateSettings, type TranslateSettingsValues } from "../shared/translate";

export type FallbackEndpoint = NonNullable<TranslateSettingsValues["fallbackEndpoints"]>[number];
export type FallbackDraft = FallbackEndpoint & { rowId: number; keyVersion: number; lastLlmModel?: string };
type Order = (FallbackDraft | null)[];

// null represents the existing endpoint. Never copy its credentials to another row.
export function loadOrder(values: Pick<TranslateSettingsValues, "fallbackEndpoints" | "primaryPosition">): Order {
  const rows: Order = (values.fallbackEndpoints ?? []).map((endpoint, rowId) => ({ ...endpoint, rowId, keyVersion: 0 }));
  rows.splice(Math.max(0, values.primaryPosition ?? 0), 0, null);
  return rows;
}

export function moveRow(rows: Order, from: number, to: number): Order {
  if (from === to || !(from in rows) || !(to in rows)) return rows;
  const next = [...rows];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function saveOrder(rows: Order) {
  return {
    primaryPosition: rows.indexOf(null),
    fallbackEndpoints: rows.filter(row => row !== null).map(({ rowId, keyVersion, lastLlmModel, name, ...endpoint }) =>
      name?.trim() ? { ...endpoint, name: name.trim() } : endpoint),
  };
}

// Only derive automatic names from the service hostname. Paths, query strings and userinfo can contain secrets.
export function endpointLabel(row: FallbackDraft | null, originalUrl: string, placeholder: string): string {
  if (row?.name?.trim()) return row.name.trim();
  if (row?.protocol === "google-nmt") return row.model === "nmt" ? "Google NMT" : "Google Translation LLM";
  try {
    const url = new URL(row?.baseUrl ?? originalUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return placeholder;
    if (url.protocol === "https:" && url.host === "api.openai.com") return "OpenAI";
    if (url.protocol === "https:" && url.host === "generativelanguage.googleapis.com") return "Gemini";
    return url.host || placeholder;
  } catch {
    return placeholder;
  }
}

export function editRow(entry: FallbackDraft, rendered: FallbackDraft, changes: Partial<FallbackEndpoint>): FallbackDraft {
  // Late events from an unmounted field must never restore a previous destination's credentials.
  if (entry.rowId !== rendered.rowId || entry.protocol !== rendered.protocol) return entry;
  // Ignore a late project edit after the user switched back to NMT.
  if (entry.protocol === "google-nmt" && changes.model !== undefined &&
      entry.keyVersion !== rendered.keyVersion) return entry;
  if (changes.apiKey !== undefined &&
      (entry.keyVersion !== rendered.keyVersion || entry.baseUrl !== rendered.baseUrl)) return entry;
  const next = { ...entry, ...changes };
  const isNmt = next.protocol === "google-nmt";
  const changedService = (entry.protocol === "google-nmt") !== isNmt;
  if (isNmt && !changedService && (entry.model === "nmt") !== (next.model === "nmt")) {
    // Invalidate events from the previous editor even on LLM → NMT → LLM.
    next.keyVersion++;
    if (next.model === "nmt") next.lastLlmModel = entry.model;
  }
  if (changedService) {
    delete next.lastLlmModel;
    next.baseUrl = isNmt ? GOOGLE_NMT_URL : "";
    next.model = isNmt ? "nmt" : "";
  }
  if (next.baseUrl !== entry.baseUrl || changedService) {
    next.apiKey = "";
    next.keyVersion++;
  }
  return next;
}

export function endpointError(row: FallbackDraft | null, draft: {
  endpointBaseUrl: string; endpointModel: string; userLanguage: string; agentLanguage: string;
}) {
  if (!row) return draft.endpointBaseUrl.trim() && draft.endpointModel.trim() ? null : "invalidEndpoint";
  if (row.protocol === "google-nmt" && !validGoogleModel(row.model)) return "invalidProject";
  if (row.protocol === "google-nmt" && (!row.apiKey.trim() || !googleLanguagePair({ source: draft.userLanguage, target: draft.agentLanguage }))) {
    return "invalidNmt";
  }
  return translateSettings.schema.shape.fallbackEndpoints.safeParse([row]).success ? null : "invalidFallback";
}
