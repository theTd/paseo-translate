# Translation services

[Set the service order](../README.md#agent-translation-order) in Paseo. Added
endpoints require HTTPS except on loopback. Each has its own credentials.

## Test a translation

Open **⚡ Test** and check the sample and language direction. Use a short,
non-sensitive sentence. Opening the panel sends nothing.

- **Test current** checks the selected service, including unsaved changes.
- **Test all** sends the same sentence once to each valid service in order.
  The count excludes incomplete entries. Each request may incur charges.
- **Stop** cancels the active request and skips the rest. Completed results
  remain visible. A provider may still bill a request it already received.

![Testing four demo services, then moving the quickest one to first place](translation-test.gif)

*Recorded in Paseo with local demo services and simulated response times.*

Times cover one non-streaming translation from the daemon to the complete
reply. Green marks the shortest time in this run. A cold start can affect
the result. Tests use the built-in prompt, bypass history, retries, fallback
and the plugin cache, and never save settings or change priority. Each test
uses the shorter of the configured timeout and 20 seconds.

For an original HTTP endpoint outside loopback, save its URL before testing.

## Local model

For a local OpenAI-compatible server, select **Chat Completions** and enter
its base URL (for example, `http://127.0.0.1:11434/v1`) and model name.
Leave the key blank only if the server allows it. Here, `127.0.0.1` means
the machine running the Paseo daemon.

## Google setup

| Service | Endpoint protocol | Settings |
| --- | --- | --- |
| Cloud Translation NMT | Google Cloud Translation | Enter a Cloud Translation Basic API key. NMT is the default. |
| Cloud Translation LLM | Google Cloud Translation | Select **Translation LLM** and enter the same kind of key plus a project ID or number. The plugin uses `us-central1`. |
| Google AI Studio | Chat Completions | Use a Gemini API key and the [OpenAI-compatible endpoint](https://ai.google.dev/gemini-api/docs/openai) below. |

**Cloud Translation.** Set **Your language** and **Agent language** to
[codes supported by your model](https://docs.cloud.google.com/translate/docs/languages),
such as `ja` and `fr`. Switching models keeps the key. Switch back to NMT
and save before downgrading to an NMT-only release.

![Translation LLM selected with the Project ID field and fixed region](translation-llm.png)

Both models receive plain text without the glossary, prompt or conversation
history. The plugin preserves line breaks and protects common Markdown and
code spans. It rejects damaged placeholders. Translation LLM requests are
limited to 30,000 Unicode code points. A longer single line can fall back to
another service. Neither model records translation history or summarizes it.

**AI Studio.** Enter `https://generativelanguage.googleapis.com/v1beta/openai/`
as the base URL and a model such as `gemini-3.8-flash`. Paste the key without
a `Bearer` prefix. The plugin adds `/chat/completions` and omits
`prompt_cache_key` on the official Gemini host. Leave Fast off and reasoning
at Default where available.

## Fallback and timeouts

- The plugin tries services in order for quota, billing, connection, timeout
  and server failures. Cancellation stops the chain. Ordinary first-service
  HTTP 400, 401, 403 and 404 errors also stop it. Check the language codes,
  model and key before retrying.
- With backups, the first service gets its normal timeout. The total budget
  for a completion or first visible text is twice that timeout, including any
  hidden attempt. Non-streaming display requests also have a 25-second cap.
- Streaming timeouts reset on each chunk. With backups, the stream must signal
  completion. A single endpoint can still end at clean EOF. Partial streams
  are never combined or cached. A waiting prompt can restart once within budget.
- Renaming and reordering preserve cached results. New entries ignore trailing
  URL slashes. Older entries migrate when read with their original URLs.
  Removing a service stops reuse of its translations.
