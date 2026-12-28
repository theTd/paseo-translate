import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { loadOrder } from "./endpoint-order";
import { useEndpointTest } from "./endpoint-test";
import type { Draft } from "./settings-screen";
import type { TestInput } from "../shared/endpoint-test";

const probe = vi.hoisted(() => vi.fn(async (_input: TestInput) => ({ ms: 1 })));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => probe }));
vi.mock("react-native", () => ({ Text: "Text", View: "View", Pressable: "Pressable", TextInput: "TextInput" }));
vi.mock("react", async original => ({
  ...await original<typeof React>(),
  useState: (value: unknown) => [value === null ? "all" : value, vi.fn()],
  useRef: () => ({ current: null }),
  useLayoutEffect: vi.fn(),
}));

type Button = { onPress(): void; disabled: boolean; children: React.ReactElement<{ children: string }> };
function buttons(node: React.ReactNode): Button[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!React.isValidElement<Button>(node)) return [];
  return node.type === "Pressable" ? [node.props] : buttons(node.props.children);
}

afterEach(() => {
  probe.mockClear();
  vi.unstubAllGlobals();
});

it.each([
  { action: 0, expected: [["b", "1"]] },
  { action: 1, expected: [["a", "0"], ["c", "2"]] },
])("probes only the chosen services and preserves ranks for action $action", async ({ action, expected }) => {
  vi.stubGlobal("React", React);
  const endpoints = ["a", "b", "c"].map((model, rank) => ({
    baseUrl: "https://example.com", protocol: "responses" as const, apiKey: "", model, enabled: rank !== 1,
  }));
  const draft = { endpointOrder: loadOrder(endpoints), userLanguage: "en", agentLanguage: "de", timeoutText: "10000" } as Draft;
  const test = useEndpointTest(draft, "saved", { colors: {} } as Parameters<typeof useEndpointTest>[2],
    (key, vars) => key + (vars?.n ?? ""));
  const menu = buttons(test.menu(draft, 1, endpoints));
  const [current, all] = menu;
  expect(current.disabled).toBe(false);
  expect(all.children.props.children).toBe("testAll2");
  menu[action].onPress();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(expected.length));
  expect(probe.mock.calls.map(([request]) => [request.endpoint.model, request.id.slice(-1)])).toEqual(expected);
});
