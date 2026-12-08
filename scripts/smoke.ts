/**
 * Live smoke test of the sources layer (no LLM, no MongoDB needed).
 *   npx tsx --conditions=react-server scripts/smoke.ts "your topic" [count] [sources.json]
 * Then render a sample PDF from the saved sources with scripts/smoke-pdf.ts.
 */
import { writeFileSync } from "node:fs";
import { aggregateSources } from "@/lib/scholarly/aggregator";
import { buildCitationIndex } from "@/lib/scholarly/apa";
import { keywordQuery } from "@/lib/scholarly/normalize";

async function main() {
  const topic = process.argv[2] ?? "remote work and employee well-being";
  const count = Number(process.argv[3] ?? 6);
  const out = process.argv[4];

  const t0 = Date.now();
  const res = await aggregateSources(keywordQuery(topic), { count, useCache: false });
  console.log(`query="${res.query}" candidates=${res.candidates} verified=${res.sources.length} in ${Date.now() - t0}ms`);
  res.warnings.forEach((w) => console.log("warning:", w));

  const keyed = res.sources.map((s, i) => ({ ...s, key: `S${i + 1}` }));
  const index = buildCitationIndex(keyed);
  for (const s of keyed) {
    const e = index.get(s.key)!;
    console.log(`\n${s.key} score=${s.score} via=${s.verifiedVia} abstract=${s.abstract ? s.abstract.length + "ch" : "none"}`);
    console.log(`  in-text: (${e.parenthetical})  narrative: ${e.narrative}`);
    console.log(`  ${e.referencePlain}`);
  }

  if (out) {
    writeFileSync(out, JSON.stringify({ topic, sources: keyed }, null, 2));
    console.log(`\nSources written: ${out}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
