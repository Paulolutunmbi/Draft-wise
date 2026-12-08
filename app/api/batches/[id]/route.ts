import mongoose from "mongoose";
import { NextResponse } from "next/server";
import { ApiError, errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { env } from "@/lib/env";
import { Batch, type BatchRecord } from "@/lib/models/Batch";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { scheduleJobs } from "@/lib/paper/runner";
import { toPaperSummary } from "@/lib/paper/serialize";
import type { BatchView } from "@/lib/paper/view";

export const maxDuration = 60;

/** Batch status: per-paper progress. Each poll also starts queued papers when slots are free. */
export async function GET(_req: Request, ctx: RouteContext<"/api/batches/[id]">) {
  try {
    const { id } = await ctx.params;
    if (!mongoose.isValidObjectId(id)) throw new ApiError(404, "Batch not found");
    await connectDb();
    const batch = await Batch.findById(id).lean<BatchRecord>();
    if (!batch) throw new ApiError(404, "Batch not found");

    const papers = await Paper.find(
      { _id: { $in: batch.paperIds } },
      { title: 1, options: 1, status: 1, progress: 1, message: 1, error: 1, batchId: 1, createdAt: 1, updatedAt: 1, lockedUntil: 1, startedAt: 1 },
    ).lean<PaperRecord[]>();
    const order = new Map(batch.paperIds.map((p, i) => [String(p), i]));
    papers.sort((a, b) => order.get(String(a._id))! - order.get(String(b._id))!);

    await scheduleJobs(papers.filter((p) => p.status === "queued" || p.status === "running"));

    const view: BatchView = {
      id: String(batch._id),
      topic: batch.topic,
      requested: batch.requested,
      maxConcurrent: env.maxConcurrentPapers,
      papers: papers.map(toPaperSummary),
      createdAt: new Date(batch.createdAt).toISOString(),
    };
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
