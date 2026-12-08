import "server-only";
import { after } from "next/server";
import { holdsSlot, keepsSlot, pickJobsToStart, SLOT_STALE_MS, type SlotJob } from "@/lib/batch/concurrency";
import { ConfigError, connectDb } from "@/lib/db";
import { env } from "@/lib/env";
import { CapacityError } from "@/lib/llm/limits";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { FatalJobError, recorderFor, reportPaperSummary, runStep } from "./pipeline";

/**
 * Jobs run as a sequence of short, persisted steps (one LLM call each). A worker takes a lease,
 * runs steps until its time budget is spent, then releases. Any later request (status poll or
 * progress stream) resumes the job if no live lease exists, so a generation survives serverless
 * timeouts and cold restarts: at worst one step is re-run.
 *
 * At most MAX_CONCURRENT_PAPERS jobs (default 1, max 3) run at once across the app, because they
 * share the same free-tier API keys. A queued job only starts when a slot is free; when a job ends,
 * the oldest queued job is started.
 */

const MAX_CONSECUTIVE_FAILURES = 4;
/**
 * Lease covers one step plus margin; renewed before every step. The margin includes a minute for a
 * Groq call waiting for room under its tokens-per-minute limit.
 */
const stepLease = () => env.llmTimeoutMs * 2 + 75_000;

/**
 * What a worker reads back before each step: everything the pipeline uses. The log and timing spans
 * only grow and are never needed to run a step, so they stay in the database (on a slow link the
 * full record took seconds to read).
 */
export const STEP_FIELDS = { log: 0, timings: 0 } as const;

const SLOT_FIELDS = { status: 1, lockedUntil: 1, updatedAt: 1, startedAt: 1, createdAt: 1 } as const;
type SlotDoc = Pick<PaperRecord, "_id" | "status" | "lockedUntil" | "updatedAt" | "startedAt" | "createdAt">;
const toSlotJob = (d: SlotDoc): SlotJob => ({ ...d, id: String(d._id) });

/** Jobs currently holding a concurrency slot. */
async function slotHolders(): Promise<SlotJob[]> {
  const docs = await Paper.find({ status: "running", updatedAt: { $gt: new Date(Date.now() - SLOT_STALE_MS) } }, SLOT_FIELDS).lean<SlotDoc[]>();
  return docs.map(toSlotJob).filter((j) => holdsSlot(j));
}

async function acquire(id: string): Promise<PaperRecord | null> {
  const now = new Date();
  const leaseFree = { $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] };
  const lease = new Date(now.getTime() + stepLease());
  const staleBefore = new Date(now.getTime() - SLOT_STALE_MS);

  // A running job already holds its slot: just take the lease.
  const resumed = await Paper.findOneAndUpdate(
    { _id: id, status: "running", updatedAt: { $gt: staleBefore }, ...leaseFree },
    { $set: { lockedUntil: lease } },
    { returnDocument: "after", projection: STEP_FIELDS },
  ).lean<PaperRecord>();
  if (resumed) return resumed;

  // A queued job (or an abandoned running one) needs a free slot first.
  const limit = env.maxConcurrentPapers;
  const holders = await slotHolders();
  if (holders.length >= limit) {
    const message = `Waiting for a free generation slot (${holders.length} of ${limit} in use)…`;
    await Paper.updateOne({ _id: id, status: "queued", message: { $ne: message } }, { $set: { message } });
    return null;
  }
  const claimed = await Paper.findOneAndUpdate(
    { _id: id, $and: [{ $or: [{ status: "queued" }, { status: "running", updatedAt: { $lte: staleBefore } }] }, leaseFree] },
    { $set: { lockedUntil: lease, status: "running", startedAt: now, message: "Starting…" } },
    { returnDocument: "after", projection: STEP_FIELDS },
  ).lean<PaperRecord>();
  if (!claimed) return null;

  // Another worker may have claimed a slot at the same moment; only the first `limit` keep theirs.
  if (keepsSlot(id, await slotHolders(), limit)) return claimed;
  await Paper.updateOne({ _id: id, status: "running" }, { $set: { status: "queued", lockedUntil: null, startedAt: null, message: "Queued" } });
  return null;
}

/** Runs the job for up to `budgetMs`. Resolves to true when the job ended (done or failed) in this call. */
async function runJob(id: string, budgetMs: number): Promise<boolean> {
  await connectDb();
  let paper = await acquire(id);
  if (!paper) return false; // done, failed, waiting for a slot, or another worker holds the lease

  const started = Date.now();
  let cooldownMs = 0;
  try {
    while (paper && Date.now() - started < budgetMs) {
      const more = await runStep(paper);
      if (paper.failures) await Paper.updateOne({ _id: id }, { $set: { failures: 0 } });
      if (!more) return true;
      paper = await Paper.findOneAndUpdate(
        { _id: id, status: "running" },
        { $set: { lockedUntil: new Date(Date.now() + stepLease()) } },
        { returnDocument: "after", projection: STEP_FIELDS },
      ).lean<PaperRecord>();
    }
    return false;
  } catch (err) {
    const message = (err as Error).message || String(err);
    // Out of daily quota everywhere: retrying today won't help, and the message says so.
    const fatal = err instanceof FatalJobError || err instanceof ConfigError || err instanceof CapacityError;
    const failures = (paper?.failures ?? 0) + 1;
    const at = new Date().toISOString();
    console.error(`[job ${id}] step failed (${failures}):`, err);
    if (fatal || failures >= MAX_CONSECUTIVE_FAILURES) {
      await Paper.updateOne(
        { _id: id },
        {
          $set: { status: "failed", error: message, message: err instanceof CapacityError ? "Daily capacity reached" : "Generation failed", lockedUntil: null },
          $push: { log: { at, level: "error", message } },
        },
      );
      if (paper) await reportPaperSummary(paper).catch(() => {});
      return true;
    }
    cooldownMs = Math.min(60_000, 5_000 * 2 ** failures);
    recorderFor(id).add({ stage: "cooldown", label: "back-off after failed step", ms: cooldownMs, at: Date.now(), note: message.slice(0, 80) });
    await Paper.updateOne(
      { _id: id },
      {
        $set: { failures, message: `Temporary problem, retrying shortly… (${message.slice(0, 160)})` },
        $push: { log: { at, level: "warn", message: `Step failed, will retry: ${message}` } },
      },
    );
    return false;
  } finally {
    // Release (or hold briefly as a back-off after a transient failure; the job keeps its slot).
    await Paper.updateOne(
      { _id: id, status: { $in: ["queued", "running"] } },
      { $set: { lockedUntil: cooldownMs ? new Date(Date.now() + cooldownMs) : null } },
    ).catch(() => {});
  }
}

export async function processJob(id: string, budgetMs = env.jobBudgetMs): Promise<void> {
  const started = Date.now();
  const ended = await runJob(id, budgetMs);
  if (!ended) return;
  // A slot just opened: hand it to the oldest queued job with whatever budget is left. If too little
  // is left, the next status poll starts it instead.
  const remaining = budgetMs - (Date.now() - started);
  if (remaining < 5_000) return;
  const next = await Paper.findOne({ status: "queued" }, { _id: 1 }).sort({ createdAt: 1, _id: 1 }).lean<{ _id: unknown }>();
  if (next) await processJob(String(next._id), remaining);
}

/** True if the job has unfinished work and no live worker. */
export function needsWorker(p: Pick<PaperRecord, "status" | "lockedUntil">): boolean {
  return (p.status === "queued" || p.status === "running") && (!p.lockedUntil || new Date(p.lockedUntil).getTime() < Date.now());
}

/** Continue the job after the current response is sent (uses waitUntil on Vercel). */
export function scheduleJob(id: string): void {
  after(() => processJob(id).catch((err) => console.error(`[job ${id}]`, err)));
}

/**
 * Start whatever can run now among these jobs: workers for running jobs that lost theirs, and the
 * oldest queued jobs for the free slots (counting every running job in the app, not just these).
 */
export async function scheduleJobs(jobs: SlotDoc[]): Promise<number> {
  const limit = env.maxConcurrentPapers;
  const ids = new Set(jobs.map((j) => String(j._id)));
  const others = (await slotHolders()).filter((j) => !ids.has(j.id));
  const toStart = pickJobsToStart([...others, ...jobs.map(toSlotJob)], limit).filter((id) => ids.has(id));
  for (const id of toStart) scheduleJob(id);
  return toStart.length;
}
