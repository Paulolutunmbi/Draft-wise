import "server-only";
import { createHash } from "node:crypto";
import { connectDb, isDbConfigured } from "@/lib/db";
import { mapLimit } from "@/lib/http";
import { SearchCache, Source } from "@/lib/models/Source";
import { resolveDoi } from "./crossref";
import { hasCompleteMetadata, titleKey, tokenize } from "./normalize";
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
// Verification against Crossref (or doi.org for non-Crossref DOIs).

async function verifyCandidates(ranked: Scored[], count: number, warnings: string[]): Promise<VerifiedSource[]> {
  const verified: VerifiedSource[] = [];
  const pool = ranked.filter((r) => r.doi);
  const maxChecks = Math.min(pool.length, Math.max(count * 3, count + 10));
  let failures = 0;

  for (let i = 0; i < maxChecks && verified.length < count; i += 6) {
    const batch = pool.slice(i, Math.min(i + 6, maxChecks));
    const results = await mapLimit(batch, 6, async (cand) => {
      try {
        return { cand, resolved: await resolveDoi(cand.doi!) };
      } catch {
        failures++;
        return { cand, resolved: null };
      }
    });
    for (const { cand, resolved } of results) {
      if (!resolved) continue;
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
      if (!hasCompleteMetadata(merged)) continue;
      if (verified.some((v) => v.doi === merged.doi)) continue;
      const entry: VerifiedSource = { ...merged, year: merged.year!, verifiedVia: resolved.verifiedVia, origin: "search", score: cand.score };
      // Same work under several DOIs (repository versions, preprint + article): keep one,
      // preferring the Crossref-registered (usually the published) version.
      const tk = titleKey(entry.title);
      const dup = tk.length >= 20 ? verified.findIndex((v) => titleKey(v.title) === tk) : -1;
      if (dup >= 0) {
        if (verified[dup].verifiedVia !== "crossref" && entry.verifiedVia === "crossref") verified[dup] = { ...entry, score: verified[dup].score };
        continue;
      }
      verified.push(entry);
    }
  }
  if (failures > 0) warnings.push(`${failures} DOI lookup(s) failed and were skipped.`);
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
    const cached = await readCache(key, q);
    if (cached) return cached;
  }

  const warnings: string[] = [];
  const [oa, s2] = await Promise.allSettled([
    searchOpenAlex(q, { limit: Math.min(100, Math.max(25, count * 3)), fromYear: opts.fromYear }),
    searchSemanticScholar(q, Math.min(100, count * 2)),
  ]);
  if (oa.status === "rejected") warnings.push(`OpenAlex search failed: ${(oa.reason as Error).message}`);

  const records = [...(oa.status === "fulfilled" ? oa.value : []), ...(s2.status === "fulfilled" ? s2.value : [])];
  const unique = dedupeRecords(records).filter(hasCompleteMetadata);
  const ranked = rankRecords(unique, q);
  const sources = await verifyCandidates(ranked, count, warnings);
  if (sources.length < count) warnings.push(`Only ${sources.length} of ${count} requested sources could be verified for this query.`);

  const result: AggregateResult = { query: q, sources, warnings, candidates: unique.length, fromCache: false };
  // Don't cache failures/empty results — they are likely transient.
  if (sources.length) await writeCache(key, result);
  return result;
}
