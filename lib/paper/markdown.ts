import { runsToMarkdown } from "@/lib/scholarly/apa";
import type { PaperView } from "./view";

export function paperToMarkdown(p: PaperView): string {
  const out: string[] = [`# ${p.title ?? p.options.topic}`, ""];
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
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function fileSlug(p: PaperView): string {
  return (
    (p.title ?? p.options.topic)
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "paper"
  );
}
