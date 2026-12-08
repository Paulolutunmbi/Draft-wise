import "server-only";
import type { CitationIndex } from "./citations";
import type { KeyedSource } from "@/lib/scholarly/types";
import { ACADEMIC_LEVELS, PAPER_LENGTHS, PAPER_TYPES, type PaperOptions, type SectionState } from "./types";

const clip = (s: string | undefined, n: number) => (!s ? "" : s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

function describe(o: PaperOptions) {
  return `${PAPER_TYPES[o.paperType]} at ${ACADEMIC_LEVELS[o.level].toLowerCase()} level, about ${PAPER_LENGTHS[o.length].words.toLocaleString("en-US")} words`;
}

const INTEGRITY = `This is a secondary-research paper that synthesises the published literature provided. Do not invent empirical data, experiments, participants, statistics, quotations or results, and never present the paper as a primary study.`;

function sourceLine(s: KeyedSource, index: CitationIndex, abstractChars: number) {
  const cite = index.get(s.key)?.narrative ?? "";
  const abs = clip(s.abstract, abstractChars);
  return `${s.key} — ${cite}. "${s.title}"${s.venue ? `. ${s.venue}` : ""}${abs ? `\n   Abstract: ${abs}` : "\n   (No abstract available: cite only for what the title clearly supports.)"}`;
}

export function outlinePrompt(o: PaperOptions, sources: KeyedSource[], index: CitationIndex) {
  const system = `You are an expert academic writer and editor. You plan well-structured scholarly papers in APA 7 style. ${INTEGRITY} Respond with a single JSON object only.`;
  const prompt = `Plan a ${describe(o)}.

Topic: ${o.topic}
${o.instructions ? `Author's instructions: ${o.instructions}\n` : ""}
Verified sources (the ONLY sources the paper may cite):
${sources.map((s) => sourceLine(s, index, 350)).join("\n")}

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
}) {
  const { o, title, sections, i, sources, index } = args;
  const sec = sections[i];
  const assigned = new Set([...sec.sourceKeys, ...sec.mustCite]);
  const primary = sources.filter((s) => assigned.has(s.key));
  const others = sources.filter((s) => !assigned.has(s.key));
  const prev = i > 0 ? sections[i - 1] : undefined;
  const prevTail = prev?.content ? clip(prev.content.split(/\n\s*\n/).pop(), 600) : "";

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
    feedback.push(
      `Revise the current draft below so that it also cites ${sec.mustCite.join(", ")} where relevant, integrating each meaningfully. Keep the existing valid citations.\n\nCURRENT DRAFT:\n${sec.content}`,
    );
  }

  const prompt = `Paper title: ${title}
Topic: ${o.topic}
${o.instructions ? `Author's instructions: ${o.instructions}\n` : ""}
Paper outline:
${sections.map((s, j) => `${j + 1}. ${s.heading}${j === i ? "   <-- WRITE THIS SECTION" : ""}`).join("\n")}

Section to write: "${sec.heading}"
Purpose: ${sec.purpose}
Length: about ${sec.targetWords} words.
${prevTail ? `\nThe previous section ended with:\n"${prevTail}"\nContinue the paper smoothly without repeating it.\n` : ""}
Primary sources for this section (cite these):
${primary.map((s) => sourceLine(s, index, 1200)).join("\n") || "(none assigned — cite from the other sources where relevant)"}

Other sources you may also cite if relevant:
${others.map((s) => `${s.key} — ${index.get(s.key)?.narrative ?? ""}. "${s.title}"`).join("\n") || "(none)"}
${feedback.length ? `\n${feedback.join("\n\n")}\n` : ""}
Write the "${sec.heading}" section now.`;

  return { system, prompt };
}

export function abstractPrompt(o: PaperOptions, title: string, bodyText: string) {
  const system = `You are an expert academic writer. You write concise APA 7 abstracts. Respond with a single JSON object only.`;
  const prompt = `Write the abstract for this ${describe(o)}.

Title: ${title}

Paper body:
${clip(bodyText, 14_000)}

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
