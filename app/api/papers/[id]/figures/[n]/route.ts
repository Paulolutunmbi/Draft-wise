import { ApiError, errorResponse, loadPaper } from "@/lib/api";
import { renderBarChartPng } from "@/lib/charts/barChart";
import { toPaperView } from "@/lib/paper/serialize";

/** Figure n of a finished paper as PNG: the same image the PDF and Word file embed (used by the web preview). */
export async function GET(_req: Request, ctx: RouteContext<"/api/papers/[id]/figures/[n]">) {
  try {
    const { id, n } = await ctx.params;
    const paper = await loadPaper(id);
    const figure = toPaperView(paper).figures.find((f) => String(f.number) === n);
    if (!figure) throw new ApiError(404, "Figure not found");
    return new Response(renderBarChartPng(figure.chart) as BodyInit, {
      headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=300" },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
