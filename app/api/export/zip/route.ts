import JSZip from "jszip";
import mongoose from "mongoose";
import { ApiError, errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { renderPaperDocx } from "@/lib/docx/PaperDocx";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { paperTitle, sanitizeFilename } from "@/lib/paper/filename";
import { toPaperView } from "@/lib/paper/serialize";
import { ZIP_FORMATS, type ZipFormat } from "@/lib/paper/types";
import { renderPaperPdf } from "@/lib/pdf/PaperDocument";

export const maxDuration = 60;

const MAX_PAPERS = 20;

/**
 * GET /api/export/zip?ids=a,b,c&format=pdf|docx|both — the finished papers among `ids`, one file per
 * paper and format, named after the paper title. Defaults to both formats.
 */
export async function GET(req: Request) {
  try {
    const params = new URL(req.url).searchParams;
    const ids = (params.get("ids") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => mongoose.isValidObjectId(s));
    const format = (params.get("format") ?? "both") as ZipFormat;
    if (!ZIP_FORMATS.includes(format)) throw new ApiError(400, "format must be pdf, docx or both.");
    if (!ids.length) throw new ApiError(400, "Pass ?ids=<id>,<id> of finished papers.");
    if (ids.length > MAX_PAPERS) throw new ApiError(400, `At most ${MAX_PAPERS} papers per ZIP.`);

    await connectDb();
    const papers = await Paper.find({ _id: { $in: ids }, status: "done" }).lean<PaperRecord[]>();
    if (!papers.length) throw new ApiError(404, "None of those papers are finished.");
    // Keep the order the ids were given in (batch order).
    papers.sort((a, b) => ids.indexOf(String(a._id)) - ids.indexOf(String(b._id)));

    const zip = new JSZip();
    const used = new Set<string>();
    for (const p of papers) {
      const view = toPaperView(p);
      const base = sanitizeFilename(paperTitle(view), "paper", 100);
      let name = base;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})`;
      used.add(name.toLowerCase());
      if (format !== "docx") zip.file(`${name}.pdf`, await renderPaperPdf(view));
      if (format !== "pdf") zip.file(`${name}.docx`, await renderPaperDocx(view));
    }
    const data = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
    const suffix = format === "both" ? "" : `-${format}`;
    return new Response(data as BodyInit, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="draftwise-papers${suffix}-${new Date().toISOString().slice(0, 10)}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    return errorResponse(err);
  }
}
