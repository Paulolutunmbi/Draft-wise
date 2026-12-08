import { runsToMarkdown } from "@/lib/scholarly/apa";
import { asciiSlug, paperTitle } from "./filename";
import type { PaperView } from "./view";

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function paperToMarkdown(p: PaperView): string {
  const out: string[] = [`# ${paperTitle(p)}`, ""];
  if (p.options.author) out.push(p.options.author);
  if (p.options.affiliation) out.push(p.options.affiliation);
  if (p.options.author || p.options.affiliation) out.push("");

  if (p.abstract) {
    out.push("## Abstract", "", p.abstract, "");
    if (p.keywords.length) out.push(`*Keywords:* ${p.keywords.join(", ")}`, "");
  }
  for (const s of p.sections) {
    out.push(`## ${s.heading}`, "");
    for (const b of s.blocks) out.push(b.type === "h" ? `### ${b.text}` : b.text, "");
  }
  if (p.references.length) {
    out.push("## References", "");
    for (const r of p.references) out.push(runsToMarkdown(r.runs), "");
  }
  for (const t of p.tables) {
    out.push(`**Table ${t.number}**`, "", `*${t.title}*`, "");
    out.push(`| ${t.columns.map(cell).join(" | ")} |`, `| ${t.columns.map(() => "---").join(" | ")} |`);
    for (const r of t.rows) out.push(`| ${r.map(cell).join(" | ")} |`);
    out.push("");
    if (t.note) out.push(`*Note.* ${t.note}`, "");
  }
  for (const f of p.figures) {
    out.push(`**Figure ${f.number}**`, "", `*${f.title}*`, "", `| ${f.chart.xLabel} | ${f.chart.yLabel} |`, "| --- | --- |");
    f.chart.labels.forEach((l, i) => out.push(`| ${l} | ${f.chart.values[i]} |`));
    out.push("");
    if (f.note) out.push(`*Note.* ${f.note} The chart itself is in the PDF and Word downloads.`, "");
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** ASCII slug of the title (kept for callers that need a plain-ASCII name). */
export function fileSlug(p: PaperView): string {
  return asciiSlug(paperTitle(p));
}
