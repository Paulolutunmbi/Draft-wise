import "server-only";
import { after } from "next/server";
import { ConfigError, connectDb } from "@/lib/db";
import { env } from "@/lib/env";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { FatalJobError, runStep } from "./pipeline";

/**
 * Jobs run as a sequence of short, persisted steps (one LLM call each). A worker takes a lease,
 * runs steps until its time budget is spent, then releases. Any later request (status poll or
 * progress stream) resumes the job if no live lease exists, so a generation survives serverless
 * timeouts and cold restarts: at worst one step is re-run.
 */

const MAX_CONSECUTIVE_FAILURES = 4;
/** Lease covers one step plus margin; renewed before every step. */
const stepLease = () => env.llmTimeoutMs * 2 + 15_000;

async function acquire(id: string): Promise<PaperRecord | null> {
  const now = new Date();
  return Paper.findOneAndUpdate(
    { _id: id, status: { $in: ["queued", "running"] }, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
    { $set: { lockedUntil: new Date(now.getTime() + stepLease()), status: "running" } },
    { returnDocument: "after" },
  ).lean<PaperRecord>();
}

export async function processJob(id: string, budgetMs = env.jobBudgetMs): Promise<void> {
  await connectDb();
  let paper = await acquire(id);
  if (!paper) return; // done, failed, or another worker holds the lease

  const started = Date.now();
  let cooldownMs = 0;
  try {
    while (paper && Date.now() - started < budgetMs) {
      const more = await runStep(paper);
      if (paper.failures) await Paper.updateOne({ _id: id }, { $set: { failures: 0 } });
      if (!more) return;
      paper = await Paper.findOneAndUpdate(
        { _id: id, status: "running" },
        { $set: { lockedUntil: new Date(Date.now() + stepLease()) } },
        { returnDocument: "after" },
      ).lean<PaperRecord>();
    }
  } catch (err) {
    const message = (err as Error).message || String(err);
    const fatal = err instanceof FatalJobError || err instanceof ConfigError;
    const failures = (paper?.failures ?? 0) + 1;
    const at = new Date().toISOString();
    console.error(`[job ${id}] step failed (${failures}):`, err);
    if (fatal || failures >= MAX_CONSECUTIVE_FAILURES) {
      await Paper.updateOne(
        { _id: id },
        { $set: { status: "failed", error: message, message: "Generation failed", lockedUntil: null }, $push: { log: { at, level: "error", message } } },
      );
      return;
    }
    cooldownMs = Math.min(60_000, 5_000 * 2 ** failures);
    await Paper.updateOne(
      { _id: id },
      {
        $set: { failures, message: `Temporary problem, retrying shortly… (${message.slice(0, 160)})` },
        $push: { log: { at, level: "warn", message: `Step failed, will retry: ${message}` } },
      },
    );
  } finally {
    // Release (or hold briefly as a back-off after a transient failure).
    await Paper.updateOne(
      { _id: id, status: { $in: ["queued", "running"] } },
      { $set: { lockedUntil: cooldownMs ? new Date(Date.now() + cooldownMs) : null } },
    ).catch(() => {});
  }
}

/** True if the job has unfinished work and no live worker. */
export function needsWorker(p: Pick<PaperRecord, "status" | "lockedUntil">): boolean {
  return (p.status === "queued" || p.status === "running") && (!p.lockedUntil || new Date(p.lockedUntil).getTime() < Date.now());
}

/** Continue the job after the current response is sent (uses waitUntil on Vercel). */
export function scheduleJob(id: string): void {
  after(() => processJob(id).catch((err) => console.error(`[job ${id}]`, err)));
}
