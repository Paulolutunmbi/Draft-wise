import mongoose, { Schema, type Model, type Types } from "mongoose";
import type { TimingEntry } from "@/lib/perf/timing";
import type { KeyedSource } from "@/lib/scholarly/types";
import type { JobStatus, LogEntry, PaperOptions, SectionState, Stage, ValidationReport } from "@/lib/paper/types";

/** A generation job and, once finished, the paper it produced. */
export interface PaperRecord {
  _id: Types.ObjectId;
  options: PaperOptions;
  /** The batch this paper was queued in, if any. */
  batchId?: Types.ObjectId | null;
  /** When the job took a concurrency slot (queued → running). */
  startedAt?: Date | null;
  status: JobStatus;
  stage: Stage;
  progress: number;
  message: string;
  log: LogEntry[];
  provider?: string;
  /** Lease: a worker owns the job until this time. */
  lockedUntil: Date | null;
  /** Consecutive failed steps; the job fails permanently after a few. */
  failures: number;
  sources: KeyedSource[];
  title?: string;
  keywords: string[];
  sections: SectionState[];
  abstract?: string;
  validation?: ValidationReport;
  /** Keys of the sources in the final reference list. */
  references: string[];
  warnings: string[];
  error?: string;
  /** Timing spans for each stage (instrumentation; see lib/perf/timing.ts). */
  timings?: TimingEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const PaperSchema = new Schema(
  {
    options: { type: Schema.Types.Mixed, required: true },
    batchId: { type: Schema.Types.ObjectId, default: null, index: true },
    startedAt: { type: Date, default: null },
    status: { type: String, enum: ["queued", "running", "done", "failed"], default: "queued", index: true },
    stage: { type: String, default: "sources" },
    progress: { type: Number, default: 0 },
    message: { type: String, default: "Queued" },
    log: { type: [Schema.Types.Mixed], default: [] },
    provider: String,
    lockedUntil: { type: Date, default: null },
    failures: { type: Number, default: 0 },
    sources: { type: [Schema.Types.Mixed], default: [] },
    title: String,
    keywords: { type: [String], default: [] },
    sections: { type: [Schema.Types.Mixed], default: [] },
    abstract: String,
    validation: Schema.Types.Mixed,
    references: { type: [String], default: [] },
    warnings: { type: [String], default: [] },
    error: String,
    timings: { type: [Schema.Types.Mixed], default: [] },
  },
  { timestamps: true, minimize: false },
);

PaperSchema.index({ createdAt: -1 });

export const Paper: Model<PaperRecord> = (mongoose.models.Paper as Model<PaperRecord>) ?? mongoose.model<PaperRecord>("Paper", PaperSchema);
