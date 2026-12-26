import {
  GOOGLE_NMT_URL, endpointSchema, isSecureEndpointUrl, validApiKey, validGoogleModel, type TranslationEndpoint,
} from "../shared/translate";

export type EndpointDraft = TranslationEndpoint & { rowId: number; keyVersion: number; lastLlmModel?: string; placeholder?: true };

export const AI_STUDIO_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";

// A key hint must describe the selected destination, even while editing a draft.
export function isAiStudioEndpoint(row: Pick<TranslationEndpoint, "protocol" | "baseUrl">): boolean {
  if (row.protocol !== "chat-completions") return false;
  try {
    return new URL(row.baseUrl).href.replace(/\/+$/, "") + "/" === AI_STUDIO_URL;
  } catch {
    return false;
  }
}

export function newEndpoint(rowId: number): EndpointDraft {
  return { rowId, keyVersion: 0, baseUrl: "", apiKey: "", model: "", protocol: "responses" };
}

export function loadOrder(endpoints: readonly TranslationEndpoint[]): EndpointDraft[] {
  return endpoints.length
    ? endpoints.map((endpoint, rowId) => ({ ...endpoint, rowId, keyVersion: 0 }))
    : [{ ...newEndpoint(0), placeholder: true }];
}

export function removeRow(rows: EndpointDraft[], id: number, nextId: number): EndpointDraft[] {
  const remaining = rows.filter(row => row.rowId !== id);
  return remaining.length ? remaining : [{ ...newEndpoint(nextId), placeholder: true }];
}

// Only a fresh form or explicit removal can save an empty list. An existing
// service with cleared fields must still fail validation rather than disappear.
export function emptyOrder(rows: EndpointDraft[]): boolean {
  const [row] = rows;
  return rows.length === 1 && !!row.placeholder && !row.baseUrl.trim() &&
    !row.model.trim() && !row.apiKey && !row.name?.trim();
}

export function moveRow(rows: EndpointDraft[], from: number, to: number): EndpointDraft[] {
  if (from === to || !(from in rows) || !(to in rows)) return rows;
  const next = [...rows];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export function saveOrder(rows: EndpointDraft[]): TranslationEndpoint[] {
  if (emptyOrder(rows)) return [];
  return rows.map(({ rowId, keyVersion, lastLlmModel, placeholder, name, ...endpoint }) =>
    name?.trim() ? { ...endpoint, name: name.trim() } : endpoint);
}

// Only derive automatic names from the service hostname. Paths, query strings and userinfo can contain secrets.
export function endpointLabel(row: TranslationEndpoint, placeholder: string): string {
  if (row.name?.trim()) return row.name.trim();
  if (row.protocol === "google-nmt") return row.model === "nmt" ? "Google NMT" : "Google Translation LLM";
  try {
    const url = new URL(row.baseUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return placeholder;
    if (url.protocol === "https:" && url.host === "api.openai.com") return "OpenAI";
    if (url.protocol === "https:" && url.host === "generativelanguage.googleapis.com") return "Gemini";
    return url.host || placeholder;
  } catch {
    return placeholder;
  }
}

export function editRow(entry: EndpointDraft, rendered: EndpointDraft, changes: Partial<TranslationEndpoint>): EndpointDraft {
  // A late event from an unmounted field must not restore another destination's credentials or options.
  if (entry.rowId !== rendered.rowId || entry.protocol !== rendered.protocol) return entry;
  if (changes.baseUrl === undefined &&
      (entry.keyVersion !== rendered.keyVersion || entry.baseUrl !== rendered.baseUrl)) return entry;
  const next = { ...entry, ...changes };
  const isGoogle = next.protocol === "google-nmt";
  const changedService = (entry.protocol === "google-nmt") !== isGoogle;
  if (isGoogle && !changedService && (entry.model === "nmt") !== (next.model === "nmt")) {
    // Invalidate events from the previous editor even on LLM → NMT → LLM.
    next.keyVersion++;
    if (next.model === "nmt") next.lastLlmModel = entry.model;
  }
  if (changedService) {
    delete next.lastLlmModel;
    next.baseUrl = isGoogle ? GOOGLE_NMT_URL : "";
    next.model = isGoogle ? "nmt" : "";
  }
  if (next.baseUrl !== entry.baseUrl || changedService) {
    next.apiKey = "";
    delete next.fastMode;
    delete next.reasoningEffort;
    next.keyVersion++;
  }
  return next;
}

export function endpointError(row: EndpointDraft, saved: readonly TranslationEndpoint[] = []) {
  if (row.protocol === "google-nmt") {
    if (!validGoogleModel(row.model)) return "invalidProject";
    if (!row.apiKey.trim()) return "invalidGoogleKey";
  }
  if (!validApiKey(row.apiKey.trim())) return "invalidApiKey";
  if (!endpointSchema.safeParse(row).success) return "invalidEndpoint";
  // A saved LAN endpoint can be moved without granting new rows the same exception.
  if (!isSecureEndpointUrl(row.baseUrl.trim()) && saved[row.rowId]?.baseUrl !== row.baseUrl.trim()) return "invalidEndpoint";
  return null;
}
