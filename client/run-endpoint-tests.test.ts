import { expect, it, vi } from "vitest";
import { endpointTestRpc, type TestInput } from "../shared/endpoint-test";
import { runEndpointTests } from "./run-endpoint-tests";

const jobs = ["a", "b", "c"].map((label, rank) => ({
  rank, label, input: endpointTestRpc.input.parse({
    id: label, endpoint: { baseUrl: "https://" + label + ".example", protocol: "responses", model: label, apiKey: "" },
    pair: { source: "en", target: "fr" }, sample: "Good morning",
  }),
}));

it("sends one draft at a time and suppresses late replies and queued calls on Stop or edit", async () => {
  const controller = new AbortController();
  const cancel = vi.fn(async () => true);
  const report = vi.fn();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async ({ endpoint }: TestInput) => {
    if (endpoint.model === "b") await gate;
    return { ms: 20 };
  });
  const finished = runEndpointTests(jobs, controller.signal, send, cancel, vi.fn(), report);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(report).toHaveBeenCalledExactlyOnceWith({ rank: 0, label: "a", result: { ms: 20 } });
  controller.abort();
  release();
  await finished;
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ id: send.mock.calls[1][0].id });
  expect(send.mock.calls.map(([request]) => request.endpoint.model)).toEqual(["a", "b"]);
  expect(report).toHaveBeenCalledTimes(1);
});

it("skips incomplete services and proceeds after an RPC failure without exposing its message", async () => {
  const report = vi.fn();
  const send = vi.fn(async ({ endpoint }: TestInput) => {
    if (endpoint.model === "a") throw new Error("secret");
    return { ms: 42 };
  });
  await runEndpointTests([jobs[0], { ...jobs[1], input: null }, jobs[2]], new AbortController().signal,
    send, vi.fn(), vi.fn(), report);
  expect(send.mock.calls.map(([request]) => request.endpoint.model)).toEqual(["a", "c"]);
  expect(report.mock.calls.map(([row]) => row.result)).toEqual([{ error: "network" }, "skipped", { ms: 42 }]);
});

it.each<[string, () => Promise<boolean>]>([
  ["succeeds", async () => true],
  ["rejects", async () => { throw new Error("offline"); }],
  ["throws", () => { throw new Error("disconnected"); }],
  ["never settles", () => new Promise<boolean>(() => {})],
])("cancels a probe whose RPC was lost and continues when that cancel %s", async (_, stop) => {
  const cancel = vi.fn<(input: { id: string }) => Promise<boolean>>(stop);
  const report = vi.fn();
  const send = vi.fn(async ({ endpoint }: TestInput) => {
    if (endpoint.model === "a") throw new Error("Plugin RPC timed out");
    return { ms: 42 };
  });
  await runEndpointTests(jobs, new AbortController().signal, send, cancel, vi.fn(), report);
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ id: send.mock.calls[0][0].id });
  expect(report.mock.calls.map(([row]) => row.result)).toEqual([{ error: "network" }, { ms: 42 }, { ms: 42 }]);
});

it("does not cancel twice when Stop is followed by an RPC failure", async () => {
  const controller = new AbortController();
  const cancel = vi.fn(async () => true);
  const report = vi.fn();
  let fail!: (error: Error) => void;
  const send = vi.fn((_: TestInput) => new Promise<never>((_resolve, reject) => { fail = reject; }));
  const finished = runEndpointTests(jobs, controller.signal, send, cancel, vi.fn(), report);
  controller.abort();
  fail(new Error("Plugin RPC timed out"));
  await finished;
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ id: send.mock.calls[0][0].id });
  expect(send).toHaveBeenCalledOnce();
  expect(report).not.toHaveBeenCalled();
});
