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

Turn off **Enable this service** and save to pause a service. Its tab shows
⏸ and its key and priority stay in place. New translations skip it. A request
already sent may still finish. If you pause the first service, native timelines
cannot use a backup. If you pause all services, prompts requiring translation
will be blocked until you enable a compatible service.

Select **Remove** and **Save** to remove a service and its key from the
active settings. Removing the last service leaves an empty editor.
Translation between different languages needs a configured service.

Changing a service address clears its key. Use HTTPS except for loopback
addresses. Previously saved LAN HTTP services can keep their existing URLs.

[Compare sample timings and costs](#translation-benchmarks) or test your own services below.

## Test a translation

Open **⚡ Test** and check the language direction. Enter a short, non-sensitive
sentence. Opening the panel sends nothing. Each test request may incur charges.

- **Test current** tests the selected service, even when paused, including unsaved changes.
- **Test all** sends the same sentence once to each enabled, valid service in order.
- **Stop** cancels the active request and keeps completed results.

![Pausing Google Cloud, testing the two enabled services, moving Local Mode to first and resuming Google Cloud](translation-test.gif)

*Recorded in Paseo with simulated timings. With Google Cloud paused, **Test all (2)**
compares OpenAI and Local Mode. Local Mode has the fastest response. Move it to position **1**,
turn Google Cloud back on and select **Save** to keep the new order.*

Testing never changes priority or saves edits. Times measure one complete
non-streaming translation from the daemon, excluding queue time. Tests share
the translation concurrency limit and use the built-in prompt
without conversation history, retries, fallback or the plugin cache. Each
request uses the shorter of the configured timeout and 20 seconds.

## Google setup

**Cloud Translation** uses the language settings in both directions. Use
[supported language codes](https://docs.cloud.google.com/translate/docs/languages)
such as `ja` and `fr`. Switching between NMT and Translation LLM keeps the
key. Translation LLM also accepts a project number in **Project ID** and
uses `us-central1`.

Use `en` for NMT. For English regional conversion such as `en-US` to
`en-GB`, configure a compatible Chat Completions or Responses service.
The plugin skips incompatible Google services instead of dropping the region.
If you translate native timelines, put a compatible service first.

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

## Translation benchmarks

**Reference only.** Network latency, server load and the text itself can
change the results. Use **⚡ Test** from your own daemon before reordering.

### Cross-model comparison

**Weights — 40% quality · 40% speed · 20% cost.** Each service translated
the same 100-character Chinese prompt and 1,000-character English reply
five times each. Times are means for successful requests. One pair includes
both directions. Costs use list prices before credits and discounts.

| Service | Prompt → EN | Reply → ZH | USD / 1k pairs | Quality / 10 | Score / 10 |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Google Cloud NMT** | 279 ms | 304 ms | $21.92 | 7.73 | **7.13** |
| GPT-6 Luna (Standard, None) | 1,025 ms | 1,649 ms | $0.2144 | 9.43 | 6.69 |
| Google Translation LLM | 616 ms | 704 ms | $17.79 | 8.35 | 5.14 |
| Gemini Helium (Vertex AI, Minimal) | 2,022 ms | 2,022 ms | $3.15 | 9.55 | 4.53 |

Three reviewers scored the first translation in each direction for accuracy,
terminology and fluency. For speed and cost, divide the lowest value by each
service’s value and multiply by 10 **within each direction**, then average
the two scores. For example, NMT’s cost score is
`5 × (0.0673 / 2.00 + 0.1471 / 19.92) = 0.21`, using unrounded Luna
and NMT costs per 1,000 prompts and per 1,000 replies. This single example
cannot establish a general quality ranking.

Prices come from [OpenAI](https://developers.openai.com/api/docs/pricing),
[Cloud Translation](https://cloud.google.com/translate/pricing) and
[Vertex AI](https://cloud.google.com/model-garden/pricing). The Luna tier
comparison below uses different texts and is reported separately.

### GPT-6 Luna · Standard vs Fast

We translated ten different Chinese developer prompts (97–104 characters)
and their English replies (972–991 characters) once per tier on one daemon.
History and fallback were off. Each tier went first on five pairs.
All 40 responses confirmed the requested tier. Reasoning was set to None.

| Translation | Tier | Mean | P50 | P95 | Faster on |
| --- | --- | ---: | ---: | ---: | ---: |
| Prompt → English | Standard | 1,277 ms | 1,093 ms | 2,282 ms | 1/10 |
| Prompt → English | Fast | **1,149 ms** | **948 ms** | **2,032 ms** | 9/10 |
| Reply → Chinese | Standard | 1,817 ms | 1,759 ms | **2,084 ms** | 1/10 |
| Reply → Chinese | Fast | **1,789 ms** | **1,641 ms** | 2,659 ms | 9/10 |

Fast took less time on 18 of 20 texts. One Fast reply took 3,231 ms.
Combined mean time per pair fell by 156 ms (5%). Estimated cost per
1,000 pairs rose from **USD 0.2264** to **USD 0.4504**.

Three reviewers scored all 40 translations from randomized A/B pairs.
Quality averaged **9.21/10 for Standard** and **9.12/10 for Fast**.
The small difference does not establish a quality penalty.

Each row includes the first request. Percentiles use linear interpolation
between sorted observations. With only ten observations per row, P95
is sensitive to one slow request.

## Fallback and timeouts

A fragment that needs translation and exceeds 100,000 UTF-16 code units
fails locally. Split it into smaller parts before resending. A Google line
that exceeds its own request limit can still use the next service.

If the route fails, the error lists the service positions from the settings
page, protocols, reasons and elapsed times. For example, a final HTTP 401
can follow a local Google size refusal and a gateway timeout. Check the
credentials for the service reporting 401. The daemon logs a compact
`[translate]` warning with source length, without text, URLs, service names,
keys or provider response bodies. Successful fallback stays quiet.

- The plugin tries services in order for quota, billing, connection, timeout
  and server failures. Cancellation stops the chain. Ordinary first-service
  refusals such as HTTP 401 or 403 also stop it. If a backup returns a 4xx
  error, the next configured service can still try within the same deadline.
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
