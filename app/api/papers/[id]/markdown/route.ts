import { ApiError, errorResponse, loadPaper } from "@/lib/api";
import { paperToMarkdown } from "@/lib/paper/markdown";
import { attachmentHeader, paperTitle } from "@/lib/paper/filename";
import { toPaperView } from "@/lib/paper/serialize";

export async function GET(_req: Request, ctx: RouteContext<"/api/papers/[id]">) {
  try {
    const { id } = await ctx.params;
    const paper = await loadPaper(id);
    if (paper.status !== "done") throw new ApiError(409, "The paper is not finished yet.");
    const view = toPaperView(paper);
    return new Response(paperToMarkdown(view), {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": attachmentHeader(paperTitle(view), "md"),
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
