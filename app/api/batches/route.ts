import { Types } from "mongoose";
import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { resolveProvider } from "@/lib/llm";
import { Batch } from "@/lib/models/Batch";
import { Paper } from "@/lib/models/Paper";
import { scheduleJobs } from "@/lib/paper/runner";
import { BatchSchema } from "@/lib/paper/schema";
import type { PaperOptions } from "@/lib/paper/types";

export const maxDuration = 60;

/**
 * "Generate all approved papers": queue one paper job per approved topic. Jobs run with limited
 * concurrency (MAX_CONCURRENT_PAPERS); the rest wait in the queue and start as slots free up.
 */
export async function POST(req: Request) {
  try {
    const { topics, topic, requested, ...settings } = BatchSchema.parse(await req.json());
    resolveProvider("paper"); // fail fast if no LLM key is configured
    await connectDb();

    const batchId = new Types.ObjectId();
    const now = Date.now();
    const at = new Date(now).toISOString();
    // Strictly increasing createdAt keeps the queue in approval order.
    const papers = await Paper.insertMany(
      topics.map((t, i) => ({
        options: { ...settings, ...t } satisfies PaperOptions,
        batchId,
        status: "queued",
        stage: "sources",
        message: "Queued",
        log: [{ at, level: "info", message: `Job created (paper ${i + 1} of ${topics.length} in this batch).` }],
        createdAt: new Date(now + i),
      })),
    );
    await Batch.create({ _id: batchId, topic, requested, paperIds: papers.map((p) => p._id) });
    await scheduleJobs(papers.map((p) => p.toObject()));
    return NextResponse.json({ id: String(batchId), paperIds: papers.map((p) => String(p._id)) }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}
