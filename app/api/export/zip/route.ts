import JSZip from "jszip";
import mongoose from "mongoose";
import { ApiError, errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { runsToPlain } from "@/lib/scholarly/apa";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { fileSlug, paperToMarkdown } from "@/lib/paper/markdown";
import { toPaperView } from "@/lib/paper/serialize";
import { renderPaperPdf } from "@/lib/pdf/PaperDocument";

export const maxDuration = 60;

const MAX_PAPERS = 20;

/** GET /api/export/zip?ids=a,b,c — each finished paper as PDF + Markdown + references.txt. */
export async function GET(req: Request) {
  try {
    const ids = (new URL(req.url).searchParams.get("ids") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => mongoose.isValidObjectId(s));
    if (!ids.length) throw new ApiError(400, "Pass ?ids=<id>,<id> of finished papers.");
    if (ids.length > MAX_PAPERS) throw new ApiError(400, `At most ${MAX_PAPERS} papers per ZIP.`);

    await connectDb();
    const papers = await Paper.find({ _id: { $in: ids }, status: "done" }).lean<PaperRecord[]>();
    if (!papers.length) throw new ApiError(404, "None of those papers are finished.");

    const zip = new JSZip();
    const used = new Set<string>();
    for (const p of papers) {
      const view = toPaperView(p);
      let folder = fileSlug(view);
      for (let n = 2; used.has(folder); n++) folder = `${fileSlug(view)}-${n}`;
      used.add(folder);
      zip.file(`${folder}/${folder}.pdf`, await renderPaperPdf(view));
      zip.file(`${folder}/${folder}.md`, paperToMarkdown(view));
      zip.file(`${folder}/references.txt`, view.references.map((r) => runsToPlain(r.runs)).join("\n\n") + "\n");
    }
    const data = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    return new Response(data as BodyInit, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="draftwise-papers-${new Date().toISOString().slice(0, 10)}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
