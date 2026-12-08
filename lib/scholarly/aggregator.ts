import "server-only";
import { createHash } from "node:crypto";
import { connectDb, isDbConfigured } from "@/lib/db";
import { annotate, timed } from "@/lib/perf/timing";
import { SearchCache, Source } from "@/lib/models/Source";
import { resolveDoi } from "./crossref";
import { hasCompleteMetadata, isCiteReady, titleKey, tokenize } from "./normalize";
import { searchOpenAlex } from "./openalex";
import { searchSemanticScholar } from "./semanticscholar";
import type { ScholarlyRecord, VerifiedSource } from "./types";

export interface AggregateOptions {
  /** Number of verified sources wanted. */
  count?: number;
  fromYear?: number;
  useCache?: boolean;
}

export interface AggregateResult {
  query: string;
  sources: VerifiedSource[];
  warnings: string[];
  /** How many unique candidates the providers returned before verification. */
  candidates: number;
  fromCache: boolean;
  /** Pending write of this result to the cache; await it alongside other work (never rejects). */
  cached?: Promise<void>;
}

type Scored = ScholarlyRecord & { score: number };

// ---------------------------------------------------------------------------
// De-duplication

function mergeRecords(a: ScholarlyRecord, b: ScholarlyRecord): ScholarlyRecord {
  const out: ScholarlyRecord = { ...a };
  for (const k of ["venue", "volume", "issue", "pages", "publisher", "doi", "url", "type"] as const) {
    if (!out[k] && b[k]) out[k] = b[k];
  }
  if (!out.year && b.year) out.year = b.year;
  if (!out.authors.length && b.authors.length) out.authors = b.authors;
  if ((b.abstract?.length ?? 0) > (out.abstract?.length ?? 0)) out.abstract = b.abstract;
  out.citedByCount = Math.max(a.citedByCount ?? 0, b.citedByCount ?? 0) || undefined;
  out.providerRank = Math.max(a.providerRank ?? 0, b.providerRank ?? 0);
  out.providers = [...new Set([...a.providers, ...b.providers])];
  return out;
}

/** Merge records describing the same work: same DOI, or same (non-trivial) normalised title. */
export function dedupeRecords(records: ScholarlyRecord[]): ScholarlyRecord[] {
  const groups: ScholarlyRecord[] = [];
  const byDoi = new Map<string, number>();
  const byTitle = new Map<string, number>();

  for (const r of records) {
    const tk = titleKey(r.title);
    let idx = r.doi ? byDoi.get(r.doi) : undefined;
    if (idx === undefined && tk.length >= 20) {
      const t = byTitle.get(tk);
      // Two different DOIs with the same title are different works (e.g. errata, reprints).
      if (t !== undefined && !(r.doi && groups[t].doi && groups[t].doi !== r.doi)) idx = t;
    }
    if (idx === undefined) {
      groups.push({ ...r });
      idx = groups.length - 1;
    } else {
      groups[idx] = mergeRecords(groups[idx], r);
    }
    const g = groups[idx];
    if (g.doi) byDoi.set(g.doi, idx);
    if (tk.length >= 20) byTitle.set(tk, idx);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Ranking: relevance (provider order + lexical overlap), recency, and citation impact.

export function rankRecords(records: ScholarlyRecord[], query: string, nowYear = new Date().getFullYear()): Scored[] {
  const q = [...new Set(tokenize(query))];
  const overlap = (tokens: Set<string>) => (q.length ? q.filter((t) => tokens.has(t)).length / q.length : 0);
  const maxCites = Math.max(1, ...records.map((r) => r.citedByCount ?? 0));

  return records
    .map((r) => {
      const lexical = 0.65 * overlap(new Set(tokenize(r.title))) + 0.35 * overlap(new Set(tokenize(r.abstract ?? "")));
      const relevance = 0.5 * (r.providerRank ?? 0) + 0.5 * lexical;
      const age = Math.max(0, nowYear - (r.year ?? nowYear - 40));
      const recency = Math.exp(-age / 8); // ~0.29 at 10 years
      const impact = Math.log10(1 + (r.citedByCount ?? 0)) / Math.log10(1 + maxCites);
      // The writer can only describe a source accurately if it has an abstract.
      const abstractBonus = r.abstract ? 0.05 : 0;
      const score = 0.55 * relevance + 0.25 * recency + 0.15 * impact + abstractBonus;
      return { ...r, score: Math.round(score * 1000) / 1000 };
    })
    .sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// Verification: every source is confirmed by its DOI. A record whose OpenAlex entry is already
// complete enough to cite is used as is; the rest are resolved against Crossref (or doi.org for
// non-Crossref DOIs). Candidates are checked best-first, a few at a time, until enough are verified.

/** DOI lookups in flight at once. */
export const VERIFY_CONCURRENCY = 5;

/** Registry-verified DOIs we already hold (from earlier papers and searches), keyed by DOI. */
type KnownSources = Map<string, VerifiedSource>;

function mergeResolved(cand: Scored, resolved: ScholarlyRecord & { verifiedVia: VerifiedSource["verifiedVia"] }): VerifiedSource | null {
  // Authoritative fields from the DOI registry; keep provider extras (abstract, citations, rank).
  const merged: ScholarlyRecord = {
    ...resolved,
    abstract: resolved.abstract && resolved.abstract.length > (cand.abstract?.length ?? 0) ? resolved.abstract : cand.abstract,
    citedByCount: Math.max(resolved.citedByCount ?? 0, cand.citedByCount ?? 0) || undefined,
    // Non-Crossref DOIs (DataCite: Zenodo, arXiv, …) are standalone works: the provider's
    // "venue" is a repository name, which APA treats as the publisher, not a journal.
    venue: resolved.verifiedVia === "crossref" ? (resolved.venue ?? cand.venue) : resolved.venue,
    providers: [...new Set([...cand.providers, ...resolved.providers])],
    providerRank: cand.providerRank,
  };
  if (!hasCompleteMetadata(merged)) return null;
  return { ...merged, year: merged.year!, verifiedVia: resolved.verifiedVia, origin: "search", score: cand.score };
}

/** Rank of a verification route when the same work turns up twice: registry-confirmed first. */
const viaRank = (v: VerifiedSource["verifiedVia"]) => (v === "crossref" ? 3 : v === "openalex" ? 2 : v === "doi.org" ? 1 : 0);

async function verifyCandidates(ranked: Scored[], count: number, warnings: string[], known: KnownSources = new Map()): Promise<VerifiedSource[]> {
  const verified: VerifiedSource[] = [];
  const pool = ranked.filter((r) => r.doi).slice(0, Math.max(count * 3, count + 10));
  let failures = 0;
  let lookups = 0;
  let fromOpenAlex = 0;
  let fromCache = 0;

  const add = (entry: VerifiedSource) => {
    if (verified.some((v) => v.doi === entry.doi)) return;
    // Same work under several DOIs (repository versions, preprint + article): keep one,
    // preferring the Crossref-registered (usually the published) version.
    const tk = titleKey(entry.title);
    const dup = tk.length >= 20 ? verified.findIndex((v) => titleKey(v.title) === tk) : -1;
    if (dup >= 0) {
      if (viaRank(entry.verifiedVia) > viaRank(verified[dup].verifiedVia)) verified[dup] = { ...entry, score: verified[dup].score };
      return;
    }
    verified.push(entry);
  };

  const verifyOne = async (cand: Scored): Promise<VerifiedSource | null> => {
    const cached = known.get(cand.doi!);
    if (cached) {
      fromCache++;
      return mergeResolved(cand, cached);
    }
    if (cand.providers.includes("openalex") && isCiteReady(cand)) {
      fromOpenAlex++;
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- drop the ranking score field
      const { score: _s, ...record } = cand;
      return { ...record, year: cand.year!, verifiedVia: "openalex", origin: "search", score: cand.score };
    }
    lookups++;
    try {
      const resolved = await resolveDoi(cand.doi!);
      return resolved ? mergeResolved(cand, resolved) : null;
    } catch {
      failures++;
      return null;
    }
  };

  // Best-first sliding window: stop starting lookups once enough sources are verified.
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(VERIFY_CONCURRENCY, pool.length) }, async () => {
      while (verified.length < count && next < pool.length) {
        const entry = await verifyOne(pool[next++]);
        if (entry) add(entry);
      }
    }),
  );

  if (failures > 0) warnings.push(`${failures} DOI lookup(s) failed and were skipped.`);
  annotate(`${count} needed: ${lookups} registry lookups, ${fromOpenAlex} complete in OpenAlex, ${fromCache} already verified (${pool.length} DOI candidates)`);
  return verified.sort((a, b) => b.score - a.score).slice(0, count);
}

// ---------------------------------------------------------------------------
// MongoDB cache (best-effort: the app still works without a cache hit).

const cacheKey = (query: string, count: number, fromYear?: number) =>
  createHash("sha1").update(`v1|${query.trim().toLowerCase()}|${count}|${fromYear ?? ""}`).digest("hex");

async function readCache(key: string, query: string): Promise<AggregateResult | null> {
  if (!isDbConfigured()) return null;
  try {
    await connectDb();
    const hit = await SearchCache.findOne({ key }).lean();
    if (!hit?.results?.length) return null;
    const dois = hit.results.map((r) => r.doi!);
    const docs = await Source.find({ doi: { $in: dois } }).lean();
    const byDoi = new Map(docs.map((d) => [d.doi, d]));
    const sources: VerifiedSource[] = [];
    for (const r of hit.results) {
      const d = byDoi.get(r.doi!);
      if (d) sources.push({ ...(d.record as ScholarlyRecord), year: (d.record as ScholarlyRecord).year!, verifiedVia: d.verifiedVia, origin: "search", score: r.score ?? 0 });
    }
    if (sources.length !== dois.length) return null; // partially evicted: refresh
    return { query, sources, warnings: hit.warnings ?? [], candidates: hit.candidates ?? sources.length, fromCache: true };
  } catch {
    return null;
  }
}

/** How long a DOI verified by an earlier search stays trusted without a new registry lookup. */
const KNOWN_SOURCE_TTL_MS = 30 * 24 * 3600_000;

/**
 * Registry-verified sources already in the shared Source collection for these DOIs. Papers in a
 * batch of related topics share many candidates, so later papers skip most lookups. Best-effort.
 */
async function readKnownSources(dois: string[]): Promise<KnownSources> {
  const known: KnownSources = new Map();
  if (!dois.length || !isDbConfigured()) return known;
  try {
    await connectDb();
    const docs = await Source.find({
      doi: { $in: dois },
      verifiedVia: { $in: ["crossref", "doi.org"] },
      verifiedAt: { $gt: new Date(Date.now() - KNOWN_SOURCE_TTL_MS) },
    }).lean();
    for (const d of docs) {
      const r = d.record as ScholarlyRecord;
      if (r?.year) known.set(d.doi, { ...r, year: r.year, verifiedVia: d.verifiedVia, origin: "search", score: 0 });
    }
  } catch {
    // no cache: look the DOIs up instead
  }
  return known;
}

/** Upsert verified sources into the shared Source collection. */
export async function cacheSources(sources: VerifiedSource[]): Promise<void> {
  if (!isDbConfigured()) return;
  const ops = sources
    .filter((s) => s.doi)
    .map((s) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- strip per-search fields
      const { score: _score, origin: _origin, ...record } = s;
      return {
        updateOne: {
          filter: { doi: s.doi! },
          update: { $set: { record, titleKey: titleKey(s.title), verifiedVia: s.verifiedVia, verifiedAt: new Date() } },
          upsert: true,
        },
      };
    });
  if (!ops.length) return;
  await connectDb();
  await Source.bulkWrite(ops, { ordered: false });
}

async function writeCache(key: string, result: AggregateResult): Promise<void> {
  if (!isDbConfigured()) return;
  try {
    await cacheSources(result.sources);
    await SearchCache.updateOne(
      { key },
      {
        $set: {
          query: result.query,
          results: result.sources.map((s) => ({ doi: s.doi, score: s.score })),
          candidates: result.candidates,
          warnings: result.warnings,
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
  } catch (err) {
    console.warn("[aggregator] cache write failed:", (err as Error).message);
  }
}

// ---------------------------------------------------------------------------

/**
 * Query every configured provider, de-duplicate, drop incomplete records, rank by relevance
 * and recency, verify DOIs against Crossref, cache, and return up to `count` verified sources.
 */
export async function aggregateSources(query: string, opts: AggregateOptions = {}): Promise<AggregateResult> {
  const q = query.trim();
  const count = Math.min(Math.max(opts.count ?? 10, 1), 40);
  const key = cacheKey(q, count, opts.fromYear);

  if (opts.useCache !== false) {
    const cached = await timed("cache", "search cache read", async () => {
      const hit = await readCache(key, q);
      annotate(hit ? "hit" : "miss");
      return hit;
    });
    if (cached) return cached;
  }

  const warnings: string[] = [];
  const [oa, s2] = await Promise.allSettled([
    timed("search", "OpenAlex", async () => {
      const r = await searchOpenAlex(q, { limit: Math.min(100, Math.max(25, count * 3)), fromYear: opts.fromYear });
      annotate(`${r.length} results`);
      return r;
    }),
    timed("search", "Semantic Scholar", async () => {
      const r = await searchSemanticScholar(q, Math.min(100, count * 2));
      annotate(`${r.length} results`);
      return r;
    }),
  ]);
  if (oa.status === "rejected") warnings.push(`OpenAlex search failed: ${(oa.reason as Error).message}`);

  const records = [...(oa.status === "fulfilled" ? oa.value : []), ...(s2.status === "fulfilled" ? s2.value : [])];
  const unique = dedupeRecords(records).filter(hasCompleteMetadata);
  const ranked = rankRecords(unique, q);
  // Only DOIs that would need a registry lookup are worth a cache query.
  const needLookup = ranked
    .filter((r) => r.doi)
    .slice(0, Math.max(count * 3, count + 10))
    .filter((r) => !(r.providers.includes("openalex") && isCiteReady(r)))
    .map((r) => r.doi!);
  const known = needLookup.length
    ? await timed("cache", "known DOIs", async () => {
        const k = await readKnownSources(needLookup);
        annotate(`${k.size} of ${needLookup.length} already verified`);
        return k;
      })
    : new Map();
  const sources = await timed("verify", `DOI verification (${count} wanted)`, () => verifyCandidates(ranked, count, warnings, known));
  if (sources.length < count) warnings.push(`Only ${sources.length} of ${count} requested sources could be verified for this query.`);

  const result: AggregateResult = { query: q, sources, warnings, candidates: unique.length, fromCache: false };
  // Don't cache failures/empty results — they are likely transient. The write runs while the caller
  // carries on (writeCache never rejects).
  if (sources.length) result.cached = timed("cache", "search cache write", () => writeCache(key, result));
  return result;
}
