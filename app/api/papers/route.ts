import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { resolveProvider } from "@/lib/llm";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { scheduleJob } from "@/lib/paper/runner";
import { toPaperSummary } from "@/lib/paper/serialize";
import { ACADEMIC_LEVELS, PAPER_LENGTHS, PAPER_TYPES, type PaperOptions } from "@/lib/paper/types";

export const maxDuration = 60;

const keys = <T extends object>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

const Body = z.object({
  topic: z.string().trim().min(5, "Describe the topic in a few words").max(500),
  searchQuery: optionalText(200),
  paperType: z.enum(keys(PAPER_TYPES)).default("research-paper"),
  level: z.enum(keys(ACADEMIC_LEVELS)).default("undergraduate"),
  length: z.enum(keys(PAPER_LENGTHS)).default("medium"),
  sourceCount: z.coerce.number().int().min(3).max(25).default(10),
  instructions: optionalText(2000),
  userReferences: optionalText(20_000),
  author: optionalText(120),
  affiliation: optionalText(200),
});

/** Create ONE paper job and start it in the background. The client then polls/streams its status. */
export async function POST(req: Request) {
  try {
    const options: PaperOptions = Body.parse(await req.json());
    resolveProvider("paper"); // fail fast if no LLM key is configured
    await connectDb();
    const paper = await Paper.create({
      options,
      status: "queued",
      stage: "sources",
      message: "Queued",
      log: [{ at: new Date().toISOString(), level: "info", message: "Job created." }],
    });
    const id = String(paper._id);
    scheduleJob(id);
    return NextResponse.json({ id }, { status: 202 });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function GET() {
  try {
    await connectDb();
    const papers = await Paper.find({}, { title: 1, options: 1, status: 1, progress: 1, createdAt: 1 })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean<PaperRecord[]>();
    return NextResponse.json({ papers: papers.map(toPaperSummary) });
  } catch (err) {
    return errorResponse(err);
  }
}
