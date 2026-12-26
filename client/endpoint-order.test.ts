import { expect, it } from "vitest";
import { isAiStudioEndpoint, editRow, emptyOrder, endpointError, endpointLabel, loadOrder, moveRow, newEndpoint, removeRow, saveOrder } from "./endpoint-order";
import {
  GOOGLE_NMT_URL, endpointCapabilities, translationLlmModel, translationLlmProject, translateSettings,
} from "../shared/translate";

const a = { baseUrl: "https://a.example", model: "m", protocol: "responses" as const, apiKey: "key-a" };
const b = { baseUrl: GOOGLE_NMT_URL, model: "nmt", protocol: "google-nmt" as const, apiKey: "key-b" };

it("keeps keys and per-service options on move and reopen, then allows Google alone", () => {
  const custom = { ...a, fastMode: true, reasoningEffort: "low" as const };
  const initial = loadOrder([custom, b]);
  const endpoints = saveOrder(moveRow(initial, 1, 0));
  expect(endpoints).toEqual([b, custom]);
  const reopened = loadOrder(translateSettings.schema.parse({ endpoints }).endpoints);
  expect(reopened.map(row => row.apiKey)).toEqual(["key-b", "key-a"]);
  expect(saveOrder(reopened.slice(0, 1))).toEqual([b]);
  expect(saveOrder(reopened.slice(1))).toEqual([custom]);
});

it.each([a, b])("identifies malformed $protocol credentials in the draft", endpoint => {
  const [row] = loadOrder([{ ...endpoint, apiKey: "first\nsecond" }]);
  expect(endpointError(row)).toBe("invalidApiKey");
});

it("can configure the first row as a sole Google endpoint from a fresh install", () => {
  const [initial] = loadOrder(translateSettings.schema.parse({}).endpoints);
  expect(saveOrder([initial])).toEqual([]);
  const google = editRow(initial, initial, { protocol: "google-nmt" });
  expect(endpointError(google)).toBe("invalidGoogleKey");
  const configured = editRow(google, google, { apiKey: "key-b" });
  expect(endpointError(configured)).toBeNull();
  expect(saveOrder([configured])).toEqual([b]);
});

it.each([a, b])("removes the last $protocol service only on explicit removal", endpoint => {
  const [row] = loadOrder([endpoint]);
  const cleared = editRow(row, row, { baseUrl: "", model: "", apiKey: "" });
  expect(endpointError(cleared)).toBeTruthy();
  expect(saveOrder([cleared])).toHaveLength(1);

  const empty = removeRow([row], row.rowId, 6);
  expect(empty[0]).toMatchObject({ rowId: 6, apiKey: "", baseUrl: "", model: "" });
  expect(editRow(empty[0], row, { apiKey: "stale" })).toBe(empty[0]);
  const persisted = translateSettings.schema.parse({ endpoints: saveOrder(empty) }).endpoints;
  expect(persisted).toEqual([]);
  const reopened = loadOrder(persisted);
  expect(emptyOrder(reopened)).toBe(true);
  expect(saveOrder([row])).toEqual([endpoint]);
  const replacement = editRow(reopened[0], reopened[0], { baseUrl: a.baseUrl });
  expect(emptyOrder([replacement])).toBe(false);
  expect(endpointError(replacement)).toBe("invalidEndpoint");
  const configured = editRow(replacement, replacement, { model: a.model, apiKey: "fresh-key" });
  expect(saveOrder([configured])).toEqual([{ ...a, apiKey: "fresh-key" }]);
});

it("names services without exposing URL credentials, paths or query parameters", () => {
  const label = (baseUrl: string) => endpointLabel({ ...a, baseUrl }, "Endpoint");
  expect(label("https://api.openai.com/v1")).toBe("OpenAI");
  expect(label("https://generativelanguage.googleapis.com/v1beta/openai")).toBe("Gemini");
  expect(label("http://localhost:8000/v1")).toBe("localhost:8000");
  expect(label("http://api.openai.com/v1")).toBe("api.openai.com");
  expect(label("https://api.openai.com:5000/v1")).toBe("api.openai.com:5000");
  expect(endpointLabel(a, "Endpoint")).toBe("a.example");
  expect(endpointLabel(b, "Endpoint")).toBe("Google NMT");
  expect(label("https://x:y@api.openai.com.example/key?a=b")).toBe("api.openai.com.example");
  expect(label("not a URL")).toBe("Endpoint");
});

it("invalidates stale option and key writes after changing a destination, protocol or row", () => {
  const [original] = loadOrder([{ ...a, fastMode: true, reasoningEffort: "medium" }]);
  const changed = editRow(original, original, { baseUrl: "https://b.example" });
  expect(saveOrder([changed])).toEqual([{ ...a, baseUrl: changed.baseUrl, apiKey: "" }]);
  expect(editRow(changed, original, { apiKey: "old" })).toBe(changed);
  expect(editRow(changed, original, { fastMode: true })).toBe(changed);
  const reloaded = loadOrder(saveOrder([changed]))[0];
  expect(editRow(reloaded, original, { apiKey: "stale" })).toBe(reloaded);
  const nmt = editRow(original, original, { protocol: "google-nmt" });
  expect(saveOrder([nmt])).toEqual([{ ...b, apiKey: "" }]);
  expect(editRow(nmt, original, { apiKey: "old" })).toBe(nmt);
  const added = newEndpoint(5);
  expect(editRow(added, original, { apiKey: "old" })).toBe(added);
});

it("keeps saved LAN addresses valid on reorder without authorizing new destinations", () => {
  const saved = [{ ...a, baseUrl: "http://192.168.1.42:1234/v1" }, b];
  const rows = moveRow(loadOrder(saved), 0, 1);
  expect(rows.map(row => endpointError(row, saved))).toEqual([null, null]);
  expect(endpointError({ ...rows[1], baseUrl: "http://192.168.1.99/v1" }, saved)).toBe("invalidEndpoint");
  expect(endpointError({ ...rows[1], rowId: 5 }, saved)).toBe("invalidEndpoint");
});

it("keeps the Google key across model changes but ignores stale project edits", () => {
  const [original] = loadOrder([b]);
  const pending = editRow(original, original, { model: translationLlmModel("") });
  expect(endpointError(pending)).toBe("invalidProject");
  const invalid = editRow(pending, pending, { model: translationLlmModel("bad/path") });
  expect(endpointError(invalid)).toBe("invalidProject");
  expect(translationLlmProject(invalid.model)).toBe("bad/path");
  const llm = editRow(pending, pending, { model: translationLlmModel("demo-project") });
  const saved = translateSettings.schema.parse({ endpoints: saveOrder([llm]) });
  const [restored] = loadOrder(saved.endpoints);
  expect(restored.apiKey).toBe(b.apiKey);
  expect(endpointLabel(restored, "")).toBe("Google Translation LLM");
  const nmt = editRow(restored, restored, { model: "nmt" });
  expect(editRow(nmt, restored, { model: llm.model })).toEqual(nmt);
  expect(nmt.lastLlmModel).toBe(llm.model);
  const reopened = editRow(nmt, nmt, { model: nmt.lastLlmModel! });
  expect(editRow(reopened, restored, { model: translationLlmModel("old-project") })).toEqual(reopened);
  expect(saveOrder([nmt])).toEqual([b]);
  expect(editRow(restored, restored, { protocol: "chat-completions" }).apiKey).toBe("");
});

it("keeps a display name with its service and restores automatic labels when cleared", () => {
  const rows = loadOrder([a, b]);
  rows[1] = editRow(rows[1], rows[1], { name: "  Docs  " });
  const endpoints = saveOrder(moveRow(rows, 1, 0));
  expect(endpoints[0]).toEqual({ ...b, name: "Docs" });
  const [first] = loadOrder(translateSettings.schema.parse({ endpoints }).endpoints);
  expect(endpointLabel(first, "Endpoint")).toBe("Docs");
  const cleared = editRow(first, first, { name: " " });
  expect(endpointLabel(cleared, "Endpoint")).toBe("Google NMT");
  expect(saveOrder([cleared])).toEqual([b]);
});

it("uses the protocol and exact service origin for controls, ignoring aliases and rank", () => {
  const [custom, google, openai, gemini] = loadOrder([
    { ...a, name: "OpenAI" }, b, { ...a, name: "Custom", baseUrl: "https://api.openai.com/v1" },
    { ...a, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/" },
  ]);
  expect(endpointCapabilities(custom)).toEqual({ fast: true, reasoning: true, custom: true });
  expect(endpointCapabilities(google)).toEqual({ fast: false, reasoning: false, custom: false });
  expect(endpointCapabilities(openai)).toEqual({ fast: true, reasoning: true, custom: false });
  expect(endpointCapabilities(gemini)).toEqual({ fast: false, reasoning: true, custom: false });
});

it("suggests a Gemini key only for AI Studio Chat Completions", () => {
  const url = "https://generativelanguage.googleapis.com/v1beta/openai";
  const chat = (baseUrl: string) => isAiStudioEndpoint({ protocol: "chat-completions", baseUrl });
  for (const base of [url, url + "/", url.replace("googleapis", "GOOGLEAPIS")]) {
    expect(chat(base), base).toBe(true);
  }
  for (const base of ["", "http://localhost:11434/v1", a.baseUrl, url + ".example", url + "?key=x",
    url.replace(".com", ".com.example"), url.replace("https:", "http:")]) {
    expect(chat(base), base).toBe(false);
  }
  expect(isAiStudioEndpoint({ ...a, baseUrl: url })).toBe(false);
  expect(isAiStudioEndpoint(b)).toBe(false);
});

it("retains a paused service, its key and its position across save and reopen", () => {
  const rows = loadOrder([a, b]);
  rows[1] = editRow(rows[1], rows[1], { enabled: false });
  const endpoints = saveOrder(moveRow(rows, 1, 0));
  const reopened = loadOrder(translateSettings.schema.parse({ endpoints }).endpoints);
  expect(saveOrder(reopened)).toEqual([{ ...b, enabled: false }, a]);
  reopened[0] = editRow(reopened[0], reopened[0], { enabled: true });
  expect(saveOrder(reopened)).toEqual([{ ...b, enabled: true }, a]);
});
