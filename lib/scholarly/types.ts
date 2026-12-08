export interface Author {
  /** Surname. Empty for organisational authors. */
  family: string;
  given?: string;
  /** Organisation / group author name, used when there is no family name. */
  literal?: string;
}

export type ProviderName = "openalex" | "crossref" | "semanticscholar" | "user";

export interface ScholarlyRecord {
  title: string;
  authors: Author[];
  year: number | null;
  venue?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  /** Normalised: lower-case, no https://doi.org/ prefix. */
  doi?: string;
  url?: string;
  abstract?: string;
  /** Crossref/CSL-style type, e.g. journal-article, book, book-chapter. */
  type?: string;
  citedByCount?: number;
  providers: ProviderName[];
  /** 0..1, higher = ranked earlier by the provider's own relevance ordering. */
  providerRank?: number;
}

/** "openalex": the DOI's OpenAlex record already had complete, citable metadata, so no lookup was needed. */
export type VerifiedVia = "crossref" | "doi.org" | "openalex" | "user";

/** A record whose metadata was confirmed against an authority and is complete enough to cite. */
export interface VerifiedSource extends ScholarlyRecord {
  year: number;
  verifiedVia: VerifiedVia;
  origin: "search" | "user";
  score: number;
}

/** A source as stored on a paper: has a stable citation key used by the writer (S1, S2, ...). */
export interface KeyedSource extends VerifiedSource {
  key: string;
}
