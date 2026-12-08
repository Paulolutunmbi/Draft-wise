import { after, NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse } from "@/lib/api";
import { buildCitationIndex } from "@/lib/scholarly/apa";
import { aggregateSources } from "@/lib/scholarly/aggregator";
import { keywordQuery } from "@/lib/scholarly/normalize";

export const maxDuration = 60;

const Query = z.object({
  q: z.string().trim().min(3).max(300),
  n: z.coerce.number().int().min(1).max(25).default(10),
});

/** Preview the verified sources a paper on this topic would use. */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const { q, n } = Query.parse({ q: url.searchParams.get("q"), n: url.searchParams.get("n") ?? undefined });
    const result = await aggregateSources(keywordQuery(q), { count: n });
    if (result.cached) after(() => result.cached); // finish the cache write after responding
    const index = buildCitationIndex(result.sources.map((s, i) => ({ ...s, key: `S${i + 1}` })));
    return NextResponse.json({
      query: result.query,
      candidates: result.candidates,
      fromCache: result.fromCache,
      warnings: result.warnings,
      sources: result.sources.map((s, i) => ({
        title: s.title,
        year: s.year,
        doi: s.doi,
        venue: s.venue,
        score: s.score,
        verifiedVia: s.verifiedVia,
        hasAbstract: !!s.abstract,
        apa: index.get(`S${i + 1}`)!.reference,
        inText: index.get(`S${i + 1}`)!.parenthetical,
      })),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
