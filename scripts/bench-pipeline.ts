/**
 * Deterministic replay benchmark for the generation pipeline.
 *   npx tsx --conditions=react-server scripts/bench-pipeline.ts [--scenario=typical|storm|calm] [--papers=1] [--json]
 *
 * Every HTTP provider (OpenAlex, Semantic Scholar, Crossref, doi.org, Gemini, Groq) is mocked with
 * latencies and failure rates calibrated from a real profiled run (scripts/profile-paper.ts), and
 * the paper record lives in memory with a simulated MongoDB round trip. Time is virtual: timers
 * advance instantly when the process is idle, so a 20-minute paper replays in seconds and the same
 * scenario gives the same timings before and after a change. Only `Math.random` jitter is seeded.
 *
 * Measures pipeline time only (not PDF/DOCX, which are CPU-bound; see profile-paper.ts).
 */
import { createHash } from "node:crypto";
import type { PaperRecord } from "@/lib/models/Paper";

// ---------------------------------------------------------------------------- virtual clock

const realSetImmediate = setImmediate;
let now = Date.parse("2026-01-01T00:00:00Z");
const origin = now;
let seq = 0;
const timers = new Map<number, { at: number; seq: number; fn: (...a: unknown[]) => void; args: unknown[] }>();

type Handle = { id: number; unref(): Handle; ref(): Handle; hasRef(): boolean; refresh(): Handle; [Symbol.toPrimitive](): number };
function handle(id: number): Handle {
  const h: Handle = { id, unref: () => h, ref: () => h, hasRef: () => true, refresh: () => h, [Symbol.toPrimitive]: () => id };
  return h;
}
globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
  const id = ++seq;
  timers.set(id, { at: now + Math.max(0, Number(ms) || 0), seq: id, fn, args });
  return handle(id);
}) as unknown as typeof setTimeout;
globalThis.clearTimeout = ((h: Handle | number | undefined) => {
  if (h !== undefined) timers.delete(typeof h === "object" ? h.id : h);
}) as typeof clearTimeout;
Date.now = () => now;
performance.now = () => now - origin;
AbortSignal.timeout = (ms: number) => {
  const c = new AbortController();
  setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
  return c.signal;
};

/** Run `main` on the virtual clock: whenever nothing is runnable, jump to the next timer. */
async function runVirtual<T>(main: () => Promise<T>): Promise<T> {
  let done = false;
  const p = main().finally(() => (done = true));
  p.catch(() => {});
  while (!done) {
    for (let i = 0; i < 25 && !done; i++) await new Promise((r) => realSetImmediate(r));
    if (done) break;
    if (!timers.size) throw new Error("deadlock: nothing runnable and no timers pending");
    let next: [number, { at: number; seq: number; fn: (...a: unknown[]) => void; args: unknown[] }] | undefined;
    for (const e of timers) if (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[1].seq < next[1].seq)) next = e;
    timers.delete(next![0]);
    now = Math.max(now, next![1].at);
    next![1].fn(...next![1].args);
  }
  return p;
}

const vsleep = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    });
  });

// Seeded jitter (mulberry32) so backoff is reproducible.
let rngState = 0x9e3779b9;
Math.random = () => {
  rngState |= 0;
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const h32 = (s: string) => createHash("sha1").update(s).digest().readUInt32BE(0);

// ---------------------------------------------------------------------------- scenario

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
const scenarioName = (flag("scenario") ?? "typical") as keyof typeof SCENARIOS;
const papers = Number(flag("papers") ?? 1);

interface Scenario {
  /** Provider latencies (ms). */
  openAlexMs: number;
  s2Ms: number;
  /** 1 in N Semantic Scholar requests is answered 429 (Retry-After: 1); 1 = all, 0 = never. */
  s2RateLimitEvery: number;
  /** Fraction of Crossref lookups that hang until the client times out. */
  crossrefHangRate: number;
  crossrefMs: number;
  /** MongoDB round trip, plus transfer time for documents read back (bytes per ms). */
  dbMs: number;
  dbBytesPerMs: number;
  /** Gemini: fixed latency + per output token. */
  geminiBaseMs: number;
  geminiPerTokenMs: number;
  /** Latency of a 503 answer. */
  gemini503Ms: number;
  /** Share of Gemini calls hit by 503s, and how many each (≥6 means "until fallback"). */
  gemini503Rate: number;
  gemini503Counts: number[];
  /** Share of Gemini calls answered 429 (quota) and how many times each. */
  gemini429Rate: number;
  gemini429Counts: number[];
  groqBaseMs: number;
  groqPerTokenMs: number;
  /** Fake writer misbehaves more: mis-bracketed markers, rewrites that still cite unknown keys. */
  sloppyWriter?: boolean;
}

// Calibrated from the real profiled run (Phase 1): healthy Gemini sections take ~25 s (≈6 s +
// 22 ms per output token), Groq ~10 s; Crossref ~300 ms per DOI; MongoDB writes ~150 ms and full
// paper reads ~2.5 s for 59 KB (≈25 KB/s on this link). "contended" is what the real run hit: the
// Gemini key's quota exhausted (every call 429s until it falls back to Groq) and Semantic Scholar 429s.
const base = {
  openAlexMs: 2600,
  s2Ms: 2300,
  s2RateLimitEvery: 0,
  crossrefHangRate: 0,
  crossrefMs: 300,
  dbMs: 150,
  dbBytesPerMs: 25,
  geminiBaseMs: 6000,
  geminiPerTokenMs: 22,
  gemini503Ms: 1500,
  gemini503Rate: 0,
  gemini503Counts: [1],
  gemini429Rate: 0,
  gemini429Counts: [1],
  groqBaseMs: 3000,
  groqPerTokenMs: 8,
};
const SCENARIOS: Record<string, Scenario> = {
  /** Gemini mostly healthy; about a third of calls see 503 "high demand"; occasional slow Crossref. */
  typical: { ...base, s2RateLimitEvery: 2, crossrefHangRate: 0.05, gemini503Rate: 0.35, gemini503Counts: [1, 2, 3, 6] },
  /** The measured run: Gemini quota exhausted, Semantic Scholar rate-limited. */
  contended: { ...base, s2RateLimitEvery: 1, gemini429Rate: 1, gemini429Counts: [6] },
  /** Heavy overload: most calls 503 several times, more slow Crossref lookups. */
  storm: { ...base, s2RateLimitEvery: 1, crossrefHangRate: 0.15, gemini503Rate: 0.8, gemini503Counts: [2, 4, 6, 6] },
  /** Everything healthy. */
  calm: base,
  /** Healthy providers, but a writer that needs citation fixes (exercises rewrite limits). */
  rewrites: { ...base, sloppyWriter: true },
};
const sc = SCENARIOS[scenarioName];
if (!sc) throw new Error(`unknown scenario ${scenarioName}`);

process.env.GEMINI_API_KEY = "bench";
process.env.GROQ_API_KEY = "bench";
process.env.PAPER_PROVIDER = "gemini";
process.env.SEMANTIC_SCHOLAR_API_KEY = "bench";
process.env.OPENALEX_API_KEY = "bench";
// MongoDB is simulated in memory (see fake persistence below); the URI only enables the cache paths.
process.env.MONGODB_URI = "mongodb://bench.invalid/draftwise";
delete process.env.GEMINI_PAPER_MODEL;
delete process.env.GROQ_PAPER_MODEL;

// ---------------------------------------------------------------------------- fake providers

const counters = { openalex: 0, s2: 0, crossref: 0, gemini: 0, gemini503: 0, gemini429: 0, groq: 0 };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** 40 candidate works per topic, drawn from a shared pool so related topics overlap. */
function worksFor(query: string) {
  // Related topics (one batch) draw from one literature: their candidate windows overlap heavily.
  const base = 100 + (h32(query) % 12);
  return Array.from({ length: 40 }, (_, i) => {
    const n = (base + i) % 1000;
    const doi = `10.5555/w${n}`;
    return {
      n,
      doi,
      title: `Study ${n} on ${query.split(" ").slice(0, 3).join(" ")} and related outcomes`,
      year: 2012 + (n % 13),
      authors: [`Ada Lovel${n}`, `Bo Chen${n}`],
      abstract: n % 5 === 0 ? undefined : `This study (${n}) examines ${query}. Findings are mixed.`,
      // Some OpenAlex records lack volume/issue/pages, so Crossref is needed for those.
      biblioComplete: n % 3 !== 0,
    };
  });
}

let lastS2 = -Infinity;

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const signal = init?.signal;

  if (url.startsWith("https://api.openalex.org/works")) {
    counters.openalex++;
    await vsleep(sc.openAlexMs, signal);
    const u = new URL(url);
    const list = worksFor(u.searchParams.get("search") ?? "x").slice(0, 30);
    return json({
      meta: { count: list.length },
      results: list.map((w) => ({
        id: `https://openalex.org/W${w.n}`,
        doi: `https://doi.org/${w.doi}`,
        display_name: w.title,
        publication_year: w.year,
        type: "article",
        cited_by_count: (w.n * 7) % 300,
        authorships: w.authors.map((a) => ({ author: { display_name: a } })),
        primary_location: { source: { display_name: "Journal of Synthetic Studies", host_organization_name: "Synthetic Press" } },
        biblio: w.biblioComplete ? { volume: String(w.n % 40), issue: "2", first_page: "10", last_page: "30" } : {},
        abstract_inverted_index: w.abstract ? Object.fromEntries(w.abstract.split(" ").map((word, i) => [word, [i]])) : null,
      })),
    });
  }

  if (url.startsWith("https://api.semanticscholar.org/")) {
    counters.s2++;
    const gap = now - lastS2;
    lastS2 = now;
    // The real API enforces 1 request/second per key.
    if (gap < 1000 || (sc.s2RateLimitEvery && (counters.s2 - 1) % sc.s2RateLimitEvery === 0)) {
      await vsleep(300, signal);
      return json({ message: "Too Many Requests" }, 429, { "Retry-After": "1" });
    }
    await vsleep(sc.s2Ms, signal);
    const q = new URL(url).searchParams.get("query") ?? "x";
    return json({
      data: worksFor(q)
        .slice(10, 30)
        .map((w) => ({ title: w.title, year: w.year, abstract: w.abstract, citationCount: w.n % 90, externalIds: { DOI: w.doi }, authors: w.authors.map((name) => ({ name })), journal: { name: "Journal of Synthetic Studies" } })),
    });
  }

  const cr = url.match(/^https:\/\/api\.crossref\.org\/works\/(10\.5555\/w(\d+))/);
  if (cr) {
    counters.crossref++;
    const n = Number(cr[2]);
    if ((h32(`hang${n}`) % 1000) / 1000 < sc.crossrefHangRate) {
      await vsleep(10 * 60_000, signal); // until the client's timeout aborts it
    }
    await vsleep(sc.crossrefMs, signal);
    if (n % 17 === 0) return json({ status: "error" }, 404);
    return json({
      message: {
        DOI: `10.5555/w${n}`,
        title: [`Study ${n}`],
        author: [
          { family: `Lovel${n}`, given: "Ada" },
          { family: `Chen${n}`, given: "Bo" },
        ],
        issued: { "date-parts": [[2012 + (n % 13)]] },
        "container-title": ["Journal of Synthetic Studies"],
        volume: String(n % 40),
        issue: "2",
        page: "10-30",
        type: "journal-article",
      },
    });
  }
  if (url.startsWith("https://doi.org/")) {
    await vsleep(800, signal);
    return new Response("not found", { status: 404 });
  }

  if (url.startsWith("https://generativelanguage.googleapis.com/")) {
    counters.gemini++;
    const body = JSON.parse(String(init?.body));
    const system: string = body.systemInstruction.parts[0].text;
    const prompt: string = body.contents[0].parts[0].text;
    // How many 503s this request gets before succeeding, keyed by what the call is (not its exact
    // wording), so prompt edits don't reshuffle which calls fail.
    const key = h32(callIdentity(system, prompt));
    const hit = (key % 1000) / 1000 < sc.gemini503Rate;
    const failures = hit ? sc.gemini503Counts[(key >>> 10) % sc.gemini503Counts.length] : 0;
    const quota = (((key >>> 3) % 1000) / 1000 < sc.gemini429Rate) ? sc.gemini429Counts[(key >>> 12) % sc.gemini429Counts.length] : 0;
    const seen = (attemptsByKey.get(key) ?? 0) + 1;
    attemptsByKey.set(key, seen);
    if (seen <= quota) {
      counters.gemini429++;
      await vsleep(400, signal);
      return json({ error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } }, 429);
    }
    if (seen - quota <= failures) {
      counters.gemini503++;
      await vsleep(sc.gemini503Ms, signal);
      return json({ error: { code: 503, message: "The model is overloaded due to high demand. Please try again later.", status: "UNAVAILABLE" } }, 503);
    }
    const { text, tokens } = llmReply(system, prompt);
    await vsleep(sc.geminiBaseMs + tokens * sc.geminiPerTokenMs, signal);
    return json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
  }

  if (url.startsWith("https://api.groq.com/")) {
    counters.groq++;
    const body = JSON.parse(String(init?.body));
    const { text, tokens } = llmReply(body.messages[0].content, body.messages[1].content);
    await vsleep(sc.groqBaseMs + tokens * sc.groqPerTokenMs, signal);
    return json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
  }

  throw new Error(`bench: unexpected fetch ${url}`);
}
const attemptsByKey = new Map<number, number>();

/** "outline", "abstract", or "<heading>|draft|rewrite|revision". */
function callIdentity(system: string, prompt: string): string {
  if (system.includes("plan well-structured")) return "outline";
  if (system.includes("concise APA 7 abstracts")) return "abstract";
  const heading = prompt.match(/Section to write: "([^"]+)"/)?.[1] ?? "?";
  const kind = /also cites S\d/.test(prompt) ? "revision" : prompt.includes("citation problems") ? "rewrite" : "draft";
  return `${heading}|${kind}`;
}
globalThis.fetch = fakeFetch as typeof fetch;

// ---------------------------------------------------------------------------- fake LLM

const HEADINGS = ["Introduction", "Background", "Theoretical Framework", "Evidence Review", "Discussion", "Conclusion"];

function llmReply(system: string, user: string): { text: string; tokens: number } {
  if (system.includes("plan well-structured")) {
    const keys = [...new Set([...user.matchAll(/^(S\d+) — /gm)].map((m) => m[1]))];
    const sections = HEADINGS.map((heading, i) => ({
      heading,
      purpose: `Purpose of ${heading}`,
      // Leave the last key unassigned on purpose (the pipeline must place it).
      sourceKeys: keys.slice(0, -1).filter((_, j) => j % HEADINGS.length === i || (i === 0 && j < 2)),
      targetWords: i === 0 || i === HEADINGS.length - 1 ? 350 : 600,
    }));
    return { text: JSON.stringify({ title: "A Synthetic Review", keywords: ["a", "b", "c", "d"], sections }), tokens: 900 };
  }
  if (system.includes("concise APA 7 abstracts")) {
    return { text: JSON.stringify({ abstract: `This paper reviews the literature. ${"It finds mixed results across settings. ".repeat(8)}`, keywords: ["a", "b", "c", "d"] }), tokens: 450 };
  }
  const heading = user.match(/Section to write: "([^"]+)"/)?.[1] ?? "?";
  const words = Number(user.match(/Length: about (\d+) words/)?.[1] ?? 400);
  const primary = [...new Set([...(user.split("Primary sources for this section")[1]?.split("Other sources")[0] ?? "").matchAll(/^(S\d+) — /gm)].map((m) => m[1]))];
  const mustCite = user.match(/also cites ((?:S\d+(?:, )?)+)/)?.[1].split(", ") ?? [];
  const rewrite = user.includes("citation problems");
  const hk = h32(heading);
  let cites = [...primary];
  // Some first drafts cite a key that does not exist (citation rewrite needed) ...
  let invalid = !rewrite && !mustCite.length && hk % 3 === 0 ? " Some argue otherwise [S99]." : "";
  if (sc.sloppyWriter) {
    // Half the sections' rewrites still cite an unknown key; every draft mis-brackets one marker.
    if (rewrite && hk % 2 === 0) invalid = " Others disagree [S98].";
    if (!rewrite && !mustCite.length && hk % 3 !== 0) invalid += " Earlier work agrees (S1).";
  }
  // ... and some leave their last primary source uncited (coverage revision needed).
  if (!mustCite.length && hk % 4 === 1 && cites.length > 1) cites = cites.slice(0, -1);
  cites = [...new Set([...cites, ...mustCite])];
  // Realistic length (about the requested words), so the stored paper is as large as a real one.
  const filler = (n: number) => Array.from({ length: n }, (_, w) => ["evidence", "suggests", "that", "outcomes", "vary", "across", "settings", "and", "samples"][w % 9]).join(" ");
  const per = Math.max(30, Math.round(words / Math.max(1, cites.length)));
  const paras =
    cites.map((k, i) => `Paragraph ${i + 1} of ${heading} discusses prior findings [${k}]. ${filler(per)}.`).join("\n\n") || `${heading} body. ${filler(words)}.`;
  return { text: paras + invalid, tokens: Math.round(words * 1.4) };
}

// ---------------------------------------------------------------------------- fake persistence

const docs = new Map<string, PaperRecord>();

function applyUpdate(doc: PaperRecord, update: Record<string, Record<string, unknown>>) {
  const target = doc as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(update.$set ?? {})) {
    const m = k.match(/^sections\.(\d+)$/);
    if (m) doc.sections[Number(m[1])] = v as PaperRecord["sections"][number];
    else target[k] = v;
  }
  for (const [k, v] of Object.entries(update.$push ?? {})) {
    const each = (v as { $each?: unknown[] }).$each ?? [v];
    target[k] = [...((target[k] as unknown[]) ?? []), ...each];
  }
}

// ---------------------------------------------------------------------------- run

const TOPICS = [
  "How does remote work affect employee well-being and productivity",
  "Remote work, burnout and work-life balance among knowledge workers",
  "Hybrid work arrangements and team collaboration outcomes",
  "Digital communication tools and remote employee engagement",
];

/** Minimal in-memory stand-in for a mongoose model's query API, enough for the cache code. */
function memoryModel(keyField: string) {
  const rows = new Map<string, Record<string, unknown>>();
  const match = (row: Record<string, unknown>, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([k, v]) => {
      const val = row[k];
      if (v && typeof v === "object" && "$in" in v) return (v.$in as unknown[]).includes(val);
      if (v && typeof v === "object" && "$gt" in v) return val instanceof Date && val > (v.$gt as Date);
      return val === v;
    });
  const lean = <T>(fn: () => T) => ({ lean: async () => (await vsleep(sc.dbMs), structuredClone(fn())) });
  const upsert = (filter: Record<string, unknown>, update: { $set?: Record<string, unknown> }) => {
    const key = String(filter[keyField]);
    rows.set(key, { ...(rows.get(key) ?? { [keyField]: key }), ...(update.$set ?? {}) });
  };
  return {
    rows,
    model: {
      findOne: (filter: Record<string, unknown>) => lean(() => [...rows.values()].find((r) => match(r, filter)) ?? null),
      find: (filter: Record<string, unknown>) => lean(() => [...rows.values()].filter((r) => match(r, filter))),
      updateOne: async (filter: Record<string, unknown>, update: { $set?: Record<string, unknown> }) => (await vsleep(sc.dbMs), upsert(filter, update), { acknowledged: true }),
      bulkWrite: async (ops: { updateOne: { filter: Record<string, unknown>; update: { $set?: Record<string, unknown> } } }[]) => {
        await vsleep(sc.dbMs);
        for (const op of ops) upsert(op.updateOne.filter, op.updateOne.update);
        return { ok: 1 };
      },
    },
  };
}

async function main() {
  const mongoose = (await import("mongoose")).default;
  Object.assign(mongoose, { connect: async () => mongoose });
  const { Source, SearchCache } = await import("@/lib/models/Source");
  const sources = memoryModel("doi");
  const searches = memoryModel("key");
  Object.assign(Source, sources.model);
  Object.assign(SearchCache, searches.model);
  const { Paper } = await import("@/lib/models/Paper");
  Object.assign(Paper, {
    updateOne: async (filter: { _id: unknown }, update: Record<string, Record<string, unknown>>) => {
      await vsleep(sc.dbMs);
      const d = docs.get(String(filter._id));
      if (d) applyUpdate(d, update);
      return { acknowledged: true, matchedCount: d ? 1 : 0, modifiedCount: d ? 1 : 0 };
    },
    findById: (id: unknown, projection?: Record<string, number>) => ({
      lean: async () => {
        const d = docs.get(String(id)) as unknown as Record<string, unknown> | undefined;
        if (!d) return null;
        // Apply the projection (inclusive or exclusive) and charge transfer time for what is read.
        const keys = Object.keys(projection ?? {});
        const include = keys.length && Object.values(projection!).some((v) => v === 1);
        const out = Object.fromEntries(
          Object.entries(d).filter(([k]) => (!keys.length ? true : include ? keys.includes(k) || k === "_id" : !keys.includes(k))),
        );
        await vsleep(sc.dbMs + JSON.stringify(out).length / sc.dbBytesPerMs);
        return structuredClone(out);
      },
    }),
  });
  const { runStep } = await import("@/lib/paper/pipeline");
  // Read the record back the way the runner does (older versions read all of it).
  const runner = (await import("@/lib/paper/runner")) as { STEP_FIELDS?: Record<string, number> };
  const stepFields = runner.STEP_FIELDS;
  const { summarize } = await import("@/lib/perf/timing");

  const quiet = console.info;
  const results: { topic: string; ms: number; table: string; ok: boolean | undefined; refs: number; rewrites: number; kb: number; firstSectionMs: number; lastSectionMs: number }[] = [];
  console.info = () => {};
  console.warn = () => {};
  console.error = () => {};

  const runOne = async (topic: string, i: number) => {
    const id = `00000000000000000000000${i}`;
    const doc = {
      _id: id as unknown as PaperRecord["_id"],
      options: { topic, paperType: "research-paper", level: "undergraduate", length: "medium", sourceCount: 10 },
      status: "running",
      stage: "sources",
      progress: 0,
      message: "",
      log: [],
      lockedUntil: null,
      failures: 0,
      sources: [],
      keywords: [],
      sections: [],
      references: [],
      warnings: [],
      timings: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as PaperRecord;
    docs.set(id, doc);
    const t0 = now;
    let failures = 0;
    for (let steps = 0; steps < 200; steps++) {
      try {
        // The runner renews its lease and reads the whole record back before each step.
        const current = await (Paper.findById as unknown as (id: string, f?: Record<string, number>) => { lean: () => Promise<PaperRecord> })(id, stepFields).lean();
        const more = await runStep(current);
        failures = 0;
        if (!more) break;
      } catch (err) {
        if (++failures >= 4) throw err;
        await vsleep(Math.min(60_000, 5_000 * 2 ** failures)); // runner back-off
      }
    }
    const d = docs.get(id)!;
    const summary = summarize(d.timings ?? [], now - t0);
    const rewrites = (d.timings ?? []).filter((t) => t.stage === "section" && !/first draft/.test(t.label)).length;
    // When sections become visible: a section's span ends, then its own save lands (one DB write).
    const shown = (d.timings ?? []).filter((t) => t.stage === "section" && /first draft/.test(t.label)).map((t) => t.at + t.ms + sc.dbMs - t0);
    const firstSectionMs = Math.min(...shown);
    const lastSectionMs = Math.max(...shown);
    results.push({ topic, ms: now - t0, table: summary.table, ok: d.validation?.ok, refs: d.references.length, rewrites, kb: Math.round(JSON.stringify(d).length / 1024), firstSectionMs, lastSectionMs });
    if (d.status !== "done") throw new Error(`paper ${i} ended as ${d.status}: ${d.error}`);
  };

  const t0 = now;
  await runVirtual(async () => {
    // Papers in a batch run one after another (MAX_CONCURRENT_PAPERS=1).
    for (let i = 0; i < papers; i++) await runOne(TOPICS[i % TOPICS.length], i + 1);
  });
  console.info = quiet;
  const wall = now - t0;

  if (args.includes("--json")) {
    console.log(JSON.stringify({ scenario: scenarioName, papers, wallMs: Math.round(wall), perPaper: results.map((r) => Math.round(r.ms)), firstSectionMs: results.map((r) => Math.round(r.firstSectionMs)), lastSectionMs: results.map((r) => Math.round(r.lastSectionMs)), docKB: results.map((r) => r.kb), ok: results.map((r) => r.ok), counters }));
    return;
  }
  for (const r of results.slice(0, 1)) console.log(`\n${r.table}`);
  console.log(
    `\nscenario=${scenarioName} papers=${papers} wall=${(wall / 1000).toFixed(1)}s per-paper=${results.map((r) => (r.ms / 1000).toFixed(1) + "s").join(", ")}`,
  );
  console.log(`requests: ${JSON.stringify(counters)}; validation.ok=${results.map((r) => r.ok).join(",")} refs=${results.map((r) => r.refs).join(",")} rewrites=${results.map((r) => r.rewrites).join(",")}`);
}

main().catch((e) => {
  console.log("bench failed:", e);
  process.exit(1);
});
