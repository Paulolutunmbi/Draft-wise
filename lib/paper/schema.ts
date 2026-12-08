import { z } from "zod";
import { PAPER_COUNT } from "@/lib/batch/count";
import { ACADEMIC_LEVELS, PAPER_LENGTHS, PAPER_TYPES } from "./types";

const keys = <T extends object>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => v || undefined);

/** Settings shared by every paper in a request (everything except the topic itself). */
export const PaperSettings = z.object({
  level: z.enum(keys(ACADEMIC_LEVELS)).default("undergraduate"),
  length: z.enum(keys(PAPER_LENGTHS)).default("medium"),
  sourceCount: z.coerce.number().int().min(3).max(25).default(10),
  instructions: optionalText(2000),
  userReferences: optionalText(20_000),
  author: optionalText(120),
  affiliation: optionalText(200),
});

export const PaperTopic = z.object({
  topic: z.string().trim().min(5, "Describe the topic in a few words").max(500),
  searchQuery: optionalText(200),
  paperType: z.enum(keys(PAPER_TYPES)).default("research-paper"),
});

/** One paper: POST /api/papers. */
export const PaperOptionsSchema = PaperTopic.extend(PaperSettings.shape);

/** One paper per approved topic: POST /api/batches. */
export const BatchSchema = PaperSettings.extend({
  /** The topic typed on the landing page. */
  topic: z.string().trim().min(2).max(500),
  requested: z.coerce.number().int().min(PAPER_COUNT.min).max(PAPER_COUNT.max),
  topics: z
    .array(PaperTopic)
    .min(1, "Approve at least one topic")
    .max(PAPER_COUNT.max, `At most ${PAPER_COUNT.max} papers per batch`),
});
