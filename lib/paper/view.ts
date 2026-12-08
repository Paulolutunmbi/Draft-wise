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
  /** The batch this paper was queued in, if any. */
  batchId?: string;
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
  /** Tables built from the verified metadata (finished papers only). Rendered the same in PDF, Word and the web view. */
  tables: TableView[];
  /** Charts built from the verified metadata (finished papers only), rendered to PNG for PDF and Word. */
  figures: FigureView[];
  warnings: string[];
  validation?: ValidationReport;
  log: LogEntry[];
  createdAt: string;
  updatedAt: string;
}

/** An APA table: "Table n" + italic title above, optional note below. */
export interface TableView {
  number: number;
  title: string;
  columns: string[];
  rows: string[][];
  note?: string;
}

/** An APA figure: "Figure n" + italic title above the chart, optional note below. */
export interface FigureView {
  number: number;
  title: string;
  chart: BarChartSpec;
  note?: string;
  /** Text alternative for screen readers and Word's alt text. */
  alt: string;
}

export interface BarChartSpec {
  type: "bar";
  labels: string[];
  values: number[];
  xLabel: string;
  yLabel: string;
}

export interface PaperSummary {
  id: string;
  title?: string;
  topic: string;
  paperType: PaperOptions["paperType"];
  status: JobStatus;
  progress: number;
  message: string;
  error?: string;
  batchId?: string;
  createdAt: string;
}

export interface BatchView {
  id: string;
  topic: string;
  requested: number;
  /** MAX_CONCURRENT_PAPERS: papers that generate at the same time. */
  maxConcurrent: number;
  papers: PaperSummary[];
  createdAt: string;
}
