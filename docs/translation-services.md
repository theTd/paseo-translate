# Translation services

Open **Translate → Agent translation order** in Paseo. Start with one service
and add backups as needed. [See the settings screen](../README.md#agent-translation-order).

| Service | Endpoint protocol | What to enter |
| --- | --- | --- |
| OpenAI | Responses API | `https://api.openai.com/v1`, model and API key |
| Google Cloud NMT | Google Cloud Translation | Leave **Model** on **NMT** and enter a Cloud Translation API key. |
| Google Translation LLM | Google Cloud Translation | Choose **Translation LLM** and enter a Cloud Translation API key and **Project ID**. |
| Google AI Studio | Chat Completions | [Gemini base URL](#google-setup), model and Gemini API key |
| Local model | Chat Completions | [Local base URL](#local-model), model and a key if required |

Changing a service address clears its key. Use HTTPS except for loopback
addresses. Previously saved LAN HTTP services can keep their existing URLs.

## Test a translation

Open **⚡ Test** and check the language direction. Enter a short, non-sensitive
sentence. Opening the panel sends nothing. Each test request may incur charges.

- **Test current** tests the selected service, including unsaved changes.
- **Test all** sends the same sentence once to each valid service in order.
- **Stop** cancels the active request and keeps completed results.

![Testing three services and moving Local Mode from third to first](translation-test.gif)

*Simulated timings in Paseo. Green marks the quickest response. Select its
tab and choose **1** under **Move to** to put it first, then **Save**.*

Testing never changes priority or saves edits. Times measure one complete
non-streaming translation from the daemon. Tests use the built-in prompt
without conversation history, retries, fallback or the plugin cache. Each
request uses the shorter of the configured timeout and 20 seconds.

## Google setup

**Cloud Translation** uses the language settings in both directions. Use
[supported language codes](https://docs.cloud.google.com/translate/docs/languages)
such as `ja` and `fr`. Switching between NMT and Translation LLM keeps the
key. Translation LLM also accepts a project number in **Project ID** and
uses `us-central1`.

Both models receive plain text without instructions, glossary or history.
The plugin translates Markdown link labels while keeping destinations,
inline code and fenced code local. It checks placeholders before restoring
the original formatting. Support is limited to common Markdown patterns.
Translation LLM accepts up to 30,000 Unicode code points per request. A longer single line can fall back to another service.

**AI Studio** uses the [OpenAI-compatible API](https://ai.google.dev/gemini-api/docs/openai).
Enter the Gemini key without a `Bearer` prefix. A Cloud Translation key
may lack access to Gemini.

- **Endpoint base URL** — `https://generativelanguage.googleapis.com/v1beta/openai/`
- **Model** — a Gemini model available to your key, for example `gemini-helium`

The plugin appends `/chat/completions`, omits `prompt_cache_key` and hides
Fast on this host. Leave reasoning at Default unless the model supports it.

## Local model

“Local Mode” in the demo is a service name. To use a local OpenAI-compatible
server, enter its base URL and model name.
For example, `http://127.0.0.1:11434/v1` points to the machine running the
Paseo daemon. Leave the key blank only if the server allows it.

## Fallback and timeouts

- The plugin tries services in order for quota, billing, connection, timeout
  and server failures. Cancellation stops the chain. Ordinary first-service
  HTTP 400, 401, 403 and 404 errors also stop it. Check the language codes,
  model and key before retrying.
- With backups, the first service gets its normal timeout. The total budget
  for a completion or first visible text is twice that timeout, including any
  hidden attempt. Non-streaming display requests also have a 25-second cap.
- Keep-alive comments do not reset streaming timeouts. With backups, the stream must signal
  completion. A single endpoint can still end at clean EOF. Partial streams
  are never combined or cached. A later reconnect can retry an exhausted
  route, even when its last service ran out of credit. A waiting prompt can
  restart once within budget.
- Renaming and reordering preserve cached results. New entries ignore trailing
  URL slashes. Older entries migrate when read with their original URLs.
  Removing a service or changing its model or reasoning effort prevents
  reuse of the old translations. History replay keeps the original text.

## Upgrading existing settings

Paseo converts existing settings to one ordered list on first use. Back up
the private settings before upgrading if you may need to downgrade.
If the first service changes during migration, the plugin turns off native
timeline translation. Review the new destination before re-enabling it.

Incomplete imports stay editable and are skipped until repaired.
If an old URL has an invalid scheme, credentials, a query or a fragment,
migration stops and leaves the file intact. Correct the URL on the daemon
host in `$PASEO_HOME/plugin-settings/translate/translate.json`, then reload
the plugin. Re-enter the key after editing the address.
If Paseo offers **Reset**, it removes all plugin settings.
