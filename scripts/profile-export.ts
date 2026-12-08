/**
 * Time the PDF and DOCX builds for a saved PaperView (written by scripts/profile-paper.ts).
 * Runs WITHOUT --conditions=react-server (react-pdf needs React's client build).
 *   npx tsx scripts/profile-export.ts view.json
 * Prints one JSON line: [{ label, ms, kb }].
 */
import { readFileSync } from "node:fs";
import { renderPaperDocx } from "@/lib/docx/PaperDocx";
import type { PaperView } from "@/lib/paper/view";
import { renderPaperPdf } from "@/lib/pdf/PaperDocument";

async function main() {
  const view = JSON.parse(readFileSync(process.argv[2], "utf8")) as PaperView;
  const out: { label: string; ms: number; kb: number }[] = [];
  for (const [label, render] of [
    ["PDF build", renderPaperPdf],
    ["DOCX build", renderPaperDocx],
  ] as const) {
    const t0 = performance.now();
    const bytes = await render(view);
    out.push({ label, ms: Math.round(performance.now() - t0), kb: Math.round(bytes.length / 1024) });
  }
  console.log(JSON.stringify(out));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
