import "server-only";
import type { UpdateQuery } from "mongoose";
import { z } from "zod";
import { env } from "@/lib/env";
import { completeJson, complete, parallelCallsFor, resolveProvider } from "@/lib/llm";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { annotate, currentRecorder, Recorder, summarize, summarizeTokens, timed, withRecorder } from "@/lib/perf/timing";
import { buildCitationIndex } from "@/lib/scholarly/apa";
import { aggregateSources, cacheSources } from "@/lib/scholarly/aggregator";
import { keywordQuery, titleKey } from "@/lib/scholarly/normalize";
import type { KeyedSource, VerifiedSource } from "@/lib/scholarly/types";
import { resolveUserReferences } from "@/lib/scholarly/userRefs";
import { checkCitations, renderCitations, repairCitations, stripInvalidCitations, stripMarkers, type CitationIndex } from "./citations";
import { abstractPrompt, fitPrompt, outlinePrompt, sectionPrompt } from "./prompts";
import { PAPER_LENGTHS, type LogEntry, type SectionState, type ValidationReport } from "./types";

/** Errors that retrying won't fix (bad config, no sources): fail the job immediately. */
export class FatalJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalJobError";
  }
}

const MIN_SOURCES = 3;
/**
 * LLM rewrites per section, for citation problems and reference coverage together. Problems that
 * can be fixed without the model are repaired deterministically first (see repairCitations); what
 * a rewrite can't fix is stripped, and references still uncited are pruned from the list.
 */
const MAX_REWRITES = 1;
const rewritesOf = (s: SectionState) => s.rewrites ?? 0;

type Lean = Omit<PaperRecord, "save">;

export function citationIndexFor(sources: KeyedSource[]): CitationIndex {
  return buildCitationIndex(sources);
}

async function save(p: Lean, set: Partial<PaperRecord> & Record<string, unknown>, log?: Omit<LogEntry, "at">) {
  const update: UpdateQuery<PaperRecord> = { $set: set };
  const push: Record<string, unknown> = {};
  if (log) push.log = { $each: [{ ...log, at: new Date().toISOString() }], $slice: -200 };
  // Timing spans travel with the step's own write, so instrumentation adds no extra round trips.
  const timings = currentRecorder()?.drain() ?? [];
  if (timings.length) push.timings = { $each: timings, $slice: -1000 };
  if (Object.keys(push).length) update.$push = push;
  const at = Date.now();
  const t0 = performance.now();
  await Paper.updateOne({ _id: p._id }, update);
  currentRecorder()?.add({ stage: "db", label: "paper update", ms: Math.round(performance.now() - t0), at });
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

  const [agg, user] = await Promise.all([
    aggregateSources(query, { count: o.sourceCount }),
    timed("userRefs", "pasted references", async () => {
      const r = await resolveUserReferences(o.userReferences);
      annotate(`${r.sources.length} resolved`);
      return r;
    }),
  ]);
  let found = agg.sources;
  const warnings = [...agg.warnings];
  const cacheWrites = [agg.cached];

  // A long auto-derived query can be too narrow; broaden once if we came up short.
  if (found.length < Math.ceil(o.sourceCount / 2) && !o.searchQuery) {
    const broader = keywordQuery(o.topic, 4);
    if (broader !== query) {
      const more = await aggregateSources(broader, { count: o.sourceCount });
      cacheWrites.push(more.cached);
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

  const sources: KeyedSource[] = combined.map((s, i) => ({ ...s, key: `S${i + 1}` }));
  const nUser = sources.filter((s) => s.origin === "user").length;
  // Cache writes run alongside the step's own save instead of before it.
  await Promise.all([
    ...cacheWrites,
    timed("cache", "cache user references", () => cacheSources(user.sources.filter((s) => s.doi && s.verifiedVia !== "user")).catch(() => {})),
    save(
      p,
      { sources, stage: "outline", progress: 12, message: "Sources verified. Planning the outline…", warnings: [...warnings, ...user.warnings] },
      { level: "info", message: `Verified ${sources.length} sources (${nUser} from your references${agg.fromCache ? ", search served from cache" : ""}).` },
    ),
  ]);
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
  const fit = (max: number) => fitPrompt((level) => outlinePrompt(p.options, p.sources, index, level), max);
  const outline = await timed("outline", "outline", () =>
    completeJson({ provider, task: "paper", system, prompt, fit, temperature: 0.5, maxTokens: 2500 }, (v) => OutlineSchema.parse(v)),
  );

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
// Step 3: sections, written in parallel waves and validated as they are written

/**
 * The sections to write in this step: up to `size` pending ones, in outline order (see stepSection).
 * Sections only depend on the shared outline and source list, so they can be written at the same
 * time; the final section (the conclusion) waits until every other section is written, so it can
 * pick up where the body ends.
 */
export function nextWave(sections: Pick<SectionState, "status">[], size: number): number[] {
  const pending = sections.map((s, i) => (s.status === "pending" ? i : -1)).filter((i) => i >= 0);
  const last = sections.length - 1;
  const ready = pending.filter((i) => i !== last || pending.length === 1);
  return ready.slice(0, Math.max(1, size));
}

async function stepSection(p: Lean) {
  // MAX_CONCURRENT_LLM_CALLS sections at once on Gemini; one at a time when the calls go to Groq.
  const provider = (p.provider as "groq" | "gemini" | undefined) ?? resolveProvider("paper");
  const wave = nextWave(p.sections, parallelCallsFor(provider, "paper"));
  if (!wave.length) {
    await save(p, { stage: "validate", progress: 82, message: "Checking that every reference is cited…" });
    return;
  }
  // Each section is saved as soon as it is written, so the UI shows it without waiting for the wave.
  const sections = [...p.sections];
  const writing = new Set(wave);
  const results = await Promise.allSettled(
    wave.map((i) =>
      writeSection(p, i, (i2, next) => {
        sections[i2] = next;
        writing.delete(i2);
        return sections;
      }, writing),
    ),
  );
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

async function writeSection(
  p: Lean,
  i: number,
  settle: (i: number, next: SectionState) => SectionState[],
  writing: Set<number>,
) {
  const sec = p.sections[i];
  const provider = (p.provider as "groq" | "gemini" | undefined) ?? resolveProvider("paper");
  const index = citationIndexFor(p.sources);
  const args = { o: p.options, title: p.title ?? p.options.topic, sections: p.sections, i, sources: p.sources, index };
  const { system, prompt } = sectionPrompt(args);
  const fit = (max: number) => fitPrompt((compact) => sectionPrompt({ ...args, compact }), max);
  const kind = sec.mustCite.length ? "coverage revision" : sec.issues.length ? "citation rewrite" : "first draft";
  const raw = (
    await timed("section", `${sec.heading} [${kind}]`, () =>
      complete({ provider, task: "paper", system, prompt, fit, temperature: 0.7, maxTokens: Math.min(8000, Math.round(sec.targetWords * 2.2) + 600) }),
    )
  )
    .replace(/^\s*#{1,3}\s*.*\n/, (line) => (line.toLowerCase().includes(sec.heading.toLowerCase()) ? "" : line)) // drop echoed heading
    .trim();

  const { text, check, repaired } = await timed("citations", `check “${sec.heading}”`, async () => {
    const before = checkCitations(raw, index).invalid.length;
    const text = repairCitations(raw, index);
    const check = checkCitations(text, index);
    return { text, check, repaired: before - check.invalid.length };
  });
  const fixed = repaired > 0 ? ` ${repaired} citation marker(s) repaired automatically.` : "";
  let next: SectionState;
  let log: Omit<LogEntry, "at">;

  if (check.invalid.length && rewritesOf(sec) < MAX_REWRITES) {
    // One rewrite that edits this draft; the prompt shows it with the problems to fix.
    next = { ...sec, content: text, attempts: sec.attempts + 1, rewrites: rewritesOf(sec) + 1, issues: check.invalid.slice(0, 12), mustCite: [], status: "pending" };
    log = { level: "warn", message: `“${sec.heading}”: ${check.invalid.length} citation problem(s) found, revising once.${fixed}` };
  } else {
    const content = check.invalid.length ? stripInvalidCitations(text, index) : text;
    next = { ...sec, content, attempts: 0, issues: [], mustCite: [], status: "done" };
    log = check.invalid.length
      ? { level: "warn", message: `“${sec.heading}”: removed ${check.invalid.length} citation(s) that could not be verified.${fixed}` }
      : { level: "info", message: `“${sec.heading}” written (${check.citedKeys.size} sources cited).${fixed}` };
  }

  const sections = settle(i, next);
  const inFlight = [...writing].map((j) => `“${sections[j].heading}”`);
  const upcoming = sections.find((s) => s.status === "pending");
  const message = inFlight.length ? `Writing ${inFlight.join(" and ")}…` : upcoming ? `Writing “${upcoming.heading}”…` : "Checking that every reference is cited…";
  await save(p, { [`sections.${i}`]: next, progress: sectionsProgress(sections), message }, log);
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
  const { cited } = await timed("citations", "reference coverage check", async () => citedAcross(p, index));
  const uncited = p.sources.map((s) => s.key).filter((k) => !cited.has(k));

  // Group uncited keys by the section that should absorb them.
  const groups = new Map<number, string[]>();
  const bodyIdx = p.sections.map((_, j) => j).filter((j) => p.sections.length <= 2 || (j > 0 && j < p.sections.length - 1));
  for (const key of uncited) {
    const eligible = (js: number[]) => js.filter((j) => rewritesOf(p.sections[j]) < MAX_REWRITES);
    const owners = eligible(p.sections.map((s, j) => (s.sourceKeys.includes(key) ? j : -1)).filter((j) => j >= 0));
    const pool = owners.length ? owners : eligible(bodyIdx);
    if (!pool.length) continue; // exhausted: pruned at finalisation
    const target = pool.sort((a, b) => rewritesOf(p.sections[a]) - rewritesOf(p.sections[b]))[0];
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

  // Every revision is scheduled at once; the next section waves write them in parallel.
  const set: Record<string, unknown> = { stage: "sections" };
  const plan: string[] = [];
  for (const [j, keys] of groups) {
    const sec = p.sections[j];
    set[`sections.${j}`] = { ...sec, status: "pending", mustCite: keys, revisions: sec.revisions + 1, rewrites: rewritesOf(sec) + 1, attempts: 0, issues: [] } satisfies SectionState;
    plan.push(`“${sec.heading}” to cite ${keys.join(", ")}`);
  }
  set.message = `Revising ${plan.join("; ")}…`;
  await save(p, set, { level: "warn", message: `Reference check: ${uncited.length} uncited source(s). Revising ${plan.join("; ")}.` });
}

// ---------------------------------------------------------------------------
// Step 5: abstract

const AbstractSchema = z.object({ abstract: z.string().min(50), keywords: z.array(z.string()).default([]) });

async function stepAbstract(p: Lean) {
  const provider = (p.provider as "groq" | "gemini" | undefined) ?? resolveProvider("paper");
  const index = citationIndexFor(p.sources);
  const body = p.sections.map((s) => `## ${s.heading}\n${renderCitations(s.content, index)}`).join("\n\n");
  const title = p.title ?? p.options.topic;
  const { system, prompt } = abstractPrompt(p.options, title, body);
  const fit = (max: number) => fitPrompt((level) => abstractPrompt(p.options, title, body, level), max);
  const out = await timed("abstract", "abstract", () =>
    completeJson({ provider, task: "paper", system, prompt, fit, temperature: 0.4, maxTokens: 1200 }, (v) => AbstractSchema.parse(v)),
  );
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
  const { cited, invalid, total } = await timed("finalize", "final citation check", async () => citedAcross(p, index));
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

// ---------------------------------------------------------------------------
// Timing: one recorder per paper in this process; spans are persisted with each step's write.

const recorders = new Map<string, Recorder>();

export function recorderFor(id: unknown): Recorder {
  const key = String(id);
  let rec = recorders.get(key);
  if (!rec) recorders.set(key, (rec = new Recorder()));
  return rec;
}

/**
 * Print the paper's timing table and its token use by provider and stage (input and output tokens,
 * calls), and persist any spans not yet written. Called when a paper finishes or fails for good.
 */
export async function reportPaperSummary(p: Pick<Lean, "_id" | "title" | "options" | "startedAt" | "timings">) {
  await reportTimings(p, recorderFor(p._id));
}

async function reportTimings(p: Pick<Lean, "_id" | "title" | "options" | "startedAt" | "timings">, rec: Recorder) {
  const leftover = rec.drain();
  // Workers read the record without its timings (see STEP_FIELDS); fetch them once here.
  const stored =
    p.timings ??
    (await Promise.resolve()
      .then(() => Paper.findById(p._id, { timings: 1 }).lean<Pick<PaperRecord, "timings">>())
      .then((d) => d?.timings ?? [])
      .catch(() => []));
  const entries = [...stored, ...leftover];
  const start = p.startedAt ? new Date(p.startedAt).getTime() : Math.min(...entries.map((e) => e.at));
  const summary = summarize(entries, Date.now() - start);
  const tokens = summarizeTokens(entries);
  console.info(`[timing] paper ${String(p._id)} “${p.title ?? p.options.topic}”
${summary.table}`);
  console.info(`[tokens] paper ${String(p._id)} “${p.title ?? p.options.topic}”: ${tokens.total.calls} LLM calls, ${tokens.total.input.toLocaleString("en-US")} input + ${tokens.total.output.toLocaleString("en-US")} output tokens
${tokens.table}`);
  if (leftover.length) await Paper.updateOne({ _id: p._id }, { $push: { timings: { $each: leftover, $slice: -1000 } } }).catch(() => {});
  recorders.delete(String(p._id));
}

/** Run the next step of the job. Returns true if more work remains. */
export async function runStep(p: Lean): Promise<boolean> {
  const rec = recorderFor(p._id);
  const stage = p.stage;
  const at = Date.now();
  const t0 = performance.now();
  let ok = false;
  try {
    const more = await withRecorder(rec, () => runStage(p));
    ok = true;
    if (!more && stage === "finalize") {
      rec.add({ stage: "step", label: stage, ms: Math.round(performance.now() - t0), at });
      await reportTimings(p, rec);
    }
    return more;
  } finally {
    if (!(ok && stage === "finalize")) rec.add({ stage: "step", label: ok ? stage : `${stage} (failed)`, ms: Math.round(performance.now() - t0), at });
  }
}

async function runStage(p: Lean): Promise<boolean> {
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
