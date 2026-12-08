import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse } from "@/lib/api";
import { connectDb } from "@/lib/db";
import { completeJson, resolveProvider } from "@/lib/llm";
import { Topic } from "@/lib/models/Topic";
import { topicPrompt } from "@/lib/paper/prompts";
import { ACADEMIC_LEVELS, PAPER_TYPES } from "@/lib/paper/types";

export const maxDuration = 60;

const Body = z.object({
  discipline: z.string().trim().min(2).max(200),
  interests: z.string().trim().max(500).optional(),
  level: z.enum(Object.keys(ACADEMIC_LEVELS) as [keyof typeof ACADEMIC_LEVELS, ...(keyof typeof ACADEMIC_LEVELS)[]]).default("undergraduate"),
  refresh: z.boolean().optional(),
});

const TopicsSchema = z.object({
  topics: z
    .array(
      z.object({
        title: z.string().min(5),
        description: z.string().default(""),
        searchQuery: z.string().default(""),
        paperType: z.string().default("research-paper"),
      }),
    )
    .min(1),
});

/** Suggest researchable topics; cached in MongoDB per (discipline, interests, level). */
export async function POST(req: Request) {
  try {
    const body = Body.parse(await req.json());
    await connectDb();
    const key = createHash("sha1")
      .update(`v1|${body.discipline.toLowerCase()}|${(body.interests ?? "").toLowerCase()}|${body.level}`)
      .digest("hex");

    if (!body.refresh) {
      const cached = await Topic.findOne({ key }).lean();
      if (cached) return NextResponse.json({ topics: cached.topics, cached: true });
    }

    const provider = resolveProvider("topic");
    const { system, prompt } = topicPrompt({ ...body, level: ACADEMIC_LEVELS[body.level], count: 8 });
    const out = await completeJson({ provider, task: "topic", system, prompt, temperature: 0.9, maxTokens: 2500 }, (v) => TopicsSchema.parse(v));
    const topics = out.topics.slice(0, 10).map((t) => ({
      title: t.title.trim(),
      description: t.description.trim(),
      searchQuery: t.searchQuery.trim() || t.title,
      paperType: t.paperType in PAPER_TYPES ? t.paperType : "research-paper",
    }));

    await Topic.updateOne(
      { key },
      { $set: { input: { discipline: body.discipline, interests: body.interests, level: body.level }, topics, provider, createdAt: new Date() } },
      { upsert: true },
    );
    return NextResponse.json({ topics, cached: false });
  } catch (err) {
    return errorResponse(err);
  }
}
