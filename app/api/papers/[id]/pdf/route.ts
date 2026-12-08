import { ApiError, errorResponse, loadPaper } from "@/lib/api";
import { attachmentHeader, paperTitle } from "@/lib/paper/filename";
import { toPaperView } from "@/lib/paper/serialize";
import { renderPaperPdf } from "@/lib/pdf/PaperDocument";

export const maxDuration = 60;

export async function GET(_req: Request, ctx: RouteContext<"/api/papers/[id]">) {
  try {
    const { id } = await ctx.params;
    const paper = await loadPaper(id);
    if (paper.status !== "done") throw new ApiError(409, "The paper is not finished yet.");
    const view = toPaperView(paper);
    const pdf = await renderPaperPdf(view);
    return new Response(pdf as BodyInit, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": attachmentHeader(paperTitle(view), "pdf"),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
