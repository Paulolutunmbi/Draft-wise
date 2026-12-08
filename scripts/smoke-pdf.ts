/**
 * Render a sample APA PDF (and the matching .docx) from sources saved by scripts/smoke.ts.
 * Runs WITHOUT --conditions=react-server (react-pdf needs React's client build).
 *   npx tsx scripts/smoke-pdf.ts sources.json out.pdf
 */
import { readFileSync, writeFileSync } from "node:fs";
import { buildCitationIndex, sortReferenceEntries } from "@/lib/scholarly/apa";
import type { KeyedSource } from "@/lib/scholarly/types";
import { renderPaperDocx } from "@/lib/docx/PaperDocx";
import { buildFigures, buildTables } from "@/lib/paper/exhibits";
import { renderPaperPdf } from "@/lib/pdf/PaperDocument";
import type { PaperView } from "@/lib/paper/view";

async function main() {
  const [jsonPath, out] = process.argv.slice(2);
  const { topic, sources } = JSON.parse(readFileSync(jsonPath, "utf8")) as { topic: string; sources: KeyedSource[] };
  const index = buildCitationIndex(sources);
  const cite = (k: string) => `(${index.get(k)!.parenthetical})`;
  const raw = [
    { heading: "Introduction", content: sources.slice(0, 2).map((s) => `[${s.key}]`).join(" ") },
    { heading: "Conclusion", content: `[${sources.map((s) => s.key).join("; ")}]` },
  ];
  const view: PaperView = {
    id: "smoke",
    status: "done",
    stage: "done",
    progress: 100,
    message: "",
    options: { topic, paperType: "literature-review", level: "undergraduate", length: "short", sourceCount: sources.length, author: "Test Author", affiliation: "Test University" },
    title: `A Smoke-Test Review: ${topic}`,
    keywords: ["smoke test", "pdf"],
    abstract: "This is a rendering test of the APA 7 layout — with “smart quotes”, an en dash (2019–2021), and non-Latin-1 characters like Łódź and ő.",
    sections: [
      {
        heading: "Introduction",
        status: "done",
        blocks: [
          { type: "p", text: `Sample paragraph citing ${sources.slice(0, 2).map((s) => cite(s.key)).join(" and ")}. `.repeat(6) },
          { type: "h", text: "A Level 2 Heading" },
          { type: "p", text: "Another paragraph. ".repeat(60) },
        ],
      },
      { heading: "Conclusion", status: "done", blocks: [{ type: "p", text: `Closing ${sources.map((s) => cite(s.key)).join("; ")}.` }] },
    ],
    references: sortReferenceEntries([...index.values()]).map((e) => ({ key: e.key, runs: e.reference, plain: e.referencePlain })),
    sources: [],
    tables: buildTables(sources, raw, index),
    figures: buildFigures(sources),
    warnings: [],
    log: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const pdf = await renderPaperPdf(view);
  writeFileSync(out, pdf);
  console.log(`PDF written: ${out} (${pdf.byteLength} bytes)`);
  const docxOut = out.replace(/\.pdf$/i, "") + ".docx";
  const docx = await renderPaperDocx(view);
  writeFileSync(docxOut, docx);
  console.log(`Word written: ${docxOut} (${docx.byteLength} bytes)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
