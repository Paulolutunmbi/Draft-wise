import "server-only";
import { env } from "@/lib/env";
import { fetchJson } from "@/lib/http";
import { cleanPages, normalizeDoi, splitName, stripTags } from "./normalize";
import type { ScholarlyRecord } from "./types";

const BASE = "https://api.openalex.org";

interface OpenAlexWork {
  id: string;
  doi?: string | null;
  title?: string | null;
  display_name?: string | null;
  publication_year?: number | null;
  type?: string | null;
  cited_by_count?: number;
  relevance_score?: number | null;
  abstract_inverted_index?: Record<string, number[]> | null;
  authorships?: { author?: { display_name?: string | null } | null; raw_author_name?: string | null }[];
  primary_location?: {
    source?: { display_name?: string | null; host_organization_name?: string | null } | null;
    landing_page_url?: string | null;
  } | null;
  biblio?: { volume?: string | null; issue?: string | null; first_page?: string | null; last_page?: string | null } | null;
}

interface OpenAlexResponse {
  meta: { count: number };
  results: OpenAlexWork[];
}

/** OpenAlex ships abstracts as {word: [positions]}; rebuild the running text. */
export function rebuildAbstract(inv?: Record<string, number[]> | null): string | undefined {
  if (!inv) return undefined;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(inv)) {
    for (const p of positions) words[p] = word;
  }
  const text = words.filter((w) => w !== undefined).join(" ").trim();
  return text || undefined;
}

// OpenAlex types -> CSL-ish types used by the APA formatter.
const TYPE_MAP: Record<string, string> = {
  article: "journal-article",
  review: "journal-article",
  "book-chapter": "book-chapter",
  book: "book",
};

function toRecord(w: OpenAlexWork, index: number, total: number): ScholarlyRecord {
  const first = w.biblio?.first_page;
  const last = w.biblio?.last_page;
  return {
    title: stripTags(w.display_name ?? w.title ?? ""),
    authors: (w.authorships ?? [])
      .map((a) => a.author?.display_name ?? a.raw_author_name ?? "")
      .filter(Boolean)
      .map(splitName),
    year: w.publication_year ?? null,
    venue: w.primary_location?.source?.display_name ?? undefined,
    publisher: w.primary_location?.source?.host_organization_name ?? undefined,
    volume: w.biblio?.volume ?? undefined,
    issue: w.biblio?.issue ?? undefined,
    pages: cleanPages(first && last && first !== last ? `${first}-${last}` : first),
    doi: normalizeDoi(w.doi),
    url: w.doi ?? w.primary_location?.landing_page_url ?? undefined,
    abstract: rebuildAbstract(w.abstract_inverted_index),
    type: TYPE_MAP[w.type ?? ""] ?? w.type ?? undefined,
    citedByCount: w.cited_by_count,
    providers: ["openalex"],
    providerRank: total > 1 ? 1 - index / total : 1,
  };
}

export interface OpenAlexSearchOptions {
  limit?: number;
  fromYear?: number;
}

export async function searchOpenAlex(query: string, opts: OpenAlexSearchOptions = {}): Promise<ScholarlyRecord[]> {
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  const filters = ["has_doi:true", "is_retracted:false", "type:article|review|book|book-chapter"];
  if (opts.fromYear) filters.push(`from_publication_date:${opts.fromYear}-01-01`);

  const params = new URLSearchParams({
    search: query,
    filter: filters.join(","),
    "per-page": String(limit),
  });
  const key = env.openAlexKey;
  if (key) params.set("api_key", key);

  // OpenAlex is the main provider, so it gets retries, but each attempt is capped at 8 s.
  const data = await fetchJson<OpenAlexResponse>(
    `${BASE}/works?${params}`,
    { headers: { Accept: "application/json" } },
    { label: "OpenAlex", retries: 2, timeoutMs: 8_000, maxRetryAfterMs: 5_000 },
  );
  const results = data.results ?? [];
  return results.map((w, i) => toRecord(w, i, results.length)).filter((r) => r.title);
}
