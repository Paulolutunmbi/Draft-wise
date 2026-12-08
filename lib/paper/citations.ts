/**
 * Citation markers and the citation validator.
 *
 * The writing model never types author names or years. It cites by source key:
 *   [S3]          parenthetical  -> (Smith et al., 2020)
 *   [S3; S7]      several works  -> (Lee, 2019; Smith et al., 2020)
 *   [@S3]         narrative      -> Smith et al. (2020)
 * We render APA from the verified metadata, so every rendered citation maps to a real reference.
 * The validator still scans for unknown keys, malformed markers, and any author–date citations the
 * model typed itself, and accepts the latter only if they match a source in the reference list.
 */
import { formatParenthetical, type CitationEntry } from "@/lib/scholarly/apa";
import { foldAccents } from "@/lib/scholarly/normalize";

const MARKER = /\[(@?S\d{1,3}(?:\s*[;,]\s*@?S\d{1,3})*)\]/g;
const MALFORMED = /[[(][^\])\n]{0,40}?\bS\d{1,3}\b[^\])\n]{0,40}?[\])]/g;
const RAW_PAREN = /\(([^()]*?\b(?:1[89]|20)\d{2}[a-z]?)\)/g;
const RAW_SEGMENT = /^(?:e\.g\.,?\s*|see(?: also)?\s+|cf\.\s+)?(\p{Lu}[^,]*?),\s*((?:1[89]|20)\d{2}[a-z]?)(?:,\s*pp?\.\s*[\d–-]+)?$/u;
const RAW_NARRATIVE = /\b(\p{Lu}[\p{L}'’-]+(?:\s+et al\.|\s+(?:and|&)\s+\p{Lu}[\p{L}'’-]+))\s+\(((?:1[89]|20)\d{2}[a-z]?)\)/gu;

export type CitationIndex = Map<string, CitationEntry>;

export interface CitationCheck {
  citedKeys: Set<string>;
  invalid: string[];
  total: number;
}

const normAuthor = (s: string) =>
  foldAccents(s)
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z]+/g, "");

function parseKeys(group: string): { key: string; narrative: boolean }[] {
  return group
    .split(/[;,]/)
    .map((k) => k.trim())
    .filter(Boolean)
    .map((k) => ({ key: k.replace(/^@/, ""), narrative: k.startsWith("@") }));
}

/** Find the source a hand-typed "Author, 2020" citation refers to, if any. */
function matchRaw(index: CitationIndex, author: string, year: string): string | undefined {
  const a = normAuthor(author);
  for (const e of index.values()) {
    const entryAuthor = e.parenthetical.slice(0, e.parenthetical.lastIndexOf(", "));
    if (normAuthor(entryAuthor) === a && (e.yearLabel === year || e.yearLabel.startsWith(year))) return e.key;
  }
  return undefined;
}

export function checkCitations(text: string, index: CitationIndex): CitationCheck {
  const citedKeys = new Set<string>();
  const invalid: string[] = [];
  let total = 0;

  for (const m of text.matchAll(MARKER)) {
    total++;
    for (const { key } of parseKeys(m[1])) {
      if (index.has(key)) citedKeys.add(key);
      else invalid.push(`${m[0]} cites ${key}, which is not in the source list`);
    }
  }

  const withoutMarkers = text.replace(MARKER, "");
  for (const m of withoutMarkers.matchAll(MALFORMED)) {
    invalid.push(`malformed citation marker ${m[0]} (use [S1], [S1; S2] or [@S1])`);
  }

  for (const m of withoutMarkers.matchAll(RAW_PAREN)) {
    for (const seg of m[1].split(";")) {
      const s = seg.trim().match(RAW_SEGMENT);
      if (!s) continue;
      total++;
      const key = matchRaw(index, s[1], s[2]);
      if (key) citedKeys.add(key);
      else invalid.push(`"(${seg.trim()})" does not match any source in the reference list`);
    }
  }
  for (const m of withoutMarkers.matchAll(RAW_NARRATIVE)) {
    total++;
    const key = matchRaw(index, m[1], m[2]);
    if (key) citedKeys.add(key);
    else invalid.push(`"${m[0]}" does not match any source in the reference list`);
  }

  return { citedKeys, invalid, total };
}

/** Last-resort repair after retries: drop unknown keys, malformed markers and unverifiable citations. */
export function stripInvalidCitations(text: string, index: CitationIndex): string {
  let out = text.replace(MARKER, (_all, group: string) => {
    const kept = parseKeys(group).filter((k) => index.has(k.key));
    return kept.length ? `[${kept.map((k) => (k.narrative ? "@" : "") + k.key).join("; ")}]` : "";
  });
  // Protect valid markers while removing malformed ones.
  const saved: string[] = [];
  out = out.replace(MARKER, (m) => `\u0000${saved.push(m) - 1}\u0000`);
  out = out.replace(MALFORMED, "");
  out = out.replace(RAW_PAREN, (all, inner: string) => {
    const segs = inner.split(";").map((s) => s.trim());
    const kept = segs.filter((seg) => {
      const s = seg.match(RAW_SEGMENT);
      return !s || matchRaw(index, s[1], s[2]);
    });
    if (kept.length === segs.length) return all;
    return kept.length ? `(${kept.join("; ")})` : "";
  });
  out = out.replace(RAW_NARRATIVE, (all, author: string, year: string) => (matchRaw(index, author, year) ? all : "prior research"));
  out = out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => saved[Number(i)]);
  return tidy(out);
}

function tidy(text: string): string {
  return text
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ +\n/g, "\n");
}

/** Replace markers with APA in-text citations. Unknown keys are dropped. */
export function renderCitations(text: string, index: CitationIndex): string {
  const out = text.replace(MARKER, (_all, group: string) => {
    const keys = parseKeys(group);
    const entries = keys.map((k) => index.get(k.key)).filter((e): e is CitationEntry => !!e);
    if (!entries.length) return "";
    if (entries.length === 1 && keys[0].narrative) return entries[0].narrative;
    return formatParenthetical(entries);
  });
  return tidy(out);
}

/** Remove all citation markers (used for the abstract, which should not cite). */
export function stripMarkers(text: string): string {
  return tidy(text.replace(MARKER, ""));
}

export type Block = { type: "p" | "h"; text: string };

/** Split model output into paragraphs and "###" subheadings; strips stray markdown emphasis. */
export function toBlocks(text: string): Block[] {
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .flatMap((chunk): Block[] => {
      const lines = chunk.split("\n");
      const blocks: Block[] = [];
      let para: string[] = [];
      for (const line of lines) {
        const h = line.match(/^#{1,6}\s+(.*)$/);
        if (h) {
          if (para.length) blocks.push({ type: "p", text: para.join(" ") });
          para = [];
          blocks.push({ type: "h", text: h[1].replace(/\*+/g, "").trim() });
        } else para.push(line.trim());
      }
      if (para.length) blocks.push({ type: "p", text: para.join(" ") });
      return blocks;
    })
    .map((b) => ({ ...b, text: b.text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/(^|\s)\*(\S.*?\S)\*(?=\s|[.,;:]|$)/g, "$1$2") }));
}
