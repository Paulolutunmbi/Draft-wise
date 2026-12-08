import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { resolveProvider } from "@/lib/llm";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { scheduleJobs } from "@/lib/paper/runner";
import { PaperOptionsSchema } from "@/lib/paper/schema";
import { toPaperSummary } from "@/lib/paper/serialize";
import type { PaperOptions } from "@/lib/paper/types";

export const maxDuration = 60;

/** Create ONE paper job and start it in the background (when a slot is free). The client then polls/streams its status. */
export async function POST(req: Request) {
  try {
    const options: PaperOptions = PaperOptionsSchema.parse(await req.json());
    resolveProvider("paper"); // fail fast if no LLM key is configured
    await connectDb();
    const paper = await Paper.create({
      options,
      status: "queued",
      stage: "sources",
      message: "Queued",
      log: [{ at: new Date().toISOString(), level: "info", message: "Job created." }],
    });
    await scheduleJobs([paper.toObject()]);
    return NextResponse.json({ id: String(paper._id) }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function GET() {
  try {
    await connectDb();
    const papers = await Paper.find({}, { title: 1, options: 1, status: 1, progress: 1, message: 1, error: 1, batchId: 1, createdAt: 1 })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean<PaperRecord[]>();
    return NextResponse.json({ papers: papers.map(toPaperSummary) });
  } catch (err) {
    return errorResponse(err);
  }
}
