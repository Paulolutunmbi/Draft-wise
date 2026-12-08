import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse } from "@/lib/api";
import { MIN_TOPICS } from "@/lib/batch/count";
import { connectDb } from "@/lib/db";
import { completeJson, resolveProvider } from "@/lib/llm";
import { Topic } from "@/lib/models/Topic";
import { topicPrompt } from "@/lib/paper/prompts";
import { ACADEMIC_LEVELS, PAPER_TYPES } from "@/lib/paper/types";

export const maxDuration = 60;

/** Largest single request: 20 papers + 5 spares. */
const MAX_TOPICS = 25;

const Body = z.object({
  /** The topic or subject area the user typed on the landing page. */
  discipline: z.string().trim().min(2).max(500),
  interests: z.string().trim().max(500).optional(),
  level: z.enum(Object.keys(ACADEMIC_LEVELS) as [keyof typeof ACADEMIC_LEVELS, ...(keyof typeof ACADEMIC_LEVELS)[]]).default("undergraduate"),
  /** How many topics to return (the landing page asks for requested papers + 5, at least 8). */
  count: z.coerce.number().int().min(1).max(MAX_TOPICS).default(MIN_TOPICS),
  /** Titles already shown, for "Generate more topics": the model is told to avoid them. */
  exclude: z.array(z.string().trim().max(300)).max(100).default([]),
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

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Suggest researchable topics related to the user's topic; cached in MongoDB per (topic, interests, level, count). */
export async function POST(req: Request) {
  try {
    const body = Body.parse(await req.json());
    await connectDb();
    const key = createHash("sha1")
      .update(`v2|${body.discipline.toLowerCase()}|${(body.interests ?? "").toLowerCase()}|${body.level}|${body.count}`)
      .digest("hex");
    // "Generate more" requests depend on what was already shown, so they bypass the cache.
    const cacheable = body.exclude.length === 0;

    if (cacheable && !body.refresh) {
      const cached = await Topic.findOne({ key }).lean();
      if (cached && cached.topics.length >= body.count) return NextResponse.json({ topics: cached.topics.slice(0, body.count), cached: true });
    }

    const provider = resolveProvider("topic");
    // Ask for a couple extra: some come back as near-duplicates of excluded titles.
    const ask = Math.min(MAX_TOPICS + 5, body.count + (body.exclude.length ? 3 : 1));
    const { system, prompt } = topicPrompt({ ...body, level: ACADEMIC_LEVELS[body.level], count: ask, exclude: body.exclude });
    const out = await completeJson(
      { provider, task: "topic", system, prompt, temperature: 0.9, maxTokens: Math.min(8000, 600 + ask * 180) },
      (v) => TopicsSchema.parse(v),
    );

    const seen = new Set(body.exclude.map(norm));
    const topics = [];
    for (const t of out.topics) {
      const title = t.title.trim();
      if (seen.has(norm(title))) continue;
      seen.add(norm(title));
      topics.push({
        title,
        description: t.description.trim(),
        searchQuery: t.searchQuery.trim() || title,
        paperType: t.paperType in PAPER_TYPES ? t.paperType : "research-paper",
      });
      if (topics.length >= body.count) break;
    }

    if (cacheable) {
      await Topic.updateOne(
        { key },
        { $set: { input: { discipline: body.discipline, interests: body.interests, level: body.level }, topics, provider, createdAt: new Date() } },
        { upsert: true },
      );
    }
    return NextResponse.json({ topics, cached: false });
  } catch (err) {
    return errorResponse(err);
  }
}
