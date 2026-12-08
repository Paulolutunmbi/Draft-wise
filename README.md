# Draftwise

Draftwise drafts APA 7 papers that cite only real, DOI-verified scholarly sources. It searches the literature, writes one section at a time citing only the works it found (plus any references you paste), then checks the in-text citations against the reference list before it hands you a PDF.

**Stack:** Next.js 16 (App Router, TypeScript), Tailwind CSS 4, shadcn/ui, MongoDB (Mongoose), and Next.js Route Handlers as the backend. There is no separate server. All API keys stay on the server.

## Quick start

```bash
cp .env.example .env.local   # fill in the keys
npm install
npm run dev                  # http://localhost:3000
```

You need:

- **At least one LLM key.** `GROQ_API_KEY` and/or `GEMINI_API_KEY`. `TOPIC_PROVIDER` and `PAPER_PROVIDER` (`groq` or `gemini`) choose which one handles each task. If the chosen provider has no key, the other one is used.
- **Groq models (optional).** `GROQ_TOPIC_MODEL` (default `openai/gpt-oss-20b`) handles topic suggestions. `GROQ_PAPER_MODEL` (default `openai/gpt-oss-120b`) handles outlines, sections and abstracts. Groq retires models without much notice, so check which ones your key can use with `GET https://api.groq.com/openai/v1/models`. Pick text-generation models only, not the whisper, orpheus, prompt-guard, safeguard or allam entries. `qwen/qwen3.8-27b` also works. These are reasoning models: the client keeps their reasoning out of the reply and adds 2,048 tokens of headroom to each request's limit. If Groq answers `404 model_not_found`, the server logs which variable to change and falls back to Gemini when `GEMINI_API_KEY` is set. Without a Gemini key, the request fails with that same message.
- **Gemini models (optional).** `GEMINI_TOPIC_MODEL` (default `gemini-3.5-flash-lite`) handles topic suggestions. `GEMINI_PAPER_MODEL` (default `gemini-3.8-flash`) handles outlines, sections and abstracts. Google retires models for new projects, so check which ones your key can use with `GET https://generativelanguage.googleapis.com/v1beta/models`. A `models/` prefix is accepted. Pick text-generation models only. The image, tts, lyria, omni, transcribe, robotics, antigravity and deep-research models are rejected, and so are the `gemini-4-*` models, which are paid only. Gemini 3.x models are asked for a low thinking level, and each request's output limit gets 4,096 tokens of headroom for thinking. Thinking stays out of the parsed reply. If Gemini answers `404` "no longer available", the server logs a pointer to the models endpoint and the variable to change. The server also logs a clear message for a `429` that still fails after retries, and for a quota error saying the free tier has no quota for the model. In all three cases the call falls back to Groq (the matching `GROQ_TOPIC_MODEL` or `GROQ_PAPER_MODEL`) when `GROQ_API_KEY` is set. A call that is already a fallback is never sent back to the first provider.
- **MongoDB.** A local `mongod` or a free Atlas cluster in `MONGODB_URI`.
- **OpenAlex.** Set `OPENALEX_API_KEY`. Also set `CROSSREF_MAILTO` so your requests go to Crossref's faster "polite" pool.
- **Semantic Scholar (optional).** Without `SEMANTIC_SCHOLAR_API_KEY` it is skipped silently.

## How a paper is generated

```
POST /api/papers  ──► job saved in MongoDB (status: queued) ──► 202 { id }
                         │
                         ▼  worker runs short persisted steps, one LLM call each:
   sources → outline → section 1 … section n → validate ⇄ (regenerate section) → abstract → finalize
                         ▲
UI: EventSource /api/papers/:id/stream  (falls back to polling GET /api/papers/:id)
```

- **One paper per request.** `POST /api/papers` stores the job and returns its id right away. The work runs after the response is sent (`after()`, which maps to `waitUntil` on Vercel).
- **Built to survive serverless timeouts.** Each step is saved to MongoDB before the next one starts. A worker holds a lease (`lockedUntil`) and keeps starting steps until its time budget runs out (`JOB_STEP_BUDGET_MS`, default 30 s). If a function is killed partway through, the lease expires and the next status poll or stream connection picks the job up again. At worst, one step runs twice. A transient failure (a 429 or 5xx after retries) backs off and retries. The job only fails after 4 consecutive failures, or straight away on a config error or when there are too few sources.
- **Streaming progress.** The SSE endpoint sends a `paper` event every time the job changes, so sections show up as they are written. While the stream is open it also drives the job. It closes after about 50 s and `EventSource` reconnects on its own. If the stream keeps failing, the UI falls back to polling.

## Scholarly sources layer (`lib/scholarly/`)

| File | What it does |
| --- | --- |
| `openalex.ts` | Searches `/works` (DOI-bearing, non-retracted articles, reviews, books and chapters). Rebuilds abstracts from `abstract_inverted_index` and sends `api_key`. |
| `crossref.ts` | Resolves each DOI for authoritative metadata, sending `mailto` (query param and User-Agent). If Crossref doesn't know a DOI (e.g. DataCite), falls back to doi.org CSL-JSON content negotiation. Also does a strict bibliographic lookup for pasted references. |
| `semanticscholar.ts` | Optional. Returns `[]` when there is no key or the call fails. |
| `aggregator.ts` | Queries all providers in parallel, de-duplicates by DOI and normalised title, drops records missing author, year or title, ranks the rest, verifies them against Crossref, caches in MongoDB, and returns N verified sources. |
| `apa.ts` | APA 7 reference entries (journal article, book, chapter; 1–20 authors, 21+ with an ellipsis; italic runs; DOI as a URL). In-text citations: `(Smith, 2020)`, `(Smith & Lee, 2020)`, `(Smith et al., 2020)`, narrative `Smith and Lee (2020)`. Same author(s) and year get `2020a/2020b`. |
| `userRefs.ts` | Pasted references, one per line. A DOI is resolved via Crossref. Free text gets a Crossref bibliographic match, accepted only if the matched title appears in your text. Anything else falls back to a local APA parse. |

All HTTP calls go through `lib/http.ts`: per-attempt timeouts, exponential backoff with jitter, and `429` / `Retry-After` handling (both the seconds and HTTP-date forms). If the server asks for a wait longer than a request can afford, the call gives up instead.

**Ranking:** `0.55 × relevance + 0.25 × recency + 0.15 × citation impact + 0.05 if the record has an abstract`.

- Relevance blends the provider's own ranking with keyword overlap between the query and the title and abstract.
- Recency is `e^(−age/8)`.
- Impact is log-scaled citation count.

**Caching:** verified works are stored once per DOI in the `sources` collection. Each search is cached as an ordered DOI list in `searchcaches` (7-day TTL). Topic suggestions are cached in `topics` (30-day TTL).

## Citation integrity

1. The writer only sees the verified source list. It cites by **key**: `[S3]`, `[S3; S7]`, or `[@S3]` for a narrative citation. It is told never to type author names or years.
2. Draftwise renders the APA in-text citations itself from the verified metadata. A rendered citation therefore always points at a real reference-list entry.
3. **Each section is checked as soon as it is written.** The validator flags:
   - unknown keys
   - malformed markers
   - any author–date citation the model typed itself that doesn't match a reference

   Hand-typed citations that *do* match a reference are accepted. A section with problems is regenerated with the problems fed back (up to 3 attempts). After that, the citations that could not be verified are removed.
4. **Reference coverage.** After all sections are written, any reference that is never cited triggers regeneration of the section it was assigned to, with instructions to cite it (up to 2 revisions per section). Anything still uncited is dropped from the reference list and reported. The final paper always satisfies both rules: every in-text citation is in the reference list, and every reference is cited.
5. The prompts frame the paper as secondary research. The model is told not to invent data, statistics, quotations or results, and to attribute to a source only what its title and abstract support.

**Limits.** Verification proves that each source *exists* and that its metadata is correct. It cannot prove that every sentence fairly represents a source. Read the draft against the sources before you use it, and follow your institution's rules on AI assistance.

## PDF and ZIP

**PDF uses `@react-pdf/renderer`.** It renders in plain Node with no headless Chrome, so it works in a normal serverless function on Vercel, Netlify or any Node host. There is no 50 MB Chromium binary and no cold-start penalty.

The layout follows an APA 7 student paper:

- title page, abstract page, and references page
- page numbers in the header
- double spacing and 0.5″ first-line indents
- hanging indents in the references

It uses the PDF standard Times fonts, so there are no font files to ship. Those fonts only cover Latin-1 and typographic punctuation. Other characters are transliterated (`ł` → `l`), or replaced with `?` for non-Latin scripts. If you need full Unicode, register a TTF with `Font.register` in `lib/pdf/PaperDocument.tsx`.

The alternative was Puppeteer with `@sparticuz/chromium`. It gives pixel-perfect HTML output, but it is heavy and slow to cold-start, so it wasn't worth it for a fixed document layout.

**ZIP uses `jszip`** (pure JS, in memory). `GET /api/export/zip?ids=a,b` returns up to 20 finished papers. Each one gets its own folder with a PDF, a Markdown file and `references.txt`.

## API

| Method & path | Purpose |
| --- | --- |
| `POST /api/topics` | `{ discipline, interests?, level }` → topic ideas (cached) |
| `GET /api/sources?q=&n=` | Preview the verified sources for a topic |
| `POST /api/papers` | Create one paper job → `202 { id }` |
| `GET /api/papers` | List papers |
| `GET /api/papers/:id` | Job status and paper so far (resumes a stalled job) |
| `GET /api/papers/:id/stream` | SSE progress stream (also drives the job) |
| `GET /api/papers/:id/pdf` · `/markdown` | Downloads |
| `DELETE /api/papers/:id` | Delete |
| `GET /api/export/zip?ids=` | ZIP of finished papers |

## Testing

```bash
npm test          # unit tests + an end-to-end pipeline test (all HTTP mocked, no keys or DB needed)
npm run typecheck
# Live check of the sources layer against the real OpenAlex/Crossref APIs, then a sample PDF:
npx tsx --conditions=react-server scripts/smoke.ts "your topic" 8 sources.json
npx tsx scripts/smoke-pdf.ts sources.json sample.pdf
```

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
lib/paper/           prompts, pipeline (state machine), runner (leases), citations/validator
lib/pdf/             react-pdf document
lib/models/          Mongoose models
```
