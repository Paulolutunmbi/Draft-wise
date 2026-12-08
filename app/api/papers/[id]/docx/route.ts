import { renderPaperDocx } from "@/lib/docx/PaperDocx";
import { ApiError, errorResponse, loadPaper } from "@/lib/api";
import { attachmentHeader, paperTitle } from "@/lib/paper/filename";
import { toPaperView } from "@/lib/paper/serialize";

export const maxDuration = 60;

/** Editable Word (.docx) version of a finished paper; same content and order as the PDF. */
export async function GET(_req: Request, ctx: RouteContext<"/api/papers/[id]/docx">) {
  try {
    const { id } = await ctx.params;
    const paper = await loadPaper(id);
    if (paper.status !== "done") throw new ApiError(409, "The paper is not finished yet.");
    const view = toPaperView(paper);
    const t0 = performance.now();
    const docx = await renderPaperDocx(view);
    console.info(`[timing] paper ${id} DOCX build ${Math.round(performance.now() - t0)}ms`);
    return new Response(docx as BodyInit, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": attachmentHeader(paperTitle(view), "docx"),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
