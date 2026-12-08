/**
 * Tables and figures for a finished paper. They are built only from verified source metadata and
 * the paper's own citations (never from model output), so they add no invented data. The PDF, the
 * Word file, Markdown and the web view all render these same objects.
 */
import { sortReferenceEntries } from "@/lib/scholarly/apa";
import type { KeyedSource } from "@/lib/scholarly/types";
import { checkCitations, type CitationIndex } from "./citations";
import type { FigureView, TableView } from "./view";

/** Above this many years the chart groups years into 5-year bins. */
const MAX_YEAR_BARS = 15;

const authorPart = (parenthetical: string) => parenthetical.slice(0, parenthetical.lastIndexOf(", ")) || parenthetical;

export function buildTables(refSources: KeyedSource[], sections: { heading: string; content: string }[], index: CitationIndex): TableView[] {
  if (!refSources.length) return [];
  const byKey = new Map(refSources.map((s) => [s.key, s]));
  const entries = sortReferenceEntries([...index.values()]);

  const sourcesTable: TableView = {
    number: 1,
    title: "Characteristics of the Sources Reviewed",
    columns: ["Author(s)", "Year", "Title", "Published in"],
    rows: entries.map((e) => {
      const s = byKey.get(e.key)!;
      return [authorPart(e.parenthetical), e.yearLabel, s.title, s.venue || s.publisher || "—"];
    }),
    note: `Listed in reference-list order. ${refSources.filter((s) => s.verifiedVia !== "user").length} of ${refSources.length} sources were verified against Crossref, doi.org or OpenAlex.`,
  };

  const allCited = new Set<string>();
  let totalCitations = 0;
  const rows = sections.map((sec) => {
    const check = checkCitations(sec.content, index);
    check.citedKeys.forEach((k) => allCited.add(k));
    totalCitations += check.total;
    return [sec.heading, String(check.total), String(check.citedKeys.size)];
  });
  const citationTable: TableView = {
    number: 2,
    title: "In-Text Citations by Section",
    columns: ["Section", "In-text citations", "Distinct sources cited"],
    rows: [...rows, ["Total", String(totalCitations), String(allCited.size)]],
    note: "A citation naming several sources counts once in the citation count; each source counts in the sources column.",
  };
  return [sourcesTable, citationTable];
}

export function yearHistogram(years: number[]): { labels: string[]; values: number[] } {
  if (!years.length) return { labels: [], values: [] };
  const min = Math.min(...years);
  const max = Math.max(...years);
  if (max - min + 1 <= MAX_YEAR_BARS) {
    const labels: string[] = [];
    const values: number[] = [];
    for (let y = min; y <= max; y++) {
      labels.push(String(y));
      values.push(years.filter((v) => v === y).length);
    }
    return { labels, values };
  }
  const start = Math.floor(min / 5) * 5;
  const labels: string[] = [];
  const values: number[] = [];
  for (let y = start; y <= max; y += 5) {
    labels.push(`${y}-${String(y + 4).slice(-2)}`);
    values.push(years.filter((v) => v >= y && v <= y + 4).length);
  }
  return { labels, values };
}

export function buildFigures(refSources: KeyedSource[]): FigureView[] {
  if (refSources.length < 2) return [];
  const { labels, values } = yearHistogram(refSources.map((s) => s.year));
  const alt = `Bar chart of sources by publication year: ${labels.map((l, i) => `${l}: ${values[i]}`).join("; ")}.`;
  return [
    {
      number: 1,
      title: "Publication Years of the Sources Reviewed",
      chart: { type: "bar", labels, values, xLabel: "Publication year", yLabel: "Number of sources" },
      note: `n = ${refSources.length} sources in the reference list.`,
      alt,
    },
  ];
}

/**
 * Relative column widths for a table (sum = 1), from the length of each column's content, so the
 * PDF and the Word file lay a table out the same way. Short columns (years, counts) stay narrow.
 */
export function columnWeights(table: Pick<TableView, "columns" | "rows">): number[] {
  const raw = table.columns.map((c, i) => {
    const lengths = [c, ...table.rows.map((r) => r[i] ?? "")].map((s) => Math.min(s.length, 60));
    const avg = lengths.reduce((a, b) => a + b, 0) / lengths.length;
    // A column must fit its longest unbreakable word (a long surname), plus cell padding.
    const longestWord = Math.max(...[c, ...table.rows.map((r) => r[i] ?? "")].flatMap((s) => s.split(/\s+/)).map((w) => w.length));
    return Math.max(6, avg, longestWord * 1.15 + 2);
  });
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map((w) => w / sum);
}
