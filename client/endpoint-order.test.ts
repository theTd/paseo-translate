import { expect, it } from "vitest";
import { editRow, endpointError, endpointLabel, loadOrder, moveRow, saveOrder } from "./endpoint-order";
import { GOOGLE_NMT_URL, translationLlmModel, translationLlmProject, translateSettings } from "../shared/translate";

const a = { baseUrl: "https://a.example", model: "m", protocol: "responses" as const, apiKey: "key-a" };
const b = { baseUrl: GOOGLE_NMT_URL, model: "nmt", protocol: "google-nmt" as const, apiKey: "key-b" };

it("moves directly to rank one, preserves keys on reopen and handles deletion above the required endpoint", () => {
  const initial = loadOrder({ fallbackEndpoints: [a, b] });
  const saved = saveOrder(moveRow(initial, 2, 0));
  expect(saved).toEqual({ primaryPosition: 1, fallbackEndpoints: [b, a] });
  const reopened = loadOrder(translateSettings.schema.parse(saved));
  expect(reopened.map(row => row?.apiKey)).toEqual(["key-b", undefined, "key-a"]);
  const withoutFirst = moveRow(reopened, 1, 2).slice(1);
  expect(saveOrder(withoutFirst)).toEqual({ primaryPosition: 1, fallbackEndpoints: [a] });
  expect(saveOrder(loadOrder({}))).toEqual({ primaryPosition: 0, fallbackEndpoints: [] });
});

it("names services without exposing URL credentials, paths or query parameters", () => {
  const [original, custom, nmt] = loadOrder({ fallbackEndpoints: [a, b] });
  expect(endpointLabel(original, "https://api.openai.com/v1", "Endpoint")).toBe("OpenAI");
  expect(endpointLabel(original, "https://generativelanguage.googleapis.com/v1beta/openai", "Endpoint")).toBe("Gemini");
  expect(endpointLabel(original, "http://localhost:8000/v1", "Endpoint")).toBe("localhost:8000");
  expect(endpointLabel(original, "http://api.openai.com/v1", "Endpoint")).toBe("api.openai.com");
  expect(endpointLabel(original, "https://api.openai.com:5000/v1", "Endpoint")).toBe("api.openai.com:5000");
  expect(endpointLabel(custom, "", "Endpoint")).toBe("a.example");
  expect(endpointLabel(nmt, "", "Endpoint")).toBe("Google NMT");
  expect(endpointLabel(original, "https://x:y@api.openai.com.example/key?a=b", "Endpoint")).toBe("api.openai.com.example");
  expect(endpointLabel(original, "not a URL", "Endpoint")).toBe("Endpoint");
});

it("ignores stale key writes when changing destination, protocol or deleting and adding a row", () => {
  const original = { ...a, rowId: 1, keyVersion: 0 };
  const changed = editRow(original, original, { baseUrl: "https://b.example" });
  expect(editRow(changed, original, { apiKey: "old" }).apiKey).toBe("");
  const nmt = editRow(original, original, { protocol: "google-nmt" });
  expect(nmt).toMatchObject({ baseUrl: GOOGLE_NMT_URL, apiKey: "", model: "nmt" });
  expect(editRow(nmt, original, { apiKey: "old" }).apiKey).toBe("");
  expect(editRow({ ...nmt, rowId: 2 }, nmt, { apiKey: "old" }).apiKey).toBe("");
});

it("locates a hidden invalid endpoint after moving it or changing language", () => {
  const draft = { endpointBaseUrl: a.baseUrl, endpointModel: a.model, userLanguage: "fr", agentLanguage: "en" };
  const rows = loadOrder({ fallbackEndpoints: [a, b] });
  expect(endpointError(rows[2], draft)).toBeNull();
  draft.agentLanguage = "FR";
  expect(rows.map(row => endpointError(row, draft))).toEqual([null, null, "invalidNmt"]);
  expect(moveRow(rows, 2, 0).map(row => endpointError(row, draft))).toEqual(["invalidNmt", null, null]);
  expect(endpointError(null, { ...draft, endpointBaseUrl: "" })).toBe("invalidEndpoint");
});

it("keeps the Google key across model changes but ignores stale project edits", () => {
  const original = loadOrder({ fallbackEndpoints: [b] })[1]!;
  const draft = { endpointBaseUrl: a.baseUrl, endpointModel: a.model, userLanguage: "中文", agentLanguage: "en" };
  const pending = editRow(original, original, { model: translationLlmModel("") });
  expect(endpointError(pending, draft)).toBe("invalidProject");
  const invalid = editRow(pending, pending, { model: translationLlmModel("bad/path") });
  expect(endpointError(invalid, draft)).toBe("invalidProject");
  expect(translationLlmProject(invalid.model)).toBe("bad/path");
  const llm = editRow(pending, pending, { model: translationLlmModel("demo-project") });
  const saved = translateSettings.schema.parse(saveOrder([llm, null]));
  const restored = loadOrder(saved)[0]!;
  expect(restored.apiKey).toBe(b.apiKey);
  expect(endpointLabel(restored, "", "")).toBe("Google Translation LLM");
  const nmt = editRow(restored, restored, { model: "nmt" });
  expect(editRow(nmt, restored, { model: llm.model })).toEqual(nmt);
  expect(nmt.lastLlmModel).toBe(llm.model);
  const reopened = editRow(nmt, nmt, { model: nmt.lastLlmModel! });
  expect(editRow(reopened, restored, { model: translationLlmModel("old-project") })).toEqual(reopened);
  expect(saveOrder([null, nmt]).fallbackEndpoints).toEqual([b]);
  expect(editRow(restored, restored, { protocol: "chat-completions" }).apiKey).toBe("");
});

it("keeps an optional display name with its service and restores automatic labels when cleared", () => {
  const rows = loadOrder({ fallbackEndpoints: [a, b] });
  const row = rows[2]!;
  rows[2] = editRow(row, row, { name: "  Docs  " });
  const saved = saveOrder(moveRow(rows, 2, 0));
  expect(saved.fallbackEndpoints[0]).toEqual({ ...b, name: "Docs" });
  const first = loadOrder(translateSettings.schema.parse(saved))[0]!;
  expect(endpointLabel(first, "", "Endpoint")).toBe("Docs");
  const cleared = editRow(first, first, { name: " " });
  expect(endpointLabel(cleared, "", "Endpoint")).toBe("Google NMT");
  expect(saveOrder([null, cleared]).fallbackEndpoints).toEqual([b]);
});
