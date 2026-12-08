/**
 * Per-paper timing instrumentation. Observability only: nothing here changes what the pipeline does.
 *
 * A Recorder collects spans for one paper. `timed()` measures an async block; any retry or
 * rate-limit sleep inside it (reported by fetchWithRetry via `recordWait`) is charged to that span
 * through AsyncLocalStorage, so concurrent work is attributed correctly without threading a
 * context argument through every call. Entries are persisted on the paper (steps can run in
 * different worker invocations) and summarised when the paper finishes.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type TimingStage =
  | "search" // one provider's search request
  | "verify" // DOI verification against Crossref / doi.org
  | "userRefs" // resolving pasted references
  | "cache" // MongoDB search-cache read/write
  | "outline"
  | "section" // one section LLM call (attempt or coverage revision)
  | "citations" // citation validation (local)
  | "abstract"
  | "finalize"
  | "db" // pipeline record writes
  | "step" // wall time of a whole pipeline step
  | "export" // PDF / DOCX build
  | "cooldown" // runner back-off after a failed step
  | "llm"; // an LLM call made outside any other span

/** Tokens one LLM call used, as the provider reported them. */
export interface TokenUsage {
  provider: string;
  model: string;
  /** Prompt tokens. */
  input: number;
  /** Answer tokens, hidden reasoning/thinking included. */
  output: number;
}

export interface TimingEntry {
  stage: TimingStage;
  label: string;
  /** Wall time of the span. */
  ms: number;
  /** Time inside the span spent sleeping before retries (5xx, network errors). */
  retryMs?: number;
  /** Time inside the span spent waiting on 429 / Retry-After. */
  rateLimitMs?: number;
  /** Retries performed inside the span. */
  retries?: number;
  /** Free-form notes: provider used, fallbacks, counts. */
  note?: string;
  /** Tokens used by the LLM calls inside the span (one item per call, fallbacks included). */
  tokens?: TokenUsage[];
  /** Epoch ms when the span started. */
  at: number;
}

interface Span {
  entry: TimingEntry;
}

export class Recorder {
  readonly entries: TimingEntry[] = [];
  private flushed = 0;

  add(entry: TimingEntry) {
    this.entries.push(entry);
  }

  /** Entries not yet handed out by drain(), for persisting incrementally. */
  drain(): TimingEntry[] {
    const out = this.entries.slice(this.flushed);
    this.flushed = this.entries.length;
    return out;
  }
}

const als = new AsyncLocalStorage<{ rec: Recorder; span?: Span }>();

/** Run `fn` with `rec` collecting every span and wait recorded inside it. */
export function withRecorder<T>(rec: Recorder, fn: () => Promise<T>): Promise<T> {
  return als.run({ rec }, fn);
}

export function currentRecorder(): Recorder | undefined {
  return als.getStore()?.rec;
}

/** Measure `fn` as one span. Without an active recorder it just runs `fn`. */
export async function timed<T>(stage: TimingStage, label: string, fn: () => Promise<T>, note?: string): Promise<T> {
  const store = als.getStore();
  if (!store) return fn();
  const entry: TimingEntry = { stage, label, ms: 0, at: Date.now(), ...(note ? { note } : {}) };
  const t0 = performance.now();
  try {
    return await als.run({ rec: store.rec, span: { entry } }, fn);
  } finally {
    entry.ms = Math.round(performance.now() - t0);
    store.rec.add(entry);
  }
}

/** Add a note to the innermost running span (e.g. which provider actually answered). */
export function annotate(note: string) {
  const span = als.getStore()?.span;
  if (!span) return;
  span.entry.note = span.entry.note ? `${span.entry.note}; ${note}` : note;
}

/** Charge one LLM call's tokens to the innermost running span (its stage), or to an "llm" entry. */
export function recordTokens(usage: TokenUsage) {
  const store = als.getStore();
  if (!store) return;
  if (store.span) (store.span.entry.tokens ??= []).push(usage);
  else store.rec.add({ stage: "llm", label: `${usage.provider} call`, ms: 0, at: Date.now(), tokens: [usage] });
}

/** Called by fetchWithRetry before each sleep. */
export function recordWait(kind: "retry" | "rateLimit", ms: number) {
  const span = als.getStore()?.span;
  if (!span) return;
  const e = span.entry;
  e.retries = (e.retries ?? 0) + 1;
  if (kind === "rateLimit") e.rateLimitMs = (e.rateLimitMs ?? 0) + ms;
  else e.retryMs = (e.retryMs ?? 0) + ms;
}

// ---------------------------------------------------------------------------
// Summary

const fmt = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);

export interface TimingSummary {
  rows: { stage: string; label: string; ms: number; waitMs: number; retries: number; note: string }[];
  totalMs: number;
  /** Retry + rate-limit sleeps, plus runner cool-downs. */
  waitMs: number;
  byStage: Record<string, number>;
  table: string;
}

/**
 * Build the summary table. `totalMs` is the paper's wall time (start → done), which also covers
 * gaps between worker invocations that no span measures.
 */
export function summarize(entries: TimingEntry[], totalMs: number): TimingSummary {
  const rows = entries
    .filter((e) => e.stage !== "step")
    .sort((a, b) => a.at - b.at)
    .map((e) => ({
      stage: e.stage,
      label: e.label,
      ms: e.ms,
      waitMs: (e.retryMs ?? 0) + (e.rateLimitMs ?? 0) + (e.stage === "cooldown" ? e.ms : 0),
      retries: e.retries ?? 0,
      note: e.note ?? "",
    }));
  const byStage: Record<string, number> = {};
  for (const e of entries) if (e.stage !== "step") byStage[e.stage] = (byStage[e.stage] ?? 0) + e.ms;
  const stepMs = entries.filter((e) => e.stage === "step").reduce((a, e) => a + e.ms, 0);
  const waitMs = rows.reduce((a, r) => a + r.waitMs, 0);

  const head = ["stage", "item", "time", "wait", "retries", "note"];
  const body = rows.map((r) => [r.stage, r.label.slice(0, 48), fmt(r.ms), r.waitMs ? fmt(r.waitMs) : "", r.retries ? String(r.retries) : "", r.note.slice(0, 70)]);
  const stageRows = Object.entries(byStage)
    .sort((a, b) => b[1] - a[1])
    .map(([s, ms]) => [`Σ ${s}`, "", fmt(ms), "", "", totalMs ? `${Math.round((ms / totalMs) * 100)}% of total` : ""]);
  const tail = [
    ["Σ steps", "all pipeline steps (wall)", fmt(stepMs), "", "", ""],
    ["idle", "between worker invocations", fmt(Math.max(0, totalMs - stepMs)), "", "", ""],
    ["TOTAL", "start → done", fmt(totalMs), fmt(waitMs), "", `${totalMs ? Math.round((waitMs / totalMs) * 100) : 0}% waiting on retries/rate limits`],
  ];
  const all = [head, ...body, ["—"], ...stageRows, ["—"], ...tail];
  const widths = head.map((_, c) => Math.max(...all.map((r) => (r[c] ?? "").length)));
  const line = (r: string[]) => (r[0] === "—" ? widths.map((w) => "-".repeat(w)).join("-+-") : r.map((v, c) => (c === 2 || c === 3 ? (v ?? "").padStart(widths[c]) : (v ?? "").padEnd(widths[c]))).join(" | ").trimEnd());
  const table = [line(head), line(["—"]), ...body.map(line), line(["—"]), ...stageRows.map(line), line(["—"]), ...tail.map(line)].join("\n");
  return { rows, totalMs, waitMs, byStage, table };
}

// ---------------------------------------------------------------------------
// Token summary

export interface TokenRow {
  provider: string;
  stage: string;
  calls: number;
  input: number;
  output: number;
}

export interface TokenSummary {
  /** One row per provider and stage. */
  rows: TokenRow[];
  /** One row per provider (stage "all"). */
  byProvider: TokenRow[];
  total: TokenRow;
  table: string;
}

const num = (n: number) => n.toLocaleString("en-US");

/** Tokens a paper used, by provider and stage, with per-provider and overall totals. */
export function summarizeTokens(entries: TimingEntry[]): TokenSummary {
  const rowsBy = new Map<string, TokenRow>();
  const providers = new Map<string, TokenRow>();
  const total: TokenRow = { provider: "all", stage: "all", calls: 0, input: 0, output: 0 };
  const add = (row: TokenRow, u: TokenUsage) => {
    row.calls++;
    row.input += u.input;
    row.output += u.output;
  };
  for (const e of entries) {
    for (const u of e.tokens ?? []) {
      const key = `${u.provider}\u0000${e.stage}`;
      if (!rowsBy.has(key)) rowsBy.set(key, { provider: u.provider, stage: e.stage, calls: 0, input: 0, output: 0 });
      if (!providers.has(u.provider)) providers.set(u.provider, { provider: u.provider, stage: "all", calls: 0, input: 0, output: 0 });
      add(rowsBy.get(key)!, u);
      add(providers.get(u.provider)!, u);
      add(total, u);
    }
  }
  const rows = [...rowsBy.values()].sort((a, b) => a.provider.localeCompare(b.provider) || b.input + b.output - (a.input + a.output));
  const byProvider = [...providers.values()].sort((a, b) => a.provider.localeCompare(b.provider));

  const head = ["provider", "stage", "calls", "input tokens", "output tokens"];
  const cells = (r: TokenRow, label?: string) => [label ?? r.provider, r.stage, num(r.calls), num(r.input), num(r.output)];
  const all = [head, ...rows.map((r) => cells(r)), ...byProvider.map((r) => cells(r, `Σ ${r.provider}`)), cells(total, "TOTAL")];
  const widths = head.map((_, c) => Math.max(...all.map((r) => r[c].length)));
  const line = (r: string[]) => r.map((v, c) => (c >= 2 ? v.padStart(widths[c]) : v.padEnd(widths[c]))).join(" | ").trimEnd();
  const rule = widths.map((w) => "-".repeat(w)).join("-+-");
  const table = [line(head), rule, ...rows.map((r) => line(cells(r))), rule, ...byProvider.map((r) => line(cells(r, `Σ ${r.provider}`))), line(cells(total, "TOTAL"))].join("\n");
  return { rows, byProvider, total, table };
}
