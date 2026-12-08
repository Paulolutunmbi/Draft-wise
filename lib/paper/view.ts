// Client-facing shapes returned by the API (isomorphic).
import type { TextRun } from "@/lib/scholarly/apa";
import type { VerifiedVia } from "@/lib/scholarly/types";
import type { Block } from "./citations";
import type { JobStatus, LogEntry, PaperOptions, Stage, ValidationReport } from "./types";

export interface SourceView {
  key: string;
  title: string;
  authors: string;
  year: number;
  venue?: string;
  doi?: string;
  url?: string;
  verifiedVia: VerifiedVia;
  origin: "search" | "user";
  cited: boolean;
  apa: TextRun[];
}

export interface PaperView {
  id: string;
  status: JobStatus;
  stage: Stage;
  progress: number;
  message: string;
  error?: string;
  options: PaperOptions;
  provider?: string;
  title?: string;
  keywords: string[];
  abstract?: string;
  sections: { heading: string; status: "pending" | "done"; blocks: Block[] }[];
  references: { key: string; runs: TextRun[]; plain: string }[];
  sources: SourceView[];
  warnings: string[];
  validation?: ValidationReport;
  log: LogEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface PaperSummary {
  id: string;
  title?: string;
  topic: string;
  paperType: PaperOptions["paperType"];
  status: JobStatus;
  progress: number;
  createdAt: string;
}
