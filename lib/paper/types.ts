// Shared (isomorphic) paper types. No server-only imports here.

export const PAPER_TYPES = {
  "research-paper": "Research paper",
  "literature-review": "Literature review",
  "argumentative-essay": "Argumentative essay",
  report: "Report",
} as const;
export type PaperType = keyof typeof PAPER_TYPES;

export const ACADEMIC_LEVELS = {
  "high-school": "High school",
  undergraduate: "Undergraduate",
  masters: "Master's",
  doctoral: "Doctoral",
} as const;
export type AcademicLevel = keyof typeof ACADEMIC_LEVELS;

export const PAPER_LENGTHS = {
  short: { label: "Short (~1,500 words)", words: 1500 },
  medium: { label: "Medium (~3,000 words)", words: 3000 },
  long: { label: "Long (~5,000 words)", words: 5000 },
} as const;
export type PaperLength = keyof typeof PAPER_LENGTHS;

export type JobStatus = "queued" | "running" | "done" | "failed";
export type Stage = "sources" | "outline" | "sections" | "validate" | "abstract" | "finalize" | "done";

export const STAGES: { id: Stage; label: string }[] = [
  { id: "sources", label: "Finding & verifying sources" },
  { id: "outline", label: "Outlining" },
  { id: "sections", label: "Writing sections" },
  { id: "validate", label: "Validating citations" },
  { id: "abstract", label: "Writing abstract" },
  { id: "finalize", label: "Finalising" },
];

export interface PaperOptions {
  topic: string;
  /** Optional explicit search query (e.g. from the topic finder). */
  searchQuery?: string;
  paperType: PaperType;
  level: AcademicLevel;
  length: PaperLength;
  /** Number of verified sources to retrieve (user references are added on top). */
  sourceCount: number;
  instructions?: string;
  /** Raw pasted references, one per line (DOI or APA-style). */
  userReferences?: string;
  author?: string;
  affiliation?: string;
}

export interface OutlineSection {
  heading: string;
  purpose: string;
  sourceKeys: string[];
  targetWords: number;
}

export interface SectionState extends OutlineSection {
  /** Raw text with citation markers like [S3] / [@S3]. */
  content: string;
  status: "pending" | "done";
  /** Writing attempts for the current version (citation-validity retries). */
  attempts: number;
  /** Regenerations triggered by the reference-coverage check. */
  revisions: number;
  /** LLM rewrites so far (citation fixes and coverage revisions together); capped per section. */
  rewrites?: number;
  /** Feedback for the next attempt (validator issues or keys that must be cited). */
  issues: string[];
  mustCite: string[];
}

export interface LogEntry {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface ValidationReport {
  ok: boolean;
  totalCitations: number;
  invalidCitations: string[];
  uncitedKeys: string[];
  prunedKeys: string[];
  regeneratedSections: string[];
  checkedAt: string;
}

/** What "Download all as ZIP" puts in the archive. */
export const ZIP_FORMATS = ["pdf", "docx", "both"] as const;
export type ZipFormat = (typeof ZIP_FORMATS)[number];
export const ZIP_FORMAT_LABELS: Record<ZipFormat, string> = { pdf: "PDF only", docx: "Word only", both: "PDF and Word" };
