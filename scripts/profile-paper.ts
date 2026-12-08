/**
 * Generate one real paper end to end and print where the time went.
 *   npx tsx --env-file=.env.local --conditions=react-server scripts/profile-paper.ts ["topic"] [--length=medium] [--sources=10] [--keep] [--out=timings.json]
 *
 * Drives the job the way the app's progress stream does: repeated worker invocations (each with a
 * time budget) separated by the stream's poll interval. The search cache for the query is cleared
 * first so the source search is measured cold. The paper is deleted afterwards unless --keep.
 *
 * --direct: run the steps in this process without taking a generation slot (so a batch already
 * running in the app is not blocked). The paper stays "queued" with a long lease, so the app never
 * picks it up; steps and failure back-off mirror lib/paper/runner.ts.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectDb } from "@/lib/db";
import { Paper, type PaperRecord } from "@/lib/models/Paper";
import { SearchCache } from "@/lib/models/Source";
import { summarize, summarizeTokens, type TimingEntry } from "@/lib/perf/timing";
import { recorderFor, runStep } from "@/lib/paper/pipeline";
import * as runner from "@/lib/paper/runner";
import { toPaperView } from "@/lib/paper/serialize";
import type { PaperLength } from "@/lib/paper/types";
import { keywordQuery } from "@/lib/scholarly/normalize";

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const topic = args.find((a) => !a.startsWith("--")) ?? "The impact of social media use on adolescent mental health";
const length = (flag("length") ?? "medium") as PaperLength;
const sourceCount = Number(flag("sources") ?? 10);
const keep = args.includes("--keep");
const out = flag("out");
const reuse = flag("paper");
const direct = args.includes("--direct");

/** The stream route gives each worker ~40 s and polls every 1.2 s. */
const WORKER_BUDGET_MS = 40_000;
const POLL_MS = 1_200;

/** PDF/DOCX builds run in a child process: react-pdf cannot render under the react-server condition. */
function timeExports(view: unknown): TimingEntry[] {
  const file = join(mkdtempSync(join(tmpdir(), "draftwise-")), "view.json");
  writeFileSync(file, JSON.stringify(view));
  const at = Date.now();
  const raw = execFileSync(process.execPath, [require.resolve("tsx/cli"), "scripts/profile-export.ts", file], { encoding: "utf8" });
  const rows = JSON.parse(raw.trim().split(/\r?\n/).pop()!) as { label: string; ms: number; kb: number }[];
  return rows.map((r) => ({ stage: "export", label: r.label, ms: r.ms, at, note: `${r.kb} KB` }));
}

/** Print the table for a paper that already finished (e.g. after a crash), and delete it unless --keep. */
async function report(id: string) {
  await connectDb();
  const paper = (await Paper.findById(id).lean<PaperRecord>())!;
  const exports = paper.status === "done" ? timeExports(toPaperView(paper)) : [];
  const totalMs = new Date(paper.updatedAt).getTime() - new Date(paper.startedAt ?? paper.createdAt).getTime();
  const entries = [...(paper.timings ?? []), ...exports];
  console.log("\n" + summarize(entries, totalMs + exports.reduce((a, e) => a + e.ms, 0)).table + "\n");
  console.log(summarizeTokens(entries).table + "\n");
  if (out) writeFileSync(out, JSON.stringify({ topic: paper.options.topic, totalMs, status: paper.status, entries, validation: paper.validation }, null, 2));
  if (!keep) await Paper.deleteOne({ _id: id });
  process.exit(0);
}

async function main() {
  if (reuse) return report(reuse);
  await connectDb();
  const query = keywordQuery(topic);
  await SearchCache.deleteMany({ query: { $in: [query, keywordQuery(topic, 4)] } });

  const doc = await Paper.create({
    options: { topic, paperType: "research-paper", level: "undergraduate", length, sourceCount },
    status: "queued",
    stage: "sources",
    ...(direct ? { lockedUntil: new Date(Date.now() + 6 * 3600_000), startedAt: new Date(), message: "Profiling run" } : {}),
  });
  const id = String(doc._id);
  console.log(`paper ${id}: "${topic}" (${length}, ${sourceCount} sources)`);

  const t0 = Date.now();
  let last = "";
  let failures = 0;
  for (;;) {
    if (direct) {
      // Read the record the way the runner does (older versions read all of it).
      const stepFields = (runner as { STEP_FIELDS?: Record<string, 0> }).STEP_FIELDS;
      const cur = (await Paper.findById(id, stepFields).lean<PaperRecord>())!;
      try {
        await runStep(cur);
        failures = 0;
      } catch (err) {
        failures++;
        const message = (err as Error).message;
        console.warn(`step failed (${failures}): ${message.slice(0, 200)}`);
        if (failures >= 4 || (err as Error).name === "FatalJobError" || (err as Error).name === "ConfigError") {
          await Paper.updateOne({ _id: id }, { $set: { status: "failed", error: message } });
        } else {
          const cooldownMs = Math.min(60_000, 5_000 * 2 ** failures);
          recorderFor(id).add({ stage: "cooldown", label: "back-off after failed step", ms: cooldownMs, at: Date.now(), note: message.slice(0, 80) });
          await new Promise((r) => setTimeout(r, cooldownMs));
        }
      }
    } else {
      await runner.processJob(id, WORKER_BUDGET_MS);
    }
    const p = await Paper.findById(id).lean<PaperRecord>();
    if (!p) throw new Error("paper vanished");
    const line = `${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s  ${p.stage.padEnd(9)} ${p.message}`;
    if (line !== last) console.log((last = line));
    if (p.status === "done" || p.status === "failed") break;
    if (!direct) await new Promise((r) => setTimeout(r, POLL_MS));
  }

  const paper = (await Paper.findById(id).lean<PaperRecord>())!;
  const totalMs = Date.now() - t0;
  if (paper.status === "failed") console.error(`FAILED: ${paper.error}`);

  const exports: TimingEntry[] = [];
  if (paper.status === "done") exports.push(...timeExports(toPaperView(paper)));

  const entries = [...(paper.timings ?? []), ...exports];
  const summary = summarize(entries, totalMs + exports.reduce((a, e) => a + e.ms, 0));
  console.log(`\n${summary.table}\n`);
  const words = paper.sections.reduce((a, s) => a + s.content.split(/\s+/).filter(Boolean).length, 0);
  console.log(
    `status=${paper.status} sections=${paper.sections.length} words≈${words} sources=${paper.sources.length} references=${paper.references.length} validation.ok=${paper.validation?.ok} invalid=${paper.validation?.invalidCitations.length ?? "?"} pruned=${paper.validation?.prunedKeys.length ?? "?"}`,
  );

  if (out) {
    writeFileSync(out, JSON.stringify({ topic, length, sourceCount, totalMs, status: paper.status, entries, log: paper.log, validation: paper.validation }, null, 2));
    console.log(`timings written: ${out}`);
  }
  if (!keep) await Paper.deleteOne({ _id: id });
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
