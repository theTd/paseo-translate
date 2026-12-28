import { GOOGLE_NMT_URL, assertValidApiKey, validGoogleModel, googleLanguagePair, type LanguagePair, type TranslationEndpoint } from "../shared/translate";
import {
  EndpointUnavailable, httpError, InvalidCompletionError, LlmRequestCanceledError, readBoundedResponseText,
} from "./llm-client";

export interface TranslationSource {
  texts: readonly string[];
  pair: LanguagePair;
  /** Only display batches have a positional consumer. */
  batch?: {
    nonce?: string;
    messages(index: number): import("./llm-client").ChatMessage[];
    accept(rows: (string | Error)[], producers: TranslationEndpoint[]): void;
  };
}

// Keep opaque spans local. Translate prose in complete lines so the service
// can move an identifier to a different place in the translated sentence.
function backslashStart(text: string, index: number) {
  while (index > 0 && text[index - 1] === "\\") index--;
  return index;
}

function codeEnds(text: string) {
  // A code span ends at the next run of exactly the same width. Index
  // runs once so an unmatched opener never rescans the rest of the line.
  const next = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const match of Array.from(text.matchAll(/\x60+/g)).reverse()) {
    const width = match[0].length;
    // A backslash is literal inside a span. Outside, an odd number
    // of backslashes escapes only the first tick of a potential opener.
    const slashes = match.index - backslashStart(text, match.index);
    const opener = width - slashes % 2;
    const end = next.get(opener);
    if (end !== undefined) ends.set(match.index, end);
    next.set(width, match.index + width);
  }
  return ends;
}

// Only split prose at line breaks outside code spans. Block boundaries
// interrupt inline parsing, so fence markers never pair with prose.
function appendProse(parts: string[], text: string) {
  const ends = codeEnds(text);
  const delimiter = /\x60+|\r\n|\r|\n/g;
  let cursor = 0;
  for (let match; (match = delimiter.exec(text)); ) {
    if (match[0][0] === "`") {
      delimiter.lastIndex = ends.get(match.index) ?? delimiter.lastIndex;
    } else {
      parts.push(text.slice(cursor, match.index), match[0]);
      cursor = delimiter.lastIndex;
    }
  }
  parts.push(text.slice(cursor));
}

function maskInline(text: string, save: (value: string) => string): string {
  const ends = codeEnds(text);
  const literal = /\x60+|!?\[([^\[\]]*)\]\((?:[^()]|\([^()]*\))*\)|https?:\/\/[^\s)\]\x60]+|(?:\b[\w.-]{1,256})?\/[\w.\/-]+|--[\w-]+|\b[a-zA-Z0-9]+(?:[_.][a-zA-Z0-9]+)+\b|\b[a-z]+[A-Z]\w*\b|\*\*|~~|__|\|/g;
  let masked = "";
  let cursor = 0;
  for (let match; (match = literal.exec(text)); ) {
    const [part, label] = match;
    const start = part[0] === "`" ? Math.max(cursor, backslashStart(text, match.index)) : match.index;
    masked += text.slice(cursor, start);
    if (label && part.startsWith("[")) {
      // Keep the two delimiters adjacent in the token table. A label
      // cannot contain brackets, so masking its literals recurses once.
      const open = save("[");
      const close = save(part.slice(1 + label.length));
      masked += open + maskInline(label, save) + close;
    } else {
      literal.lastIndex = ends.get(match.index) ?? literal.lastIndex;
      masked += save(text.slice(start, literal.lastIndex));
    }
    cursor = literal.lastIndex;
  }
  return masked + text.slice(cursor);
}

function columns(spaces: string, start = 0) {
  for (const ch of spaces) start += ch === "\t" ? 4 - start % 4 : 1;
  return start;
}

function plan(texts: readonly string[], batch: boolean, maxChars: number) {
  const queries: string[] = [];
  const used = new Set(texts.flatMap(text => text.match(/__PT[0-9]+_/g) ?? []));
  let id = 0;
  while (used.has("__PT" + id + "_")) id++;
  const prefix = "__PT" + id + "_";
  const token = new RegExp(prefix + "([0-9]+)__", "g");
  const lines = texts.map(text => {
    let fence: { marker: string; quotes: string; indent: number } | undefined;
    let paragraph = false;
    let quote = "";
    const listColumns = [0];
    const parts: string[] = [];
    let paragraphText = "";
    // Odd slots are local separators, including empty block boundaries.
    function flush(separator: string) {
      appendProse(parts, paragraphText);
      parts.push(separator);
      paragraphText = "";
    }
    function isProse(line: string) {
      let continuationIndent = 0;
      // A list continues with indentation, while quote markers repeat.
      // A quoted fence inside a plain code block is still code.
      if (fence?.quotes && line.trim() && !line.replace(/\s/g, "").startsWith(fence.quotes)) {
        // Leaving the quote also ends an unclosed fence inside it.
        fence = undefined;
      }
      const quotes = /^(?: {0,3}> ?)+/.exec(line)?.[0] ?? "";
      if (fence && fence.indent && listColumns.length > 1) {
        // Blank lines stay inside the item. Dedented text ends its fence.
        // A ">" inside the code is literal. Strip only the enclosing quotes.
        let content = line;
        for (const _ of fence.quotes) content = content.replace(/^ {0,3}> ?/, "");
        if (content.trim() && columns(/^[ \t]*/.exec(content)![0]) < listColumns.at(-1)!) fence = undefined;
      }
      if (!fence) {
        // Four columns beyond the containing list start code only at a
        // block boundary. Indentation alone cannot interrupt a paragraph.
        const depth = quotes.replace(/ /g, "");
        if (quote !== depth) {
          quote = depth;
          paragraph = false;
          listColumns.length = 1;
        }
        const content = line.slice(quotes.length);
        if (!content.trim()) { paragraph = false; return false; }
        const pad = /^[ \t]*/.exec(content)![0];
        const indent = columns(pad);
        while (listColumns.at(-1)! > indent) listColumns.pop();
        const prose = content.slice(pad.length);
        if (indent >= listColumns.at(-1)! + 4) {
          if (!paragraph) return false;
          // A fence continuing prose may be indented along with its closer.
          continuationIndent = indent;
        }
        const divider = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(prose);
        if (divider) { paragraph = false; return false; }
        const item = /^([-+*]|\d{1,9}[.)])([ \t]+|$)/.exec(prose);
        if (item) {
          const marker = indent + item[1].length;
          const start = columns(item[2] || " ", marker);
          const code = start > marker + 4;
          listColumns.push(code ? marker + 1 : start);
          if (code) { paragraph = false; return false; }
        }
        const heading = /^#{1,6}(?:\s|$)|^=+\s*$/.test(prose);
        const tableRow = prose.startsWith("|") || prose.trimEnd().endsWith("|");
        if (paragraphText && (!paragraph || heading || item || tableRow)) flush("");
        paragraph = !heading && item?.[0] !== prose;
      }
      const boundary = /^\s*((?:>\s*|(?:[-+*]|\d+[.)])\s+)*)(\x60{3,}|~{3,})/.exec(line);
      if (boundary) {
        const [, container, marker] = boundary;
        const rest = line.slice(boundary[0].length);
        if (fence) {
          const pad = line.slice(quotes.length, boundary[0].length - marker.length);
          const indent = columns(pad) - fence.indent;
          if (marker.startsWith(fence.marker) && !rest.trim() && quotes.replace(/ /g, "") === fence.quotes &&
              !pad.trim() && indent >= 0 && indent <= 3) fence = undefined;
          return false;
        }
        if (marker.startsWith("~") || !rest.includes("`")) {
          paragraph = false;
          // Quote markers already consume the indentation of an outer list.
          const indent = container.trimEnd().endsWith(">") ? 0 : continuationIndent || listColumns.at(-1)!;
          fence = { marker, quotes: container.replace(/[^>]/g, ""), indent };
        }
      }
      return !fence;
    }
    for (const [i, line] of text.split(/(\r\n|\r|\n)/).entries()) {
      if (i % 2 || isProse(line)) paragraphText += line;
      else flush(line);
    }
    appendProse(parts, paragraphText);
    const firstQuery = queries.length;
    let refusal: Error | undefined;
    const restore = parts.map((line, part) => {
      if (part % 2 || refusal) return () => line;
      const start = /^\s*(?:(?:#+|>|[-+*]|\d+[.)])\s+)*/.exec(line)![0];
      const body = line.slice(start.length).trimEnd();
      const end = line.slice(start.length + body.length);
      const originals: string[] = [];
      const masked = maskInline(body, part => prefix + (originals.push(part) - 1) + "__");
      if (!/[\p{L}]/u.test(masked.replace(token, ""))) return () => line;
      if (Buffer.byteLength(JSON.stringify(masked)) >= 94_000 ||
          (masked.length > maxChars && Array.from(masked).length > maxChars)) {
        const error = new InvalidCompletionError("Line exceeds the Google Cloud Translation request limit");
        if (!batch) throw error;
        refusal = error;
        return () => line;
      }
      const index = queries.push(masked) - 1;
      return (answers: string[], failure?: Error) => {
        const seen = new Set<number>();
        if (index >= answers.length && failure) throw failure;
        const answer = answers[index]?.trim();
        if (!answer || /[\r\n]/.test(answer)) throw invalid();
        let link: { close: number; start: number } | undefined;
        const restored = answer.replace(token, (marker, raw: string, offset: number) => {
          const n = Number(raw);
          if (String(n) !== raw || n >= originals.length || seen.has(n)) throw invalid();
          if (originals[n] === "[") {
            if (link || answer[offset - 1] === "!") throw invalid();
            link = { close: n + 1, start: offset + marker.length };
          } else if (originals[n].startsWith("](")) {
            if (link?.close !== n) throw invalid();
            const label = answer.slice(link.start, offset);
            if (!label.trim() || /[\[\]]/.test(label)) throw invalid();
            link = undefined;
          }
          seen.add(n);
          return originals[n];
        });
        if (seen.size !== originals.length || restored.includes(prefix)) throw invalid();
        return start + restored + end;
      };
    });
    // Do not pay for other lines of an item that cannot be restored.
    if (refusal) {
      queries.length = firstQuery;
      return refusal;
    }
    return restore;
  });
  return { queries, restore: (answers: string[], failure?: Error) => lines.map(parts => {
    if (parts instanceof Error) return parts;
    try { return parts.map(part => part(answers, failure)).join(""); }
    catch (error) { return error instanceof Error ? error : invalid(); }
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
  const pair = googleLanguagePair(input.pair, model);
  assertValidApiKey(apiKey);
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
      const body = await readBoundedResponseText(response).catch(error => {
        // A lost error body must not turn a known denial into a transport retry.
        if (!response.ok) throw httpError(response.status, "");
        throw error;
      });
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
