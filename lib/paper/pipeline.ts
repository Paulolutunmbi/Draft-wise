import "server-only";
import type { UpdateQuery } from "mongoose";
import { z } from "zod";
import { env } from "@/lib/env";
import { completeJson, complete, resolveProvider } from "@/lib/llm";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { buildCitationIndex } from "@/lib/scholarly/apa";
import { aggregateSources, cacheSources } from "@/lib/scholarly/aggregator";
import { keywordQuery, titleKey } from "@/lib/scholarly/normalize";
import type { KeyedSource, VerifiedSource } from "@/lib/scholarly/types";
import { resolveUserReferences } from "@/lib/scholarly/userRefs";
import { checkCitations, renderCitations, stripInvalidCitations, stripMarkers, type CitationIndex } from "./citations";
import { abstractPrompt, outlinePrompt, sectionPrompt } from "./prompts";
import { PAPER_LENGTHS, type LogEntry, type SectionState, type ValidationReport } from "./types";

/** Errors that retrying won't fix (bad config, no sources): fail the job immediately. */
export class FatalJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalJobError";
  }
}

const MIN_SOURCES = 3;
/** Writing attempts per section when citations fail validation. */
const MAX_SECTION_ATTEMPTS = 3;
/** Regenerations per section triggered by uncited references. */
const MAX_COVERAGE_REVISIONS = 2;

type Lean = Omit<PaperRecord, "save">;

export function citationIndexFor(sources: KeyedSource[]): CitationIndex {
  return buildCitationIndex(sources);
}

async function save(p: Lean, set: Partial<PaperRecord> & Record<string, unknown>, log?: Omit<LogEntry, "at">) {
  const update: UpdateQuery<PaperRecord> = { $set: set };
  if (log) update.$push = { log: { $each: [{ ...log, at: new Date().toISOString() }], $slice: -200 } };
  await Paper.updateOne({ _id: p._id }, update);
}

function sectionsProgress(sections: SectionState[]) {
  const done = sections.filter((s) => s.status === "done").length;
  return Math.round(20 + 62 * (sections.length ? done / sections.length : 0));
}

// ---------------------------------------------------------------------------
// Step 1: sources

async function stepSources(p: Lean) {
  const o = p.options;
  const query = o.searchQuery?.trim() || keywordQuery(o.topic);
  await save(p, { message: `Searching OpenAlex${env.semanticScholarKey ? " and Semantic Scholar" : ""} for "${query}"…`, progress: 3 });

  const [agg, user] = await Promise.all([aggregateSources(query, { count: o.sourceCount }), resolveUserReferences(o.userReferences)]);
  let found = agg.sources;
  const warnings = [...agg.warnings];

  // A long auto-derived query can be too narrow; broaden once if we came up short.
  if (found.length < Math.ceil(o.sourceCount / 2) && !o.searchQuery) {
    const broader = keywordQuery(o.topic, 4);
    if (broader !== query) {
      const more = await aggregateSources(broader, { count: o.sourceCount });
      const have = new Set(found.map((s) => s.doi));
      found = [...found, ...more.sources.filter((s) => !have.has(s.doi))].slice(0, o.sourceCount);
      warnings.push(`Search was broadened to "${broader}".`);
    }
  }

  // User references first, then search results; skip duplicates.
  const combined: VerifiedSource[] = [];
  const seen = new Set<string>();
  for (const s of [...user.sources, ...found]) {
    const ids = [s.doi, titleKey(s.title)].filter(Boolean) as string[];
    if (ids.some((id) => seen.has(id))) continue;
    ids.forEach((id) => seen.add(id));
    combined.push(s);
  }
  if (combined.length < MIN_SOURCES) {
    throw new FatalJobError(
      `Only ${combined.length} verified source(s) were found for this topic. Try a broader topic or paste references you want cited.`,
    );
  }

  await cacheSources(user.sources.filter((s) => s.doi && s.verifiedVia !== "user")).catch(() => {});
  const sources: KeyedSource[] = combined.map((s, i) => ({ ...s, key: `S${i + 1}` }));
  const nUser = sources.filter((s) => s.origin === "user").length;
  await save(
    p,
    { sources, stage: "outline", progress: 12, message: "Sources verified. Planning the outline…", warnings: [...warnings, ...user.warnings] },
    { level: "info", message: `Verified ${sources.length} sources (${nUser} from your references${agg.fromCache ? ", search served from cache" : ""}).` },
  );
}

// ---------------------------------------------------------------------------
// Step 2: outline

const OutlineSchema = z.object({
  title: z.string().min(5),
  keywords: z.array(z.string()).default([]),
  sections: z
    .array(
      z.object({
        heading: z.string().min(2),
        purpose: z.string().default(""),
        sourceKeys: z.array(z.string()).default([]),
        targetWords: z.coerce.number().default(400),
      }),
    )
    .min(3)
    .max(9),
});

async function stepOutline(p: Lean) {
  const provider = resolveProvider("paper");
  const index = citationIndexFor(p.sources);
  const valid = new Set(p.sources.map((s) => s.key));
  const { system, prompt } = outlinePrompt(p.options, p.sources, index);
  const outline = await completeJson({ provider, task: "paper", system, prompt, temperature: 0.5, maxTokens: 2500 }, (v) => OutlineSchema.parse(v));

  const secs = outline.sections.filter((s) => !/^(abstract|references?|bibliography)$/i.test(s.heading.trim()));
  // Keep only real keys; make sure every source is assigned somewhere (body sections first).
  secs.forEach((s) => (s.sourceKeys = [...new Set(s.sourceKeys.map((k) => k.trim().toUpperCase()).filter((k) => valid.has(k)))]));
  const assigned = new Set(secs.flatMap((s) => s.sourceKeys));
  const body = secs.length > 2 ? secs.slice(1, -1) : secs;
  [...valid].filter((k) => !assigned.has(k)).forEach((k, i) => body[i % body.length].sourceKeys.push(k));

  // Scale section lengths to the requested total.
  const total = PAPER_LENGTHS[p.options.length].words;
  const sum = secs.reduce((a, s) => a + Math.max(100, s.targetWords), 0);
  const sections: SectionState[] = secs.map((s) => ({
    heading: s.heading.replace(/^\d+(\.\d+)*\.?\s+/, "").trim(),
    purpose: s.purpose,
    sourceKeys: s.sourceKeys,
    targetWords: Math.max(120, Math.round((Math.max(100, s.targetWords) / sum) * total / 10) * 10),
    content: "",
    status: "pending",
    attempts: 0,
    revisions: 0,
    issues: [],
    mustCite: [],
  }));

  await save(
    p,
    { provider, title: outline.title.trim(), keywords: outline.keywords.slice(0, 6), sections, stage: "sections", progress: 20, message: `Writing “${sections[0].heading}”…` },
    { level: "info", message: `Outline ready: ${sections.map((s) => s.heading).join(" · ")}` },
  );
}

// ---------------------------------------------------------------------------
// Step 3: sections (one per step), validated as they are written

async function stepSection(p: Lean) {
  const i = p.sections.findIndex((s) => s.status === "pending");
  if (i === -1) {
    await save(p, { stage: "validate", progress: 82, message: "Checking that every reference is cited…" });
    return;
  }
  const sec = p.sections[i];
  const provider = (p.provider as "groq" | "gemini" | undefined) ?? resolveProvider("paper");
  const index = citationIndexFor(p.sources);
  const { system, prompt } = sectionPrompt({ o: p.options, title: p.title ?? p.options.topic, sections: p.sections, i, sources: p.sources, index });
  const text = (await complete({ provider, task: "paper", system, prompt, temperature: 0.7, maxTokens: Math.min(8000, Math.round(sec.targetWords * 2.2) + 600) }))
    .replace(/^\s*#{1,3}\s*.*\n/, (line) => (line.toLowerCase().includes(sec.heading.toLowerCase()) ? "" : line)) // drop echoed heading
    .trim();

  const check = checkCitations(text, index);
  const attempts = sec.attempts + 1;
  let next: SectionState;
  let log: Omit<LogEntry, "at">;

  if (check.invalid.length && attempts < MAX_SECTION_ATTEMPTS) {
    next = { ...sec, content: sec.mustCite.length ? sec.content : text, attempts, issues: check.invalid.slice(0, 12), status: "pending" };
    log = { level: "warn", message: `“${sec.heading}”: ${check.invalid.length} citation problem(s) found, regenerating (attempt ${attempts + 1}).` };
  } else {
    const content = check.invalid.length ? stripInvalidCitations(text, index) : text;
    next = { ...sec, content, attempts: 0, issues: [], mustCite: [], status: "done" };
    log = check.invalid.length
      ? { level: "warn", message: `“${sec.heading}”: removed ${check.invalid.length} citation(s) that could not be verified after ${attempts} attempts.` }
      : { level: "info", message: `“${sec.heading}” written (${check.citedKeys.size} sources cited).` };
  }

  const sections = p.sections.map((s, j) => (j === i ? next : s));
  const upcoming = sections.find((s) => s.status === "pending");
  await save(
    p,
    { [`sections.${i}`]: next, progress: sectionsProgress(sections), message: upcoming ? `Writing “${upcoming.heading}”…` : "Checking that every reference is cited…" },
    log,
  );
}

// ---------------------------------------------------------------------------
// Step 4: reference coverage — every reference must be cited at least once

function citedAcross(p: Lean, index: CitationIndex) {
  const cited = new Set<string>();
  const invalid: string[] = [];
  let total = 0;
  for (const s of p.sections) {
    const c = checkCitations(s.content, index);
    c.citedKeys.forEach((k) => cited.add(k));
    invalid.push(...c.invalid.map((x) => `${s.heading}: ${x}`));
    total += c.total;
  }
  return { cited, invalid, total };
}

async function stepValidate(p: Lean) {
  const index = citationIndexFor(p.sources);
  const { cited } = citedAcross(p, index);
  const uncited = p.sources.map((s) => s.key).filter((k) => !cited.has(k));

  // Group uncited keys by the section that should absorb them.
  const groups = new Map<number, string[]>();
  const bodyIdx = p.sections.map((_, j) => j).filter((j) => p.sections.length <= 2 || (j > 0 && j < p.sections.length - 1));
  for (const key of uncited) {
    const eligible = (js: number[]) => js.filter((j) => p.sections[j].revisions < MAX_COVERAGE_REVISIONS);
    const owners = eligible(p.sections.map((s, j) => (s.sourceKeys.includes(key) ? j : -1)).filter((j) => j >= 0));
    const pool = owners.length ? owners : eligible(bodyIdx);
    if (!pool.length) continue; // exhausted: pruned at finalisation
    const target = pool.sort((a, b) => p.sections[a].revisions - p.sections[b].revisions)[0];
    groups.set(target, [...(groups.get(target) ?? []), key]);
  }

  if (!groups.size) {
    await save(
      p,
      { stage: "abstract", progress: 86, message: "Writing the abstract…" },
      { level: uncited.length ? "warn" : "info", message: uncited.length ? `${uncited.length} reference(s) still uncited after revisions; they will be removed from the reference list.` : "All references are cited at least once." },
    );
    return;
  }

  const [j, keys] = [...groups.entries()][0];
  const sec = p.sections[j];
  const next: SectionState = { ...sec, status: "pending", mustCite: keys, revisions: sec.revisions + 1, attempts: 0, issues: [] };
  await save(
    p,
    { [`sections.${j}`]: next, stage: "sections", message: `Revising “${sec.heading}” to cite ${keys.join(", ")}…` },
    { level: "warn", message: `Reference check: ${uncited.length} uncited source(s). Regenerating “${sec.heading}” to cite ${keys.join(", ")}.` },
  );
}

// ---------------------------------------------------------------------------
// Step 5: abstract

const AbstractSchema = z.object({ abstract: z.string().min(50), keywords: z.array(z.string()).default([]) });

async function stepAbstract(p: Lean) {
  const provider = (p.provider as "groq" | "gemini" | undefined) ?? resolveProvider("paper");
  const index = citationIndexFor(p.sources);
  const body = p.sections.map((s) => `## ${s.heading}\n${renderCitations(s.content, index)}`).join("\n\n");
  const { system, prompt } = abstractPrompt(p.options, p.title ?? p.options.topic, body);
  const out = await completeJson({ provider, task: "paper", system, prompt, temperature: 0.4, maxTokens: 1200 }, (v) => AbstractSchema.parse(v));
  const abstract = stripInvalidCitations(stripMarkers(out.abstract.trim()), new Map());
  await save(
    p,
    { abstract, keywords: out.keywords.length ? out.keywords.slice(0, 6) : p.keywords, stage: "finalize", progress: 94, message: "Final citation check…" },
    { level: "info", message: "Abstract written." },
  );
}

// ---------------------------------------------------------------------------
// Step 6: final validation and reference list

async function stepFinalize(p: Lean) {
  const index = citationIndexFor(p.sources);
  const { cited, invalid, total } = citedAcross(p, index);
  const references = p.sources.map((s) => s.key).filter((k) => cited.has(k));
  const pruned = p.sources.map((s) => s.key).filter((k) => !cited.has(k));

  const validation: ValidationReport = {
    ok: invalid.length === 0 && pruned.length === 0,
    totalCitations: total,
    invalidCitations: invalid,
    uncitedKeys: pruned,
    prunedKeys: pruned,
    regeneratedSections: p.sections.filter((s) => s.revisions > 0).map((s) => s.heading),
    checkedAt: new Date().toISOString(),
  };
  const warnings = [...p.warnings];
  if (pruned.length) {
    const titles = pruned.map((k) => p.sources.find((s) => s.key === k)?.title).filter(Boolean);
    warnings.push(`Removed ${pruned.length} uncited source(s) from the reference list: ${titles.map((t) => `“${t}”`).join("; ")}`);
  }

  await save(
    p,
    { references, validation, warnings, stage: "done", status: "done", progress: 100, message: "Paper ready", lockedUntil: null },
    { level: "info", message: `Done: ${references.length} references, ${total} in-text citations, all verified.` },
  );
}

/** Run the next step of the job. Returns true if more work remains. */
export async function runStep(p: Lean): Promise<boolean> {
  switch (p.stage) {
    case "sources":
      await stepSources(p);
      return true;
    case "outline":
      await stepOutline(p);
      return true;
    case "sections":
      await stepSection(p);
      return true;
    case "validate":
      await stepValidate(p);
      return true;
    case "abstract":
      await stepAbstract(p);
      return true;
    case "finalize":
      await stepFinalize(p);
      return false;
    default:
      return false;
  }
}
