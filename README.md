# Draftwise

Draftwise drafts APA 7 papers that cite only real, DOI-verified scholarly sources. It searches the literature, writes the sections (a few at a time) citing only the works it found (plus any references you paste), then checks the in-text citations against the reference list before it hands you a PDF or an editable Word file.

**The flow:** enter a topic and a number of papers (1 to 20, default 3) → approve related topics (Draftwise suggests the requested number plus 5 spares, at least 8; a removed topic is replaced from the spares, and "Generate more topics" appears when they run out) → "Generate all approved papers" queues one job per topic → watch per-paper progress, retry any failed paper on its own, and download each paper as PDF or Word, or all of them as a ZIP.

**Stack:** Next.js 16 (App Router, TypeScript), Tailwind CSS 4, shadcn/ui, MongoDB (Mongoose), and Next.js Route Handlers as the backend. There is no separate server. All API keys stay on the server.

## Quick start

```bash
cp .env.example .env.local   # fill in the keys
npm install
npm run dev                  # http://localhost:3000
```

You need:

- **At least one LLM key.** `GROQ_API_KEY` and/or `GEMINI_API_KEY`. `TOPIC_PROVIDER` and `PAPER_PROVIDER` (`groq` or `gemini`) choose which one handles each task. If the chosen provider has no key, the other one is used.
- **Groq models (optional).** `GROQ_TOPIC_MODEL` (default `openai/gpt-oss-20b`) handles topic suggestions. `GROQ_PAPER_MODEL` (default `openai/gpt-oss-120b`) handles outlines, sections and abstracts. Groq retires models without much notice, so check which ones your key can use with `GET https://api.groq.com/openai/v1/models`. Pick text-generation models only, not the whisper, orpheus, prompt-guard, safeguard or allam entries. `qwen/qwen3.8-27b` also works. These are reasoning models: the client keeps their reasoning out of the reply and adds 1,024 tokens of headroom to each request's limit (reasoning effort is "low"). If Groq answers `404 model_not_found`, the server logs which variable to change and falls back to Gemini when `GEMINI_API_KEY` is set. Without a Gemini key, the request fails with that same message.
- **Gemini models (optional).** `GEMINI_TOPIC_MODEL` (default `gemini-3.5-flash-lite`) handles topic suggestions. `GEMINI_PAPER_MODEL` (default `gemini-3.5-flash-lite`) handles outlines, sections and abstracts. Flash-Lite is the default for both because its free tier allows 15 requests a minute and 500 a day; `gemini-3.8-flash` allows only 5 a minute and 20 a day, which is not enough for one paper. Google retires models for new projects, so check which ones your key can use with `GET https://generativelanguage.googleapis.com/v1beta/models`. A `models/` prefix is accepted. Pick text-generation models only. The image, tts, lyria, omni, transcribe, robotics, antigravity and deep-research models are rejected, and so are the `gemini-4-*` models, which are paid only. Gemini 3.x models are asked for a low thinking level, and each request's output limit gets 4,096 tokens of headroom for thinking. Thinking stays out of the parsed reply. A `429` for the daily quota is not retried (see "Free-tier limits" below). Any other `429` (rate limit), `500` and `503` (Gemini's "model is overloaded / high demand") mean Gemini is busy: they are retried twice with exponential backoff and jitter (1 s, 2 s, each scaled by a random 50–100%), and then the call goes to Groq. For the next 60 s, further Gemini calls go straight to Groq instead of paying the same retries again; after that Gemini is tried first again. Network errors are retried up to 5 times. Every retry is logged as a warning. If Gemini answers `404` "no longer available", the server logs a pointer to the models endpoint and the variable to change. The server also logs a clear message for a `429`, `500` or `503` that still fails after the retries, and for a quota error saying the free tier has no quota for the model. In all these cases the call falls back to Groq (the matching `GROQ_TOPIC_MODEL` or `GROQ_PAPER_MODEL`) when `GROQ_API_KEY` is set. A call that is already a fallback is never sent back to the first provider.
- **MongoDB.** A local `mongod` or a free Atlas cluster in `MONGODB_URI`.
- **OpenAlex.** Set `OPENALEX_API_KEY`. Also set `CROSSREF_MAILTO` so your requests go to Crossref's faster "polite" pool.
- **Semantic Scholar (optional).** Without `SEMANTIC_SCHOLAR_API_KEY` it is skipped silently. Requests are spaced at least 1.1 s apart across the app (the API allows 1 per second per key); only the Semantic Scholar call waits for its turn. A search that takes longer than 8 s in total is dropped and the paper goes on with the other providers.

## How a paper is generated

```
POST /api/papers  ──► job saved in MongoDB (status: queued) ──► 202 { id }
                         │
                         ▼  worker runs short persisted steps:
   sources → outline → section waves (≤ MAX_CONCURRENT_LLM_CALLS at once) → validate ⇄ (revise sections) → abstract → finalize
                         ▲
UI: EventSource /api/papers/:id/stream  (falls back to polling GET /api/papers/:id)
```

- **One job per paper.** `POST /api/batches` stores one job per approved topic (`POST /api/papers` still creates a single one) and returns right away. The work runs after the response is sent (`after()`, which maps to `waitUntil` on Vercel).
- **Parallel section writing.** On Gemini, sections are written in waves of up to `MAX_CONCURRENT_LLM_CALLS` (default 2, maximum 8) at once. When the calls go to Groq (configured, or because Gemini is busy or out of quota), sections are written one at a time. Every section is written from the same outline (with each section's purpose) and the same verified source list, so they stay consistent. The final section waits until the others are done, so it can pick up where the body ends. Each section is saved, and appears in the UI, as soon as it is written. The same limits cap LLM calls in flight across the whole app: `MAX_CONCURRENT_LLM_CALLS` for Gemini, and always 1 for Groq.

### Free-tier limits

The defaults assume the free tiers: Gemini 3.5 Flash-Lite allows 15 requests a minute, 500 a day and 250K tokens a minute. Groq `gpt-oss-120b` and `gpt-oss-20b` each allow 30 requests a minute, 1K a day, 8K tokens a minute and 200K tokens a day. Groq's 8K tokens a minute is the main bottleneck. The client (`lib/llm/index.ts`, `lib/llm/limits.ts`) works within these limits:

- **Daily quota used up.** A `429` that names a per-day limit (Gemini's `…PerDay…` quota ids, Groq's "requests per day (RPD)" or "tokens per day (TPD)") is not retried and gets no backoff. The call goes straight to the other provider, and that model is skipped until midnight Pacific time, when the free-tier quotas reset. Groq's daily tokens are also counted locally from each response's `usage`, so a request that would go over `GROQ_TPD` is never sent.
- **Every provider out of quota.** The request fails with a `CapacityError`. The UI shows "Daily capacity reached: Draftwise has used today's free AI generation quota. Please try again tomorrow…". API routes answer `429` with that message, a `retryAt` time and `Retry-After`. A paper job fails at once with the same message, and **Retry** on the paper works once the quota resets.
- **Groq requests stay under 8K tokens.** Groq counts the prompt plus `max_completion_tokens` against its tokens-per-minute limit, so each request is sized to at most 95% of `GROQ_TPM`. If the full prompt doesn't fit, it is rebuilt smaller: shorter source abstracts, fewer of the other sources, and no previous-section excerpt. The draft being revised and the sources a revision must cite are always kept. If the request still doesn't fit, `max_completion_tokens` is lowered (to at least 1,536), and as a last resort the middle of the prompt is cut. Gemini always gets the full prompt. A `413` "request too large" is retried with a 25% smaller budget.
- **Wait for room instead of failing.** Per-minute limits are tracked as sliding 60 s windows: Gemini requests (`GEMINI_RPM`), and Groq requests (`GROQ_RPM`) and tokens (`GROQ_TPM`), per model. A call waits only as long as the window needs. A per-minute Groq `429` waits the time Groq asks for ("try again in 7.5s", or `Retry-After`) and retries, up to 4 times. Waits show up in the timing table as rate-limit time.
- **Counts are per server process.** Several instances each keep their own counts, so the providers' own `429` answers are still handled as above.

### Token usage

Every LLM call records the tokens the provider reports (input, and output including hidden reasoning or thinking) under its stage (outline, section, abstract) and the provider that answered, fallbacks included. When a paper finishes or fails for good, the server logs a per-paper summary next to the timing table:

```
[tokens] paper 6650… “Remote Work and Well-Being”: 9 LLM calls, 31,204 input + 12,877 output tokens
provider | stage    | calls | input tokens | output tokens
...
```
- **Limited concurrency.** At most `MAX_CONCURRENT_PAPERS` jobs (default 1, maximum 3) run at once across the whole app, because they share the same free-tier API keys. A queued job only takes a slot when one is free; the rest show "Waiting for a free generation slot". When a job ends, the oldest queued job starts in the same invocation if time is left, otherwise on the next status poll. If two workers claim the last slot at the same moment, both check afterwards and the later one goes back to the queue. A running job that hasn't changed for 5 minutes (its worker died and nobody is polling it) stops holding a slot.
- **Retry one paper.** `POST /api/papers/:id/retry` resets only that failed paper (same id, same batch) to the queue. Finished papers in the batch are kept.
- **Built to survive serverless timeouts.** Each step is saved to MongoDB before the next one starts. A worker holds a lease (`lockedUntil`) and keeps starting steps until its time budget runs out (`JOB_STEP_BUDGET_MS`, default 30 s). If a function is killed partway through, the lease expires and the next status poll or stream connection picks the job up again. At worst, one step runs twice. A transient failure (a 429 or 5xx after retries) backs off and retries. The job only fails after 4 consecutive failures, or straight away on a config error or when there are too few sources.
- **Streaming progress.** The SSE endpoint sends a `paper` event every time the job changes, so sections show up as they are written. While the stream is open it also drives the job. It closes after about 50 s and `EventSource` reconnects on its own. If the stream keeps failing, the UI falls back to polling.

## Scholarly sources layer (`lib/scholarly/`)

| File | What it does |
| --- | --- |
| `openalex.ts` | Searches `/works` (DOI-bearing, non-retracted articles, reviews, books and chapters). Rebuilds abstracts from `abstract_inverted_index` and sends `api_key`. |
| `crossref.ts` | Resolves a DOI for authoritative metadata (8 s timeout, one retry), sending `mailto` (query param and User-Agent). If Crossref doesn't know a DOI (e.g. DataCite), falls back to doi.org CSL-JSON content negotiation. Also does a strict bibliographic lookup for pasted references. |
| `semanticscholar.ts` | Optional. Returns `[]` when there is no key or the call fails. |
| `aggregator.ts` | Queries all providers in parallel, de-duplicates by DOI and normalised title, drops records missing author, year or title, ranks the rest, and verifies the best candidates five at a time until N are verified. A DOI whose OpenAlex record is already complete enough to cite (structured author names, year, title, venue, and for articles the volume and pages) is accepted without a lookup (`verifiedVia: "openalex"`). The rest are resolved through Crossref, skipping DOIs already verified by an earlier search (30 days). Results are cached in MongoDB. |
| `apa.ts` | APA 7 reference entries (journal article, book, chapter; 1–20 authors, 21+ with an ellipsis; italic runs; DOI as a URL). In-text citations: `(Smith, 2020)`, `(Smith & Lee, 2020)`, `(Smith et al., 2020)`, narrative `Smith and Lee (2020)`. Same author(s) and year get `2020a/2020b`. |
| `userRefs.ts` | Pasted references, one per line. A DOI is resolved via Crossref. Free text gets a Crossref bibliographic match, accepted only if the matched title appears in your text. Anything else falls back to a local APA parse. |

All HTTP calls go through `lib/http.ts`: per-attempt timeouts, exponential backoff with jitter, and `429` / `Retry-After` handling (both the seconds and HTTP-date forms). If the server asks for a wait longer than a request can afford, the call gives up instead.

**Ranking:** `0.55 × relevance + 0.25 × recency + 0.15 × citation impact + 0.05 if the record has an abstract`.

- Relevance blends the provider's own ranking with keyword overlap between the query and the title and abstract.
- Recency is `e^(−age/8)`.
- Impact is log-scaled citation count.

**Caching:** verified works are stored once per DOI in the `sources` collection, and later searches (for example, the other papers in a batch of related topics) reuse them instead of looking the DOI up again. Each search is cached as an ordered DOI list in `searchcaches` (7-day TTL). Topic suggestions are cached in `topics` (30-day TTL).

## Citation integrity

1. The writer only sees the verified source list. It cites by **key**: `[S3]`, `[S3; S7]`, or `[@S3]` for a narrative citation. It is told never to type author names or years.
2. Draftwise renders the APA in-text citations itself from the verified metadata. A rendered citation therefore always points at a real reference-list entry.
3. **Each section is checked as soon as it is written.** The validator flags:
   - unknown keys
   - malformed markers
   - any author–date citation the model typed itself that doesn't match a reference

   Hand-typed citations that *do* match a reference are accepted. Mis-bracketed markers such as `(S3)` or `[S 3]` are fixed without a rewrite when every key is real, and an unknown key next to valid ones (`[S2; S99]`) is dropped. If problems remain, the section is revised once, with the draft and the problems fed back. After that, the citations that could not be verified are removed.
4. **Reference coverage.** After all sections are written, any reference that is never cited triggers a revision of the section it was assigned to, with instructions to cite it. Each section gets at most one LLM rewrite in total (citation fix or coverage revision), and all revisions run in parallel. Anything still uncited is dropped from the reference list and reported. The final paper always satisfies both rules: every in-text citation is in the reference list, and every reference is cited.
5. The prompts frame the paper as secondary research. The model is told not to invent data, statistics, quotations or results, and to attribute to a source only what its title and abstract support.

**Limits.** Verification proves that each source *exists* and that its metadata is correct. It cannot prove that every sentence fairly represents a source. Read the draft against the sources before you use it, and follow your institution's rules on AI assistance.

## PDF

**PDF uses `@react-pdf/renderer`.** It renders in plain Node with no headless Chrome, so it works in a normal serverless function on Vercel, Netlify or any Node host. There is no 50 MB Chromium binary and no cold-start penalty.

The layout follows an APA 7 student paper:

- title page, abstract page, and references page
- page numbers in the header
- double spacing and 0.5″ first-line indents
- hanging indents in the references
- the tables and figure (see below), each on its own page after the references

It uses the PDF standard Times fonts, so there are no font files to ship. Those fonts only cover Latin-1 and typographic punctuation. Other characters are transliterated (`ł` → `l`), or replaced with `?` for non-Latin scripts. If you need full Unicode, register a TTF with `Font.register` in `lib/pdf/PaperDocument.tsx`.

The alternative was Puppeteer with `@sparticuz/chromium`. It gives pixel-perfect HTML output, but it is heavy and slow to cold-start, so it wasn't worth it for a fixed document layout.

## Word (.docx)

`GET /api/papers/:id/docx` returns an editable Word file built with the [`docx`](https://www.npmjs.com/package/docx) package, in plain Node (no Word, LibreOffice or browser). `lib/docx/PaperDocx.ts` builds it from the **same `PaperView`** the PDF renders, in the same order (title page, abstract, body, references, tables, figures), so the two never differ in content.

- Times New Roman 10 pt, double-spaced, US Letter with 1″ margins. Body paragraphs have a 0.5″ first-line indent.
- Word's built-in **Title**, **Heading 1** and **Heading 2** styles, so the Navigation Pane lists every section.
- Page number in the footer (a `PAGE` field, so Word keeps it right as you edit).
- References with a 0.5″ hanging indent; journal names, volumes and book titles stay italic.
- Full Unicode: text goes into the XML as UTF-8 and every script slot of the font is set, so names such as Łukasiewicz, Müller or Éclair are kept exactly. (The PDF still transliterates outside Latin-1; see above.)
- Download filenames come from the paper title, sanitised (no `\ / : * ? " < > |` or control characters, at most 120 characters, cut at a word). The header carries an ASCII fallback plus the full UTF-8 name (`filename*`).

### Tables and figures

Every finished paper has two tables and one figure, built only from the verified source metadata and the paper's own citations. They add no model-written data.

- **Table 1**, *Characteristics of the Sources Reviewed*: author(s), year, title and venue of every reference.
- **Table 2**, *In-Text Citations by Section*: citations and distinct sources cited per section, with a total.
- **Figure 1**, *Publication Years of the Sources Reviewed*: a bar chart (5-year bins once the years span more than 15).

In Word the tables are **real, editable Word tables** (APA style: horizontal rules only, header row repeats across pages) with "Table n" / italic-title captions in the Caption style. In the PDF they are drawn with react-pdf views.

**How charts are rendered.** react-pdf has no built-in chart support, and the deployment host can't be assumed to have a browser, `canvas`, native image libraries or system fonts. So `lib/charts/` draws the chart into an RGB raster in plain TypeScript (with a built-in 5×7 bitmap font for the labels) and encodes the PNG with Node's own `zlib`. It has no dependencies and no native code, so it renders identically on Vercel, Netlify or any Node host. The PDF and the Word file embed **the same PNG bytes** (1600×900 px, printed 6″ wide), and the web preview loads it from `GET /api/papers/:id/figures/:n`. In Word the figure carries alt text listing every value.

## ZIP

**ZIP uses `jszip`** (pure JS, in memory). `GET /api/export/zip?ids=a,b&format=pdf|docx|both` returns up to 20 finished papers, one file per paper and format, named after the paper title. The batch page and "My papers" let you choose **PDF only**, **Word only** or **both** (the default). Markdown is still available per paper from its page.

## API

| Method & path | Purpose |
| --- | --- |
| `POST /api/topics` | `{ discipline, interests?, level, count?, exclude? }` → `count` topic ideas (cached unless `exclude` is given) |
| `GET /api/sources?q=&n=` | Preview the verified sources for a topic |
| `POST /api/batches` | `{ topic, requested, topics: [{ topic, searchQuery?, paperType }], ...settings }` → one job per topic → `202 { id, paperIds }` |
| `GET /api/batches/:id` | Per-paper status of a batch (also starts queued papers when slots free up) |
| `POST /api/papers` | Create one paper job → `202 { id }` |
| `GET /api/papers` | List papers |
| `GET /api/papers/:id` | Job status and paper so far (resumes a stalled job) |
| `GET /api/papers/:id/stream` | SSE progress stream (also drives the job) |
| `POST /api/papers/:id/retry` | Re-queue one failed paper in place |
| `GET /api/papers/:id/pdf` · `/docx` · `/markdown` | Downloads |
| `GET /api/papers/:id/figures/:n` | Figure n as PNG |
| `DELETE /api/papers/:id` | Delete |
| `GET /api/export/zip?ids=&format=` | ZIP of finished papers (`pdf`, `docx` or `both`) |

## Testing

```bash
npm test          # unit tests + an end-to-end pipeline test (all HTTP mocked, no keys or DB needed)
npm run typecheck
# Live check of the sources layer against the real OpenAlex/Crossref APIs, then a sample PDF + .docx:
npx tsx --conditions=react-server scripts/smoke.ts "your topic" 8 sources.json
npx tsx scripts/smoke-pdf.ts sources.json sample.pdf   # also writes sample.docx
# Where the time goes: generate one real paper and print a per-stage timing table (deletes it afterwards unless --keep).
# --direct runs it in this process without taking a generation slot, so a running batch isn't blocked.
npx tsx --env-file=.env.local --conditions=react-server scripts/profile-paper.ts "your topic" [--direct] [--length=medium] [--sources=10]
# Same pipeline against mocked providers on a virtual clock (deterministic, seconds to run, no keys):
npx tsx --conditions=react-server scripts/bench-pipeline.ts --scenario=typical|contended|storm|calm|rewrites [--papers=4]
```

Every paper records per-stage timing spans (`lib/perf/timing.ts`): each provider search, DOI verification, outline, every section call (first draft or rewrite), citation checks, abstract, database writes, and the time spent waiting on retries and rate limits. When a paper finishes, the server logs a summary table (`[timing] paper …`) and the token summary (`[tokens] paper …`). `profile-paper.ts` prints both.

Other suites: `tests/llm.test.ts` covers the Gemini 429/500/503 retries, the Groq fallback and the cool-down. It also covers daily-quota exhaustion (no retries, remembered until midnight Pacific, `CapacityError` when every provider is out), the Gemini requests-per-minute throttle, Groq request sizing and tokens-per-minute waits, one-at-a-time Groq calls, and token accounting. The pipeline test also checks that Groq calls never overlap and stay under 8K tokens. `tests/batch.test.ts` covers the paper-count selector, topic replacement and the concurrency limit (including a simulated batch with racing workers). `tests/docx.test.ts` unzips a generated .docx and checks headings, tables, references, Unicode names, the figure, styles and the footer.

The pipeline test plays a deliberately unreliable LLM. It cites a source that doesn't exist, leaves sources uncited, and cites inside the abstract. One of its DOIs doesn't resolve. The test asserts that the validator catches and repairs all of it.

## Deploying

- **Vercel:** set the env vars and deploy. Routes declare `maxDuration = 60`. On the Hobby plan, keep `LLM_TIMEOUT_MS` below the function limit. Long generations simply span several invocations.
- **Any Node host** (`npm run build && npm start`): there are no time limits, so a job usually finishes in a single worker.
- **Security:** there is no authentication. Anyone who can reach the app can generate papers on your API keys. Put it behind auth (for example Auth.js or your host's password protection) before exposing it publicly.

## Project layout

```
app/                 pages + route handlers (app/api/**)
components/          UI (shadcn/ui in components/ui)
hooks/use-paper.ts   SSE + polling client
lib/scholarly/       sources layer (OpenAlex, Crossref, Semantic Scholar, aggregator, APA)
lib/llm/             Groq + Gemini over fetch, JSON helpers
lib/paper/           prompts, pipeline (state machine), runner (leases + concurrency), citations/validator, exhibits (tables/figures)
lib/batch/           paper-count selector, topic pool, concurrency rules (pure, unit-tested)
lib/pdf/             react-pdf document
lib/docx/            Word document (docx package)
lib/charts/          dependency-free PNG chart renderer shared by PDF and Word
lib/models/          Mongoose models
```
