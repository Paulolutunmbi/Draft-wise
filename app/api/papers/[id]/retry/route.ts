import { NextResponse } from "next/server";
import { ApiError, errorResponse, loadPaper } from "@/lib/api";
import { Paper } from "@/lib/models/Paper";
import { scheduleJobs } from "@/lib/paper/runner";

export const maxDuration = 60;

/**
 * Retry ONE failed paper in place: same id and batch, back to the queue from the start. The other
 * papers in its batch (finished or still running) are untouched.
 */
export async function POST(_req: Request, ctx: RouteContext<"/api/papers/[id]/retry">) {
  try {
    const { id } = await ctx.params;
    const paper = await loadPaper(id);
    if (paper.status !== "failed") throw new ApiError(409, "Only a failed paper can be retried.");
    const at = new Date().toISOString();
    const reset = await Paper.findOneAndUpdate(
      { _id: id, status: "failed" },
      {
        $set: {
          status: "queued",
          stage: "sources",
          progress: 0,
          message: "Queued",
          failures: 0,
          lockedUntil: null,
          startedAt: null,
          sources: [],
          keywords: [],
          sections: [],
          references: [],
          warnings: [],
        },
        $unset: { error: 1, title: 1, abstract: 1, validation: 1 },
        $push: { log: { at, level: "info", message: "Retry requested: starting again from the beginning." } },
      },
      { returnDocument: "after" },
    ).lean();
    if (!reset) throw new ApiError(409, "The paper is no longer in a failed state.");
    await scheduleJobs([reset]);
    return NextResponse.json({ id }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}
