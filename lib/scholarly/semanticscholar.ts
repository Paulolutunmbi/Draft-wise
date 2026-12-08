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

/** Semantic Scholar allows 1 request per second per key; keep a margin. */
const S2_MIN_INTERVAL_MS = 1_100;
/** The whole search (waiting for its turn, retries) gives up after this; the paper goes on without it. */
export const S2_DEADLINE_MS = 8_000;
let nextS2Slot = 0;

/**
 * Wait for this process's next Semantic Scholar request slot. Only the Semantic Scholar call waits;
 * everything else (OpenAlex, verification, other papers' steps) keeps running.
 */
async function s2Turn(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextS2Slot);
  nextS2Slot = at + S2_MIN_INTERVAL_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/** Optional provider: returns [] (silently) when no key is configured, the call fails, or it takes longer than S2_DEADLINE_MS. */
export async function searchSemanticScholar(query: string, limit = 20): Promise<ScholarlyRecord[]> {
  const key = env.semanticScholarKey;
  if (!key) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<ScholarlyRecord[]>((resolve) => (timer = setTimeout(() => resolve([]), S2_DEADLINE_MS)));
  try {
    return await Promise.race([search(key, query, limit), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function search(key: string, query: string, limit: number): Promise<ScholarlyRecord[]> {
  const params = new URLSearchParams({
    query,
    limit: String(Math.min(limit, 100)),
    fields: "title,year,venue,abstract,citationCount,externalIds,authors,journal,publicationTypes",
  });
  try {
    await s2Turn();
    const data = await fetchJson<{ data?: S2Paper[] }>(
      `https://api.semanticscholar.org/graph/v1/paper/search?${params}`,
      { headers: { "x-api-key": key } },
      { label: "Semantic Scholar", retries: 1, timeoutMs: S2_DEADLINE_MS, maxRetryAfterMs: 2_000 },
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
