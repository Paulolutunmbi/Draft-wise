import type { Author, ScholarlyRecord } from "./types";

export function normalizeDoi(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const d = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "")
    .replace(/[.,;)\]}>]+$/, "");
  return /^10\.\d{4,9}\/\S+$/.test(d) ? d : undefined;
}

export const DOI_IN_TEXT = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;

export function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function foldAccents(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "");
}

/** Key for title-based de-duplication. */
export function titleKey(title: string): string {
  return foldAccents(stripTags(title))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const PARTICLES = new Set(["van", "von", "der", "den", "de", "del", "della", "da", "di", "du", "la", "le", "dos", "das", "bin", "al"]);

/** Split a display name like "Jean-Paul van der Berg" into given/family. */
export function splitName(display: string): Author {
  const name = display.replace(/\s+/g, " ").trim();
  if (!name) return { family: "" };
  if (name.includes(",")) {
    const [family, given] = name.split(",", 2).map((s) => s.trim());
    return { family, given: given || undefined };
  }
  const parts = name.split(" ");
  if (parts.length === 1) return { family: parts[0] };
  let i = parts.length - 1;
  while (i > 1 && PARTICLES.has(parts[i - 1].toLowerCase())) i--;
  return { family: parts.slice(i).join(" "), given: parts.slice(0, i).join(" ") };
}

const STOPWORDS = new Set(
  "a an and are as at be between by can do does for from has have how in into is it its of on or over role than that the their this to toward towards under using via what when where which while who why with within".split(
    " ",
  ),
);

export function tokenize(text: string): string[] {
  return foldAccents(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
}

/** Compact keyword query from a long topic sentence (search APIs do better with fewer terms). */
export function keywordQuery(topic: string, maxTerms = 8): string {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const t of tokenize(topic)) {
    if (!seen.has(t)) {
      seen.add(t);
      terms.push(t);
    }
    if (terms.length >= maxTerms) break;
  }
  return terms.join(" ") || topic;
}

export function hasCompleteMetadata(r: Pick<ScholarlyRecord, "title" | "year" | "authors">): boolean {
  return (
    !!r.title?.trim() &&
    typeof r.year === "number" &&
    r.year > 1500 &&
    r.authors.length > 0 &&
    r.authors.every((a) => !!(a.family?.trim() || a.literal?.trim()))
  );
}

/**
 * True when a search record is complete enough to cite in APA without a DOI-registry lookup:
 * a DOI, structured author names (surname and given names), a year, a title, a venue, and for
 * journal articles the volume and page range. Anything less is resolved through Crossref.
 */
export function isCiteReady(r: ScholarlyRecord): boolean {
  if (!hasCompleteMetadata(r) || !r.doi || !r.venue?.trim()) return false;
  if (!r.authors.every((a) => a.family?.trim() && a.given?.trim())) return false;
  if (r.type === "journal-article") return !!(r.volume && r.pages);
  if (r.type === "book" || r.type === "book-chapter") return !!r.publisher;
  return false; // other types: let the registry say what they are
}

export function cleanPages(p?: string | null): string | undefined {
  if (!p) return undefined;
  const s = String(p).trim().replace(/\s*[-‐‑‒–—]+\s*/g, "–");
  return s || undefined;
}
