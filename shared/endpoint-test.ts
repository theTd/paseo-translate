import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { fallbackEndpoint, googleLanguagePair, translateSettings } from "./translate";

// A probe accepts exactly one destination. Never pass the entire settings draft.
const settings = translateSettings.schema.shape;
const testId = z.string().min(1).max(80);
export const cancelTestRpc = defineRpc({
  name: "translate.endpoint.stop", input: z.object({ id: testId }), output: z.boolean(),
});

// Some installations use an HTTP LAN server as their original endpoint.
// The daemon must also match this exception against the saved original URL.
const originalHttp = z.object({
  baseUrl: z.string().trim().url().refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" && !url.username && !url.password && !/[?#]/.test(value);
    } catch { return false; }
  }),
  protocol: z.enum(["responses", "chat-completions"]),
  model: z.string().trim().min(1),
  apiKey: z.string(),
});

export const endpointTestRpc = defineRpc({
  name: "translate.endpoint.test",
  input: z.object({
    id: testId,
    original: z.boolean().default(false),
    endpoint: z.union([fallbackEndpoint, originalHttp]),
    pair: z.object({ source: settings.userLanguage, target: settings.agentLanguage }),
    sample: z.string().trim().min(1).max(160).regex(/^[^\r\n]+$/),
    timeoutMs: settings.translationTimeoutMs,
    fastMode: settings.endpointFastMode,
    reasoningEffort: settings.translationReasoningEffort,
  }).refine(({ original, endpoint }) => original || fallbackEndpoint.safeParse(endpoint).success)
    .refine(({ endpoint, pair }) => endpoint.protocol === "google-nmt"
      ? !!googleLanguagePair(pair) : pair.source !== pair.target),
  output: z.union([
    z.object({ ms: z.number().nonnegative() }),
    z.object({ error: z.enum(["access", "quota", "stopped", "timeout", "network", "request", "invalid", "service"]),
      status: z.number().optional() }),
  ]),
});
export type TestInput = z.output<typeof endpointTestRpc.input>;
export type TestResult = z.output<typeof endpointTestRpc.output>;
