import "server-only";
import { estimateTokens } from "@/lib/llm/limits";
import type { CitationIndex } from "./citations";
import type { KeyedSource } from "@/lib/scholarly/types";
import { ACADEMIC_LEVELS, PAPER_LENGTHS, PAPER_TYPES, type PaperOptions, type SectionState } from "./types";

const clip = (s: string | undefined, n: number) => (!s ? "" : s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

type Prompt = { system: string; prompt: string };

/**
 * Compaction levels for the paper prompts: 0 is the full prompt; each higher level cuts source
 * abstracts and context further, to keep a request under a small tokens-per-minute limit (Groq's
 * free tier allows 8K tokens a minute, prompt plus output). MAX_COMPACTION is the smallest prompt.
 */
export const MAX_COMPACTION = 3;

/** The fullest prompt (lowest level) whose estimated size fits `maxTokens`, else the smallest one. */
export function fitPrompt(build: (level: number) => Prompt, maxTokens: number): Prompt {
  let p = build(0);
  for (let level = 0; level <= MAX_COMPACTION; level++) {
    p = level ? build(level) : p;
    if (estimateTokens(p.system) + estimateTokens(p.prompt) + 32 <= maxTokens) return p;
  }
  return p;
}

function describe(o: PaperOptions) {
  return `${PAPER_TYPES[o.paperType]} at ${ACADEMIC_LEVELS[o.level].toLowerCase()} level, about ${PAPER_LENGTHS[o.length].words.toLocaleString("en-US")} words`;
}

const INTEGRITY = `This is a secondary-research paper that synthesises the published literature provided. Do not invent empirical data, experiments, participants, statistics, quotations or results, and never present the paper as a primary study.`;

function sourceLine(s: KeyedSource, index: CitationIndex, abstractChars: number) {
  const cite = index.get(s.key)?.narrative ?? "";
  const abs = clip(s.abstract, abstractChars);
  return `${s.key} — ${cite}. "${s.title}"${s.venue ? `. ${s.venue}` : ""}${abs ? `\n   Abstract: ${abs}` : "\n   (No abstract available: cite only for what the title clearly supports.)"}`;
}

/** A source as one short line: key, citation and title (no abstract). */
function briefLine(s: KeyedSource, index: CitationIndex, titleChars = 200) {
  return `${s.key} — ${index.get(s.key)?.narrative ?? ""}. "${clip(s.title, titleChars)}"`;
}

/**
 * `compact` (0 to MAX_COMPACTION) shortens the source list: abstracts of 350, 150 or no characters,
 * and at the last level only the first 20 sources (unlisted ones are still assigned to sections).
 */
export function outlinePrompt(o: PaperOptions, sources: KeyedSource[], index: CitationIndex, compact = 0) {
  const abstractChars = [350, 150, 0, 0][compact] ?? 0;
  const listed = compact >= 3 ? sources.slice(0, 20) : sources;
  const system = `You are an expert academic writer and editor. You plan well-structured scholarly papers in APA 7 style. ${INTEGRITY} Respond with a single JSON object only.`;
  const prompt = `Plan a ${describe(o)}.

Topic: ${o.topic}
${o.instructions ? `Author's instructions: ${compact >= 2 ? clip(o.instructions, 600) : o.instructions}\n` : ""}
Verified sources (the ONLY sources the paper may cite):
${listed.map((s) => (abstractChars ? sourceLine(s, index, abstractChars) : briefLine(s, index, compact >= 3 ? 120 : 200))).join("\n")}

Return JSON with this shape:
{
  "title": "A specific, scholarly title in title case",
  "keywords": ["4 to 6 keywords"],
  "sections": [
    { "heading": "Introduction", "purpose": "What this section must accomplish, 1-2 sentences", "sourceKeys": ["S1", "S4"], "targetWords": 350 }
  ]
}

Rules:
- 4 to 7 sections, appropriate for a ${PAPER_TYPES[o.paperType].toLowerCase()}. Do NOT include "Abstract" or "References" sections.
- Start with an introduction and end with a conclusion.
- Assign every source key to at least one section, where it is genuinely relevant.
- targetWords across sections should sum to roughly ${PAPER_LENGTHS[o.length].words}.`;
  return { system, prompt };
}

export function sectionPrompt(args: {
  o: PaperOptions;
  title: string;
  sections: SectionState[];
  i: number;
  sources: KeyedSource[];
  index: CitationIndex;
  /**
   * 0 to MAX_COMPACTION. Higher levels shorten the primary sources' abstracts (1200, 500, 200, none),
   * list fewer other sources (all, 12, none), and drop the previous section's ending and the other
   * sections' purposes. The draft under revision and the sources it must cite are always kept.
   */
  compact?: number;
}) {
  const { o, title, sections, i, sources, index, compact = 0 } = args;
  const sec = sections[i];
  const assigned = new Set([...sec.sourceKeys, ...sec.mustCite]);
  const mustCite = new Set(sec.mustCite);
  const allPrimary = sources.filter((s) => assigned.has(s.key));
  const primary =
    compact >= 3 ? [...allPrimary.filter((s) => mustCite.has(s.key)), ...allPrimary.filter((s) => !mustCite.has(s.key))].slice(0, Math.max(10, mustCite.size)) : allPrimary;
  const others = sources.filter((s) => !assigned.has(s.key)).slice(0, [Infinity, 12, 0, 0][compact] ?? 0);
  const abstractChars = [1200, 500, 200, 0][compact] ?? 0;
  const prev = i > 0 ? sections[i - 1] : undefined;
  const prevTail = prev?.content && compact < 2 ? clip(prev.content.split(/\n\s*\n/).pop(), compact ? 300 : 600) : "";

  const system = `You are an expert academic writer producing one section of a ${describe(o)}. Write in formal academic English, in well-developed paragraphs, following APA 7 conventions. ${INTEGRITY}

CITATION RULES (strict):
- Cite ONLY the sources listed, and ONLY by their key in square brackets.
- Parenthetical citation: "...as recent work shows [S3]." Several sources: "[S3; S7]".
- Narrative citation: put [@S3] where the author names would go, e.g. "[@S3] found that..." (treat it as the author name; use plural verbs when the source has more than one author).
- NEVER type author names, "et al." or years yourself, never cite a key that is not listed, and never invent sources.
- Attribute to a source only claims consistent with its title and abstract.
- Every claim drawn from the literature needs a citation. Do not add a reference list.

FORMAT: Output only the body text of the section — no section heading, no title. Separate paragraphs with a blank line. You may use "### " for at most a few subheadings. No bullet points, no bold, no other markdown.`;

  const feedback: string[] = [];
  if (sec.issues.length) {
    feedback.push(`Your previous draft had citation problems that you must fix:\n${sec.issues.map((x) => `- ${x}`).join("\n")}`);
  }
  if (sec.mustCite.length) {
    feedback.push(`Revise the current draft below so that it also cites ${sec.mustCite.join(", ")} where relevant, integrating each meaningfully. Keep the existing valid citations.`);
  } else if (sec.issues.length && sec.content) {
    feedback.push(`Revise the current draft below to fix only those problems. Keep the rest of the text and its valid citations.`);
  }
  if ((sec.mustCite.length || sec.issues.length) && sec.content) feedback.push(`CURRENT DRAFT:\n${sec.content}`);

  const prompt = `Paper title: ${title}
Topic: ${o.topic}
${o.instructions ? `Author's instructions: ${compact >= 2 ? clip(o.instructions, 600) : o.instructions}\n` : ""}
Paper outline:
${sections.map((s, j) => `${j + 1}. ${s.heading}${s.purpose && (compact < 2 || j === i) ? ` — ${clip(s.purpose, 200)}` : ""}${j === i ? "   <-- WRITE THIS SECTION" : ""}`).join("\n")}
(The other sections are written from this same outline: cover only this section's purpose and don't repeat what the others cover.)

Section to write: "${sec.heading}"
Purpose: ${sec.purpose}
Length: about ${sec.targetWords} words.
${prevTail ? `\nThe previous section ended with:\n"${prevTail}"\nContinue the paper smoothly without repeating it.\n` : ""}
Primary sources for this section (cite these):
${primary.map((s) => (abstractChars ? sourceLine(s, index, abstractChars) : briefLine(s, index))).join("\n") || "(none assigned — cite from the other sources where relevant)"}

Other sources you may also cite if relevant:
${others.map((s) => `${s.key} — ${index.get(s.key)?.narrative ?? ""}. "${s.title}"`).join("\n") || "(none)"}
${feedback.length ? `\n${feedback.join("\n\n")}\n` : ""}
Write the "${sec.heading}" section now.`;

  return { system, prompt };
}

/** Shorten a "## Heading" body to about `n` characters by giving each section an equal share. */
function squeeze(body: string, n: number) {
  if (body.length <= n) return body;
  const parts = body.split(/\n+(?=## )/);
  const share = Math.max(200, Math.floor(n / parts.length));
  return parts.map((p) => clip(p, share)).join("\n\n");
}

/**
 * `compact` (0 to MAX_COMPACTION) shows less of the body: the first 14,000 characters, then about
 * 9,000, 6,000 or 3,500 characters with an equal share for every section.
 */
export function abstractPrompt(o: PaperOptions, title: string, bodyText: string, compact = 0) {
  const system = `You are an expert academic writer. You write concise APA 7 abstracts. Respond with a single JSON object only.`;
  const prompt = `Write the abstract for this ${describe(o)}.

Title: ${title}

Paper body:
${compact ? squeeze(bodyText, [14_000, 9_000, 6_000, 3_500][compact] ?? 3_500) : clip(bodyText, 14_000)}

Return JSON: { "abstract": "one paragraph, 150-250 words, no citations", "keywords": ["4 to 6 keywords"] }
The abstract must summarise only what the paper actually says. Do not include citations, author names or new claims.`;
  return { system, prompt };
}

export function topicPrompt(input: { discipline: string; interests?: string; level: string; count: number; exclude?: string[] }) {
  const system = `You are an experienced academic advisor who suggests focused, researchable paper topics that are well supported by published scholarly literature. Respond with a single JSON object only.`;
  const exclude = (input.exclude ?? []).slice(0, 60);
  const prompt = `Suggest ${input.count} distinct paper topics, each a different angle on the subject below.

Subject (a topic, discipline or course): ${input.discipline}
${input.interests ? `Student interests or angle: ${input.interests}\n` : ""}Academic level: ${input.level}
${exclude.length ? `\nThese topics were already suggested. Do NOT repeat them or offer close variants:\n${exclude.map((t) => `- ${t}`).join("\n")}\n` : ""}

Return JSON:
{ "topics": [ { "title": "specific topic phrased as a paper title or research question", "description": "1-2 sentences on the angle and why it is researchable", "searchQuery": "3-6 keyword search query for scholarly databases", "paperType": "research-paper | literature-review | argumentative-essay | report" } ] }

Prefer topics with an active literature from the last 10 years. Make them specific (not "AI in healthcare" but a concrete angle) and varied.`;
  return { system, prompt };
}
