import { NextResponse } from "next/server";
import { errorResponse, loadPaper } from "@/lib/api";
import { Paper } from "@/lib/models/Paper";
import { needsWorker, scheduleJob } from "@/lib/paper/runner";
import { toPaperView } from "@/lib/paper/serialize";

export const maxDuration = 60;

/** Job status + paper so far. Also resumes the job if its worker stopped (e.g. a serverless timeout). */
export async function GET(_req: Request, ctx: RouteContext<"/api/papers/[id]">) {
  try {
    const { id } = await ctx.params;
    const paper = await loadPaper(id);
    if (needsWorker(paper)) scheduleJob(id);
    return NextResponse.json(toPaperView(paper), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: Request, ctx: RouteContext<"/api/papers/[id]">) {
  try {
    const { id } = await ctx.params;
    await loadPaper(id);
    await Paper.deleteOne({ _id: id });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
