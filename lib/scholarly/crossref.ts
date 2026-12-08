import "server-only";
import { env } from "@/lib/env";
import { fetchWithRetry, HttpError } from "@/lib/http";
import { cleanPages, normalizeDoi, splitName, stripTags, titleKey } from "./normalize";
import type { Author, ScholarlyRecord, VerifiedVia } from "./types";

const BASE = "https://api.crossref.org";

/** Crossref's `message` and DOI content-negotiated CSL-JSON share this shape. */
interface CslWork {
  DOI?: string;
  URL?: string;
  title?: string | string[];
  subtitle?: string[];
  author?: { family?: string; given?: string; name?: string; literal?: string }[];
  issued?: { "date-parts"?: (number | null)[][] };
  "published-print"?: { "date-parts"?: (number | null)[][] };
  "published-online"?: { "date-parts"?: (number | null)[][] };
  "container-title"?: string | string[];
  volume?: string;
  issue?: string;
  page?: string;
  publisher?: string;
  type?: string;
  abstract?: string;
  "is-referenced-by-count"?: number;
  score?: number;
}

export interface ResolvedRecord extends ScholarlyRecord {
  verifiedVia: VerifiedVia;
}

function headers(accept = "application/json"): HeadersInit {
  const mailto = env.crossrefMailto;
  return {
    Accept: accept,
    "User-Agent": mailto ? `Draftwise/1.0 (mailto:${mailto})` : "Draftwise/1.0",
  };
}

function withMailto(url: string): string {
  const mailto = env.crossrefMailto;
  if (!mailto) return url;
  return `${url}${url.includes("?") ? "&" : "?"}mailto=${encodeURIComponent(mailto)}`;
}

const first = <T>(v: T | T[] | undefined): T | undefined => (Array.isArray(v) ? v[0] : v);

function yearOf(m: CslWork): number | null {
  for (const d of [m.issued, m["published-print"], m["published-online"]]) {
    const y = d?.["date-parts"]?.[0]?.[0];
    if (typeof y === "number" && y > 1500) return y;
  }
  return null;
}

const HONORIFIC = /^(?:(?:dr|prof|professor|mr|mrs|ms|mx|sir|dame)\.?\s+)+/i;
const ORG_WORDS =
  /\b(university|universit[äéà]|institute|institut|college|school|association|organi[sz]ation|group|committee|society|council|department|ministry|agency|foundation|cent(?:er|re)|consortium|network|collaboration|office|board|team|project|inc|ltd|llc|gmbh)\b/i;

/** DataCite and some publishers give only a literal name; recover family/given for people. */
export function authorFromLiteral(raw: string): Author {
  const lit = stripTags(raw).trim();
  if (ORG_WORDS.test(lit)) return { family: "", literal: lit };
  const name = lit.replace(HONORIFIC, "").trim();
  const words = name.replace(/,/g, " ").split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 5) return words.length === 1 ? { family: name } : { family: "", literal: lit };
  return splitName(name);
}

function authorsOf(m: CslWork): Author[] {
  return (m.author ?? [])
    .map((a): Author | null => {
      // DataCite often puts the whole name in `family` ("Dr. Jane Doe") with no `given`.
      if (a.family && !a.given && /\s/.test(a.family.trim())) return authorFromLiteral(a.family);
      if (a.family) return { family: stripTags(a.family), given: a.given ? stripTags(a.given).replace(HONORIFIC, "") || undefined : undefined };
      const lit = a.name ?? a.literal;
      return lit ? authorFromLiteral(lit) : null;
    })
    .filter((a): a is Author => a !== null);
}

export function fromCsl(m: CslWork, via: VerifiedVia): ResolvedRecord {
  let title = stripTags(first(m.title) ?? "");
  const subtitle = m.subtitle?.[0] ? stripTags(m.subtitle[0]) : "";
  if (subtitle && !titleKey(title).includes(titleKey(subtitle))) title = `${title}: ${subtitle}`;
  const doi = normalizeDoi(m.DOI);
  return {
    title,
    authors: authorsOf(m),
    year: yearOf(m),
    venue: first(m["container-title"]) ? stripTags(first(m["container-title"])!) : undefined,
    volume: m.volume || undefined,
    issue: m.issue || undefined,
    pages: cleanPages(m.page),
    publisher: m.publisher || undefined,
    doi,
    url: doi ? `https://doi.org/${doi}` : m.URL,
    abstract: m.abstract ? stripTags(m.abstract).replace(/^abstract\s*/i, "") : undefined,
    type: m.type,
    citedByCount: m["is-referenced-by-count"],
    providers: ["crossref"],
    verifiedVia: via,
  };
}

const encodeDoi = (doi: string) => doi.split("/").map(encodeURIComponent).join("/");

/**
 * Resolve a DOI to authoritative metadata. Crossref first; if the DOI is registered
 * elsewhere (e.g. DataCite), fall back to doi.org content negotiation (CSL-JSON).
 * Returns null if the DOI does not resolve.
 */
/** Per-request timeout for DOI lookups: a slow registry must not hold up the paper. */
export const DOI_LOOKUP_TIMEOUT_MS = 8_000;

export async function resolveDoi(rawDoi: string): Promise<ResolvedRecord | null> {
  const doi = normalizeDoi(rawDoi);
  if (!doi) return null;

  const res = await fetchWithRetry(
    withMailto(`${BASE}/works/${encodeDoi(doi)}`),
    { headers: headers() },
    { label: "Crossref", retries: 1, timeoutMs: DOI_LOOKUP_TIMEOUT_MS, maxRetryAfterMs: 5_000 },
  );
  if (res.ok) {
    const body = (await res.json()) as { message: CslWork };
    return fromCsl(body.message, "crossref");
  }
  await res.body?.cancel().catch(() => {});
  if (res.status !== 404) throw new HttpError(`Crossref responded ${res.status}`, res.status);

  const csl = await fetchWithRetry(
    `https://doi.org/${encodeDoi(doi)}`,
    { headers: headers("application/vnd.citationstyles.csl+json") },
    { label: "doi.org", retries: 1, timeoutMs: DOI_LOOKUP_TIMEOUT_MS, maxRetryAfterMs: 5_000 },
  );
  if (!csl.ok) {
    await csl.body?.cancel().catch(() => {});
    return null;
  }
  try {
    return fromCsl((await csl.json()) as CslWork, "doi.org");
  } catch {
    return null;
  }
}

/**
 * Look up a free-text reference (e.g. a pasted APA string). Only returns a match when the
 * resolved title clearly appears in the input, so we never silently swap in a different work.
 */
export async function searchBibliographic(text: string): Promise<ResolvedRecord | null> {
  const params = new URLSearchParams({ "query.bibliographic": text.slice(0, 500), rows: "3" });
  const res = await fetchWithRetry(withMailto(`${BASE}/works?${params}`), { headers: headers() }, { label: "Crossref", retries: 3 });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const body = (await res.json()) as { message: { items: CslWork[] } };
  const haystack = titleKey(text);
  for (const item of body.message.items ?? []) {
    const rec = fromCsl(item, "crossref");
    const t = titleKey(rec.title);
    if (t.length >= 12 && haystack.includes(t)) return rec;
  }
  return null;
}
