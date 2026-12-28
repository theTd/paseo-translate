import type { TestInput, TestResult } from "../shared/endpoint-test";

type Job = { rank: number; label: string; input: TestInput | null };
export type EndpointResult = Pick<Job, "rank" | "label"> & { result: TestResult | "skipped" };

// Keep one request in flight. Stop, edits and unmount all invalidate the
// current reply before asking the daemon to abort its network request.
export async function runEndpointTests(
  jobs: Job[], signal: AbortSignal,
  send: (input: TestInput) => Promise<TestResult>, cancel: (input: { id: string }) => Promise<boolean>,
  pending: (label: string) => void, report: (row: EndpointResult) => void,
) {
  // Correlate cancellation across concurrent settings windows, without storage.
  const runId = Date.now() + "-" + Math.random().toString(36).slice(2);
  for (const { rank, label, input } of jobs) {
    if (signal.aborted) return;
    let result: EndpointResult["result"] = "skipped";
    if (input) {
      pending(label);
      const id = runId + "-" + rank;
      // Best effort: a failed or stalled cancel must not hold up the next service.
      const stop = () => { void (async () => cancel({ id }))().catch(() => {}); };
      signal.addEventListener("abort", stop);
      try { result = await send({ ...input, id }); }
      catch {
        result = { error: "network" };
        // A lost reply may leave the probe queued on the daemon, where it could
        // still be sent and billed. After Stop the listener already canceled it.
        if (!signal.aborted) stop();
      }
      finally { signal.removeEventListener("abort", stop); }
    }
    if (signal.aborted) return;
    report({ rank, label, result });
  }
}
