import { expect, it } from "vitest";
import { loadOrder, moveRow, saveOrder } from "./endpoint-order";
import { GOOGLE_NMT_URL, translateSettings } from "../shared/translate";

it("reopens the saved order with each key on its own endpoint, including after deleting above the original", () => {
  const a = { baseUrl: "https://a.example", model: "m", protocol: "responses" as const, apiKey: "key-a" };
  const b = { baseUrl: GOOGLE_NMT_URL, model: "nmt", protocol: "google-nmt" as const, apiKey: "key-b" };
  const initial = loadOrder({ fallbackEndpoints: [a, b] });
  const moved = moveRow(moveRow(initial, 1, -1), 1, -1);
  const saved = saveOrder(moved);
  expect(saved).toEqual({ primaryPosition: 1, fallbackEndpoints: [b, a] });
  const reopened = loadOrder(translateSettings.schema.parse(saved));
  expect(reopened.map(row => row?.apiKey)).toEqual(["key-b", undefined, "key-a"]);
  const withoutFirst = moveRow(reopened, undefined, 1).slice(1);
  expect(saveOrder(withoutFirst)).toEqual({ primaryPosition: 1, fallbackEndpoints: [a] });
  expect(saveOrder(loadOrder({}))).toEqual({ primaryPosition: 0, fallbackEndpoints: [] });
});
