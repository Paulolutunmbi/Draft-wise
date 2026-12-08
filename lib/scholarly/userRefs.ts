import "server-only";
import { mapLimit } from "@/lib/http";
import { resolveDoi, searchBibliographic } from "./crossref";
import { DOI_IN_TEXT, hasCompleteMetadata, normalizeDoi } from "./normalize";
import type { Author, ScholarlyRecord, VerifiedSource } from "./types";

const MAX_USER_REFERENCES = 30;

/**
 * Best-effort parse of an APA-style reference when it can't be resolved online:
 *   "Smith, J. A., & Lee, K. (2020). Title of the work. Journal Name, 12(3), 45–67."
 */
export function parseApaReference(line: string): ScholarlyRecord | null {
  const m = line.match(/^(.+?)\s*\((\d{4})[a-z]?(?:,[^)]*)?\)\.?\s*(.+?[.?!])(?:\s+(.*))?$/);
  if (!m) return null;
  const [, authorPart, year, titlePart, rest] = m;

  const authors: Author[] = [];
  for (const a of authorPart.matchAll(/([\p{Lu}][\p{L}'’\- ]+?),\s*((?:\p{Lu}\.\s?-?\s?)+)/gu)) {
    authors.push({ family: a[1].replace(/^&\s*/, "").trim(), given: a[2].trim() });
  }
  if (!authors.length && authorPart.trim()) authors.push({ family: "", literal: authorPart.replace(/\.$/, "").trim() });

  let venue: string | undefined;
  let volume: string | undefined;
  let issue: string | undefined;
  let pages: string | undefined;
  if (rest) {
    const v = rest.match(/^([^,]+),\s*(\d+)(?:\((\w+)\))?(?:,\s*([\w–-]+))?/);
    if (v) [, venue, volume, issue, pages] = v;
    else venue = rest.split(/\.\s|https?:/)[0]?.trim() || undefined;
  }

  return {
    title: titlePart.replace(/[.]$/, "").trim(),
    authors,
    year: Number(year),
    venue,
    volume,
    issue,
    pages: pages?.replace(/-/g, "–"),
    doi: normalizeDoi(line.match(DOI_IN_TEXT)?.[1]),
    type: venue ? "journal-article" : "book",
    providers: ["user"],
  };
}

export interface UserReferenceResult {
  sources: VerifiedSource[];
  warnings: string[];
}

/** Turn pasted references (one per line: a DOI, a doi.org URL, or an APA-style string) into sources. */
export async function resolveUserReferences(text: string | undefined): Promise<UserReferenceResult> {
  const lines = (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((l) => l.length > 8);
  const warnings: string[] = [];
  if (lines.length > MAX_USER_REFERENCES) warnings.push(`Only the first ${MAX_USER_REFERENCES} pasted references were used.`);

  const resolved = await mapLimit(lines.slice(0, MAX_USER_REFERENCES), 4, async (line) => {
    try {
      const doi = normalizeDoi(line.match(DOI_IN_TEXT)?.[1]);
      if (doi) {
        const r = await resolveDoi(doi);
        if (r) return { line, record: r as ScholarlyRecord, via: r.verifiedVia };
      }
      const looked = await searchBibliographic(line);
      if (looked) return { line, record: looked as ScholarlyRecord, via: looked.verifiedVia };
    } catch {
      // fall through to local parsing
    }
    const parsed = parseApaReference(line);
    return { line, record: parsed, via: "user" as const };
  });

  const sources: VerifiedSource[] = [];
  for (const { line, record, via } of resolved) {
    if (!record || !hasCompleteMetadata(record)) {
      warnings.push(`Could not read author, year and title from pasted reference: "${line.slice(0, 80)}${line.length > 80 ? "…" : ""}"`);
      continue;
    }
    sources.push({ ...record, year: record.year!, providers: [...new Set([...record.providers, "user" as const])], verifiedVia: via, origin: "user", score: 1 });
  }
  return { sources, warnings };
}
