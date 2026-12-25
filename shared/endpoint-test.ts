import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { endpointSchema, googleLanguagePair, sameLanguage, translateSettings } from "./translate";

// A probe accepts exactly one destination. Never pass the entire settings draft.
const settings = translateSettings.schema.shape;
const testId = z.string().min(1).max(80);
export const cancelTestRpc = defineRpc({
  name: "translate.endpoint.stop", input: z.object({ id: testId }), output: z.boolean(),
});

export const endpointTestRpc = defineRpc({
  name: "translate.endpoint.test",
  input: z.object({
    id: testId,
    endpoint: endpointSchema,
    pair: z.object({ source: settings.userLanguage, target: settings.agentLanguage }),
    sample: z.string().trim().min(1).max(160).regex(/^[^\r\n]+$/),
    timeoutMs: settings.translationTimeoutMs,
  }).refine(({ endpoint, pair }) => endpoint.protocol === "google-nmt"
      ? !!googleLanguagePair(pair) : !sameLanguage(pair.source, pair.target)),
  output: z.union([
    z.object({ ms: z.number().nonnegative() }),
    z.object({ error: z.enum(["access", "quota", "stopped", "timeout", "network", "request", "invalid", "service"]),
      status: z.number().optional() }),
  ]),
});
export type TestInput = z.output<typeof endpointTestRpc.input>;
export type TestResult = z.output<typeof endpointTestRpc.output>;
