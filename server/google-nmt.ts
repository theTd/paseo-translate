import { GOOGLE_NMT_URL, validGoogleModel, googleLanguagePair, type LanguagePair, type TranslationEndpoint } from "../shared/translate";
import {
  EndpointUnavailable, httpError, InvalidCompletionError, LlmRequestCanceledError, readBoundedResponseText,
} from "./llm-client";

export interface TranslationSource {
  texts: readonly string[];
  pair: LanguagePair;
  /** Only display batches have a positional consumer. */
  batch?: {
    messages(index: number): import("./llm-client").ChatMessage[];
    accept(rows: (string | Error)[], producers: TranslationEndpoint[]): void;
  };
}

// Keep opaque spans local. Translate prose in complete lines so the service
// can move an identifier to a different place in the translated sentence.
const literal = /\x60+[^\x60\r\n]*\x60+|https?:\/\/[^\s)\]]+|!?\[[^\[\]]*\]\([^()]*\)|(?:\b[\w.-]{1,256})?\/[\w.\/-]+|--[\w-]+|\b[a-zA-Z0-9]+(?:[_.][a-zA-Z0-9]+)+\b|\b[a-z]+[A-Z]\w*\b|\*\*|~~|__|\|/g;

function plan(texts: readonly string[], batch: boolean, maxChars: number) {
  const queries: string[] = [];
  const used = new Set(texts.flatMap(text => text.match(/__PT[0-9]+_/g) ?? []));
  let id = 0;
  while (used.has("__PT" + id + "_")) id++;
  const prefix = "__PT" + id + "_";
  const token = new RegExp(prefix + "([0-9]+)__", "g");
  const lines = texts.map(text => {
    let fence = "";
    return text.split(/(\r\n|\r|\n)/).map(line => {
      const boundary = /^\s*(\x60{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (boundary?.startsWith(fence) && line.trim() === boundary) fence = "";
        return () => line;
      }
      if (boundary) { fence = boundary; return () => line; }
      if (!line.trim()) return () => line;
      // Four spaces also occur in ordinary nested lists. Preserve code-like
      // indentation, but do not silently skip prose.
      if (/^(?: {4}|\t)/.test(line) && !/\p{Script=Han}/u.test(line) &&
          /^\s*(?:[{}]|(?:const|let|var|def|class|function)\s|[\w.]+(?:\s*=|\())/.test(line)) return () => line;
      const start = /^\s*(?:(?:#+|>|[-+*]|\d+[.)])\s+)*/.exec(line)![0];
      const body = line.slice(start.length).trimEnd();
      const end = line.slice(start.length + body.length);
      const originals: string[] = [];
      const masked = body.replace(literal, part => prefix + (originals.push(part) - 1) + "__");
      if (!/[\p{L}]/u.test(masked.replace(token, ""))) return () => line;
      if (Buffer.byteLength(JSON.stringify(masked)) >= 94_000 ||
          (masked.length > maxChars && Array.from(masked).length > maxChars)) {
        const error = new InvalidCompletionError("Line exceeds the Google Cloud Translation request limit");
        if (!batch) throw error;
        return () => { throw error; };
      }
      const index = queries.push(masked) - 1;
      return (answers: string[]) => {
        const seen = new Set<number>();
        const answer = answers[index]?.trim();
        if (!answer || /[\r\n]/.test(answer)) throw invalid();
        const restored = answer.replace(token, (_, raw: string) => {
          const n = Number(raw);
          if (String(n) !== raw || n >= originals.length || seen.has(n)) throw invalid();
          seen.add(n);
          return originals[n];
        });
        if (seen.size !== originals.length || restored.includes(prefix)) throw invalid();
        return start + restored + end;
      };
    });
  });
  return { queries, restore: (answers: string[], failure?: Error) => lines.map(parts => {
    try { return parts.map(part => part(answers)).join(""); }
    catch { return failure ?? invalid(); }
  }) };
}

// Basic v2 uses 403 both for access denial and for exhausted quota.
function isGoogleQuota(body: string): boolean {
  try {
    const error = JSON.parse(body)?.error;
    return /^(?:Daily Limit Exceeded|User Rate Limit Exceeded)\.?$/i.test(error?.message) ||
      (Array.isArray(error?.errors) && error.errors.some((entry: { reason?: string }) =>
        entry?.reason === "dailyLimitExceeded" || entry?.reason === "userRateLimitExceeded"));
  } catch {
    return false;
  }
}

function invalid() {
  return new InvalidCompletionError("Google Cloud Translation did not preserve the translation structure");
}

/** Google Basic v2 is unary. Keep every chunk private until the complete result validates. */
export async function translateGoogle(input: TranslationSource,
  { apiKey, model }: { apiKey: string; model: string }, deadline: number,
  signal: AbortSignal | undefined, fetchFn: typeof fetch = fetch,
  stillEnabled?: () => Promise<boolean>): Promise<(string | Error)[]> {
  const pair = googleLanguagePair(input.pair);
  if (!pair || !apiKey || !validGoogleModel(model)) throw new InvalidCompletionError("Invalid Google Cloud Translation settings");
  if (signal?.aborted) throw new LlmRequestCanceledError();
  // Apply the conservative Translation LLM character limit alongside v2 byte limits.
  const maxChars = model === "nmt" ? Infinity : 30_000;
  const { queries, restore } = plan(input.texts, !!input.batch, maxChars);
  const base = { ...pair, model, format: "text" };
  const chunks: string[][] = [];
  let bytes = 0;
  let chars = 0;
  for (const text of queries) {
    const size = Buffer.byteLength(JSON.stringify(text)) + 1;
    const count = model === "nmt" ? 0 : Array.from(text).length;
    if (!chunks.length || chunks[chunks.length - 1].length === 128 ||
        bytes + size > 94_000 || chars + count > maxChars) {
      chunks.push([]);
      bytes = 0;
      chars = 0;
    }
    chunks[chunks.length - 1].push(text);
    bytes += size;
    chars += count;
  }
  const answers: string[] = [];
  let failure: Error | undefined;
  for (const q of chunks) {
    // The router checked the first chunk. A settings edit can revoke later chunks.
    if (answers.length && stillEnabled && !(await stillEnabled())) {
      failure = new EndpointUnavailable("Translation settings changed", "settings changed", "service");
      break;
    }
    if (signal?.aborted) throw new LlmRequestCanceledError();
    const ms = deadline - Date.now();
    if (ms <= 0) { failure = new EndpointUnavailable("Google Cloud Translation timed out", "timeout", "transport"); break; }
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timer = setTimeout(stop, ms);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const response = await fetchFn(GOOGLE_NMT_URL, {
        method: "POST", redirect: "manual",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({ ...base, q }), signal: controller.signal as RequestInit["signal"],
      });
      const body = await readBoundedResponseText(response);
      if (response.status === 403 && isGoogleQuota(body)) {
        throw new EndpointUnavailable("Google Cloud Translation quota exceeded", "quota", "quota");
      }
      if (!response.ok) throw httpError(response.status, body);
      let rows: unknown;
      try { rows = JSON.parse(body)?.data?.translations; } catch { throw invalid(); }
      if (!Array.isArray(rows) || rows.length !== q.length) throw invalid();
      for (const row of rows) {
        // v2 can shorten the full resource name to "translation-llm".
        const text = row?.translatedText;
        answers.push(typeof text === "string" ? text : "");
      }
    } catch (error) {
      if (signal?.aborted) throw new LlmRequestCanceledError();
      failure = error instanceof EndpointUnavailable || error instanceof InvalidCompletionError ||
        (error instanceof Error && /^Translation endpoint returned HTTP \d+$/.test(error.message)) ? error :
        new EndpointUnavailable("Google Cloud Translation request failed", controller.signal.aborted ? "timeout" : "network", "transport");
      break;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      controller.abort();
    }
  }
  if (signal?.aborted) throw new LlmRequestCanceledError();
  const results = restore(answers, failure);
  if (!input.batch) {
    const error = results.find(item => item instanceof Error);
    if (error) throw error;
  }
  return results;
}
