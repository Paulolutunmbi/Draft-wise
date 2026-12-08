import "server-only";
import type { PaperRecord } from "@/lib/models/Paper";
import { sortReferenceEntries } from "@/lib/scholarly/apa";
import { checkCitations, renderCitations, toBlocks } from "./citations";
import { buildFigures, buildTables } from "./exhibits";
import { citationIndexFor } from "./pipeline";
import type { PaperSummary, PaperView } from "./view";

type Lean = Omit<PaperRecord, "save">;

const authorList = (p: Lean["sources"][number]) =>
  p.authors
    .slice(0, 3)
    .map((a) => a.family || a.literal)
    .join(", ") + (p.authors.length > 3 ? " et al." : "");

export function toPaperView(p: Lean): PaperView {
  const done = p.status === "done";
  // Final papers cite only the references that survived validation; a/b letters depend on that set.
  const refSources = done ? p.sources.filter((s) => p.references.includes(s.key)) : p.sources;
  const index = citationIndexFor(refSources);

  const cited = new Set<string>();
  for (const s of p.sections) checkCitations(s.content, index).citedKeys.forEach((k) => cited.add(k));

  return {
    id: String(p._id),
    batchId: p.batchId ? String(p.batchId) : undefined,
    status: p.status,
    stage: p.stage,
    progress: p.progress,
    message: p.message,
    error: p.error,
    options: p.options,
    provider: p.provider,
    title: p.title,
    keywords: p.keywords ?? [],
    abstract: p.abstract,
    sections: (p.sections ?? []).map((s) => ({
      heading: s.heading,
      status: s.status === "done" || (s.revisions > 0 && s.content) ? "done" : "pending",
      blocks: s.content && (s.status === "done" || s.revisions > 0) ? toBlocks(renderCitations(s.content, index)) : [],
    })),
    references: done
      ? sortReferenceEntries([...index.values()]).map((e) => ({ key: e.key, runs: e.reference, plain: e.referencePlain }))
      : [],
    sources: p.sources.map((s) => {
      const e = index.get(s.key) ?? citationIndexFor([s]).get(s.key)!;
      return {
        key: s.key,
        title: s.title,
        authors: authorList(s),
        year: s.year,
        venue: s.venue,
        doi: s.doi,
        url: s.url,
        verifiedVia: s.verifiedVia,
        origin: s.origin,
        cited: cited.has(s.key),
        apa: e.reference,
      };
    }),
    tables: done ? buildTables(refSources, p.sections ?? [], index) : [],
    figures: done ? buildFigures(refSources) : [],
    warnings: p.warnings ?? [],
    validation: p.validation,
    log: (p.log ?? []).slice(-60),
    createdAt: new Date(p.createdAt).toISOString(),
    updatedAt: new Date(p.updatedAt).toISOString(),
  };
}

export function toPaperSummary(
  p: Pick<Lean, "_id" | "title" | "options" | "status" | "progress" | "createdAt"> & Partial<Pick<Lean, "message" | "error" | "batchId">>,
): PaperSummary {
  return {
    id: String(p._id),
    title: p.title,
    topic: p.options.topic,
    paperType: p.options.paperType,
    status: p.status,
    progress: p.progress,
    message: p.message ?? "",
    error: p.error,
    batchId: p.batchId ? String(p.batchId) : undefined,
    createdAt: new Date(p.createdAt).toISOString(),
  };
}
