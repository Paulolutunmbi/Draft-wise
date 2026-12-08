// Pure scheduling rules for running several paper jobs without exceeding free-tier LLM limits.

export const CONCURRENCY = { default: 1, max: 3 } as const;

/**
 * MAX_CONCURRENT_PAPERS: how many papers generate at the same time across the whole app (they share
 * the same API keys). Default 1, capped at 3; anything invalid falls back to 1.
 */
export function parseMaxConcurrent(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n) || n < 1) return CONCURRENCY.default;
  return Math.min(CONCURRENCY.max, n);
}

/**
 * A running job whose record hasn't changed for this long is treated as abandoned (its worker died
 * and nobody is polling it), so it stops holding a slot. Steps update the record far more often.
 */
export const SLOT_STALE_MS = 5 * 60_000;

export interface SlotJob {
  id: string;
  status: "queued" | "running" | "done" | "failed";
  lockedUntil: Date | string | null;
  updatedAt: Date | string;
  /** When the job took its slot (queued → running). */
  startedAt?: Date | string | null;
  createdAt: Date | string;
}

const time = (d: Date | string | null | undefined) => (d ? new Date(d).getTime() : 0);

/** True if this job currently occupies one of the concurrency slots. */
export function holdsSlot(job: SlotJob, now = Date.now()): boolean {
  return job.status === "running" && now - time(job.updatedAt) < SLOT_STALE_MS;
}

const leaseFree = (job: SlotJob, now: number) => !job.lockedUntil || time(job.lockedUntil) < now;

/**
 * Which jobs to hand to a worker now: running jobs whose worker stopped (they already hold a slot),
 * plus the oldest queued jobs for however many slots are free.
 */
export function pickJobsToStart(jobs: SlotJob[], limit: number, now = Date.now()): string[] {
  const active = jobs.filter((j) => holdsSlot(j, now)).length;
  const resume = jobs.filter((j) => j.status === "running" && leaseFree(j, now)).map((j) => j.id);
  const free = Math.max(0, limit - active);
  const start = jobs
    .filter((j) => j.status === "queued" && leaseFree(j, now))
    .sort((a, b) => time(a.createdAt) - time(b.createdAt) || a.id.localeCompare(b.id))
    .slice(0, free)
    .map((j) => j.id);
  return [...resume, ...start];
}

/**
 * After a job claims a slot (queued → running), two workers may have claimed at the same moment.
 * Each one checks this: the jobs holding slots are ordered by when they started, and only the first
 * `limit` keep running. A job past the limit goes back to the queue. The order is the same for
 * every worker, so at least one of the claimants always wins.
 */
export function keepsSlot(jobId: string, running: SlotJob[], limit: number, now = Date.now()): boolean {
  const order = running
    .filter((j) => holdsSlot(j, now))
    .sort((a, b) => time(a.startedAt) - time(b.startedAt) || a.id.localeCompare(b.id))
    .map((j) => j.id);
  const i = order.indexOf(jobId);
  return i !== -1 && i < limit;
}
