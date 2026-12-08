import { foldAccents } from "./normalize";
import type { Author, ScholarlyRecord } from "./types";

/** A run of reference text; italic runs are journal names, volumes and book titles. */
export interface TextRun {
  text: string;
  italic?: boolean;
}

export interface CitationEntry {
  key: string;
  /** Author-date part without parentheses, e.g. "Smith & Lee, 2020a". */
  parenthetical: string;
  /** Narrative form, e.g. "Smith and Lee (2020a)". */
  narrative: string;
  /** Year label including disambiguation letter. */
  yearLabel: string;
  reference: TextRun[];
  referencePlain: string;
  referenceMarkdown: string;
  sortKey: string;
}

type Citable = Pick<ScholarlyRecord, "title" | "authors" | "year" | "venue" | "volume" | "issue" | "pages" | "publisher" | "doi" | "url" | "type"> & {
  key: string;
};

// ---------------------------------------------------------------------------
// Names

/** "John Andrew" -> "J. A.", "Jean-Paul" -> "J.-P.", "J.A." -> "J. A." */
export function initials(given?: string): string {
  if (!given) return "";
  return given
    .replace(/\./g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((part) =>
      part
        .split("-")
        .map((p) => (p ? `${p[0].toUpperCase()}.` : ""))
        .join("-"),
    )
    .join(" ");
}

function referenceName(a: Author): string {
  if (!a.family) return a.literal ?? "";
  const ini = initials(a.given);
  return ini ? `${a.family}, ${ini}` : a.family;
}

const surname = (a: Author) => a.family || a.literal || "";

/** APA 7 reference-list author string (up to 20 authors; 21+ uses an ellipsis). */
export function formatReferenceAuthors(authors: Author[]): string {
  const names = authors.map(referenceName).filter(Boolean);
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length <= 20) return `${names.slice(0, -1).join(", ")}, & ${names[names.length - 1]}`;
  return `${names.slice(0, 19).join(", ")}, . . . ${names[names.length - 1]}`;
}

/** In-text author part: 1 → Smith; 2 → Smith & Lee / Smith and Lee; 3+ → Smith et al. */
export function inTextAuthors(authors: Author[], narrative = false): string {
  if (authors.length === 0) return "";
  if (authors.length === 1) return surname(authors[0]);
  if (authors.length === 2) return `${surname(authors[0])} ${narrative ? "and" : "&"} ${surname(authors[1])}`;
  return `${surname(authors[0])} et al.`;
}

// ---------------------------------------------------------------------------
// Reference entries

const endPunct = (s: string) => (/[.?!]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

function doiOrUrl(s: Citable): string | undefined {
  if (s.doi) return `https://doi.org/${s.doi}`;
  return s.url || undefined;
}

export function formatReference(s: Citable, yearLabel: string): TextRun[] {
  const runs: TextRun[] = [];
  const push = (text: string, italic = false) => text && runs.push({ text, italic });

  const authors = formatReferenceAuthors(s.authors);
  push(`${endPunct(authors)} (${yearLabel}). `);

  const type = s.type ?? (s.venue ? "journal-article" : "book");
  const link = doiOrUrl(s);

  if (type === "book" || type === "monograph" || type === "edited-book" || (!s.venue && type !== "book-chapter")) {
    push(endPunct(s.title), true);
    if (s.publisher) push(` ${endPunct(s.publisher)}`);
  } else if (type === "book-chapter") {
    push(`${endPunct(s.title)} `);
    if (s.venue) {
      push("In ");
      push(s.venue, true);
      push(s.pages ? ` (pp. ${s.pages}).` : ".");
    }
    if (s.publisher) push(` ${endPunct(s.publisher)}`);
  } else {
    // Journal article, proceedings paper, and similar periodical items.
    push(`${endPunct(s.title)} `);
    push(s.venue!, true);
    if (s.volume) {
      push(", ", true); // APA italicises "Journal Name, 12" as one unit
      push(s.volume, true);
      if (s.issue) push(`(${s.issue})`);
    }
    if (s.pages) push(`, ${s.pages}`);
    push(".");
  }
  if (link) push(` ${link}`);

  // Merge adjacent runs with the same style.
  return runs.reduce<TextRun[]>((acc, r) => {
    const last = acc[acc.length - 1];
    if (last && !!last.italic === !!r.italic) last.text += r.text;
    else acc.push({ ...r });
    return acc;
  }, []);
}

export const runsToPlain = (runs: TextRun[]) => runs.map((r) => r.text).join("");
export const runsToMarkdown = (runs: TextRun[]) => runs.map((r) => (r.italic ? `*${r.text.trim()}*${r.text.endsWith(" ") ? " " : ""}` : r.text)).join("");

// ---------------------------------------------------------------------------
// Citation index (with a/b disambiguation for same author(s) + same year)

export function buildCitationIndex(sources: Citable[]): Map<string, CitationEntry> {
  const groups = new Map<string, Citable[]>();
  for (const s of sources) {
    const base = `${foldAccents(inTextAuthors(s.authors)).toLowerCase()}|${s.year ?? "n.d."}`;
    groups.set(base, [...(groups.get(base) ?? []), s]);
  }

  const index = new Map<string, CitationEntry>();
  for (const group of groups.values()) {
    group.sort((a, b) => a.title.localeCompare(b.title));
    group.forEach((s, i) => {
      const year = s.year ? String(s.year) : "n.d.";
      const yearLabel = group.length > 1 ? `${year}${s.year ? "" : "-"}${String.fromCharCode(97 + i)}` : year;
      const reference = formatReference(s, yearLabel);
      index.set(s.key, {
        key: s.key,
        parenthetical: `${inTextAuthors(s.authors)}, ${yearLabel}`,
        narrative: `${inTextAuthors(s.authors, true)} (${yearLabel})`,
        yearLabel,
        reference,
        referencePlain: runsToPlain(reference),
        referenceMarkdown: runsToMarkdown(reference),
        sortKey: foldAccents(`${s.authors.map(surname).join(" ")} ${yearLabel} ${s.title}`).toLowerCase(),
      });
    });
  }
  return index;
}

/** "(Lee, 2019; Smith et al., 2020)" — multiple works ordered alphabetically, as APA requires. */
export function formatParenthetical(entries: CitationEntry[]): string {
  if (!entries.length) return "";
  const sorted = [...entries].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  return `(${sorted.map((e) => e.parenthetical).join("; ")})`;
}

/** Reference list order: first author surname, then year, then title. */
export function sortReferenceEntries(entries: CitationEntry[]): CitationEntry[] {
  return [...entries].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
}
