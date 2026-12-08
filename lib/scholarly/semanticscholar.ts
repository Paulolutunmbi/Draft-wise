import "server-only";
import { env } from "@/lib/env";
import { fetchJson } from "@/lib/http";
import { cleanPages, normalizeDoi, splitName } from "./normalize";
import type { ScholarlyRecord } from "./types";

interface S2Paper {
  title?: string;
  year?: number | null;
  venue?: string;
  abstract?: string | null;
  citationCount?: number;
  externalIds?: { DOI?: string } | null;
  authors?: { name?: string }[];
  journal?: { name?: string; volume?: string; pages?: string } | null;
  publicationTypes?: string[] | null;
}

/** Optional provider: returns [] (silently) when no key is configured or the call fails. */
export async function searchSemanticScholar(query: string, limit = 20): Promise<ScholarlyRecord[]> {
  const key = env.semanticScholarKey;
  if (!key) return [];
  const params = new URLSearchParams({
    query,
    limit: String(Math.min(limit, 100)),
    fields: "title,year,venue,abstract,citationCount,externalIds,authors,journal,publicationTypes",
  });
  try {
    const data = await fetchJson<{ data?: S2Paper[] }>(
      `https://api.semanticscholar.org/graph/v1/paper/search?${params}`,
      { headers: { "x-api-key": key } },
      { label: "Semantic Scholar", retries: 2 },
    );
    const items = data.data ?? [];
    return items
      .filter((p) => p.title)
      .map(
        (p, i): ScholarlyRecord => ({
          title: p.title!,
          authors: (p.authors ?? []).map((a) => a.name ?? "").filter(Boolean).map(splitName),
          year: p.year ?? null,
          venue: p.journal?.name || p.venue || undefined,
          volume: p.journal?.volume || undefined,
          pages: cleanPages(p.journal?.pages),
          doi: normalizeDoi(p.externalIds?.DOI),
          abstract: p.abstract ?? undefined,
          type: p.publicationTypes?.includes("JournalArticle") ? "journal-article" : undefined,
          citedByCount: p.citationCount,
          providers: ["semanticscholar"],
          providerRank: items.length > 1 ? 1 - i / items.length : 1,
        }),
      );
  } catch {
    return [];
  }
}
