"use client";

import { AlertTriangle, CheckCircle2, Circle, FileText, Layers, Loader2, RotateCcw, ShieldCheck, Trash2, XCircle } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { PaperDownloads } from "@/components/downloads";
import { ReferenceText } from "@/components/reference-text";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { usePaper } from "@/hooks/use-paper";
import { ACADEMIC_LEVELS, PAPER_TYPES, STAGES, type Stage } from "@/lib/paper/types";
import type { PaperView } from "@/lib/paper/view";

const stageIndex = (s: Stage) => (s === "done" ? STAGES.length : STAGES.findIndex((x) => x.id === s));

export function PaperDetail({ id }: { id: string }) {
  const { paper, error } = usePaper(id);

  if (!paper) {
    return error ? (
      <Alert variant="destructive">
        <XCircle />
        <AlertTitle>Could not load this paper</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    ) : (
      <div className="space-y-4">
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const running = paper.status === "queued" || paper.status === "running";
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{PAPER_TYPES[paper.options.paperType]}</Badge>
          <Badge variant="outline">{ACADEMIC_LEVELS[paper.options.level]}</Badge>
          <StatusBadge status={paper.status} />
        </div>
        <h1 className="font-serif text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{paper.title ?? paper.options.topic}</h1>
        {paper.title ? <p className="text-sm text-muted-foreground">Topic: {paper.options.topic}</p> : null}
        {paper.batchId ? (
          <Link href={`/batches/${paper.batchId}`} className="inline-flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:underline">
            <Layers className="size-3.5" /> All papers in this batch
          </Link>
        ) : null}
      </div>

      {error && running ? (
        <Alert>
          <AlertTriangle />
          <AlertTitle>Connection problem</AlertTitle>
          <AlertDescription>{error} — still retrying.</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <PaperPreview paper={paper} />
        <aside className="space-y-4 lg:sticky lg:top-6 lg:self-start">
          {running ? <ProgressCard paper={paper} /> : null}
          {paper.status === "failed" ? <FailedCard paper={paper} /> : null}
          {paper.status === "done" ? <DownloadCard paper={paper} /> : null}
          {paper.validation ? <ValidationCard paper={paper} /> : null}
          {paper.warnings.length ? <WarningsCard warnings={paper.warnings} /> : null}
          {paper.sources.length ? <SourcesCard paper={paper} /> : null}
          <ActivityCard paper={paper} />
        </aside>
      </div>
    </div>
  );
}

function StatusBadge({ status }: { status: PaperView["status"] }) {
  if (status === "done") return <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">Ready</Badge>;
  if (status === "failed") return <Badge variant="destructive">Failed</Badge>;
  return (
    <Badge variant="outline" className="gap-1">
      <Loader2 className="size-3 animate-spin" /> Generating
    </Badge>
  );
}

function ProgressCard({ paper }: { paper: PaperView }) {
  const current = stageIndex(paper.stage);
  const done = paper.sections.filter((s) => s.status === "done").length;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Progress</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5">
          <Progress value={paper.progress} />
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {paper.message}
          </p>
        </div>
        <ol className="space-y-2 text-sm">
          {STAGES.map((s, i) => (
            <li key={s.id} className="flex items-center gap-2">
              {i < current ? (
                <CheckCircle2 className="size-4 text-emerald-600" />
              ) : i === current ? (
                <Loader2 className="size-4 animate-spin text-primary" />
              ) : (
                <Circle className="size-4 text-muted-foreground/40" />
              )}
              <span className={i > current ? "text-muted-foreground" : ""}>
                {s.label}
                {s.id === "sections" && paper.sections.length ? (
                  <span className="text-muted-foreground">
                    {" "}
                    ({done}/{paper.sections.length})
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

function FailedCard({ paper }: { paper: PaperView }) {
  const [busy, setBusy] = useState(false);
  async function retry() {
    setBusy(true);
    try {
      // Retries this paper in place (same id and batch); other papers are untouched.
      const res = await fetch(`/api/papers/${paper.id}/retry`, { method: "POST" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not restart");
      window.location.reload(); // reconnect the live progress stream
    } catch (e) {
      toast.error((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <Alert variant="destructive">
      <XCircle />
      <AlertTitle>Generation failed</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>{paper.error}</p>
        <Button size="sm" variant="outline" onClick={retry} disabled={busy}>
          {busy ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />} Try again
        </Button>
      </AlertDescription>
    </Alert>
  );
}

function DownloadCard({ paper }: { paper: PaperView }) {
  const router = useRouter();
  async function remove() {
    if (!confirm("Delete this paper? This cannot be undone.")) return;
    const res = await fetch(`/api/papers/${paper.id}`, { method: "DELETE" });
    if (res.ok) router.push("/papers");
    else toast.error("Could not delete the paper.");
  }
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Download</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <PaperDownloads id={paper.id} size="lg" stacked />
        <a href={`/api/papers/${paper.id}/markdown`} className={buttonVariants({ variant: "outline", size: "lg" })}>
          <FileText className="size-4" /> Markdown
        </a>
        <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={remove}>
          <Trash2 className="size-4" /> Delete
        </Button>
      </CardContent>
    </Card>
  );
}

function ValidationCard({ paper }: { paper: PaperView }) {
  const v = paper.validation!;
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className={`size-4 ${v.ok ? "text-emerald-600" : "text-amber-600"}`} /> Citation check
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p>
          {v.totalCitations} in-text citation{v.totalCitations === 1 ? "" : "s"}, {paper.references.length} reference
          {paper.references.length === 1 ? "" : "s"}.
        </p>
        <ul className="space-y-1 text-muted-foreground">
          <li className="flex gap-2">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
            Every in-text citation matches an entry in the reference list.
          </li>
          <li className="flex gap-2">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
            Every reference is cited at least once.
          </li>
        </ul>
        {v.regeneratedSections.length ? <p className="text-muted-foreground">Regenerated to cite all sources: {v.regeneratedSections.join(", ")}.</p> : null}
        {v.prunedKeys.length ? (
          <p className="text-amber-700 dark:text-amber-400">
            {v.prunedKeys.length} source{v.prunedKeys.length === 1 ? " was" : "s were"} never cited and {v.prunedKeys.length === 1 ? "was" : "were"} removed from the
            reference list.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function WarningsCard({ warnings }: { warnings: string[] }) {
  return (
    <Alert>
      <AlertTriangle />
      <AlertTitle>Notes</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-1 pl-4">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

function SourcesCard({ paper }: { paper: PaperView }) {
  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Sources ({paper.sources.length})</CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="max-h-80 space-y-3 overflow-y-auto pr-1 text-xs">
          {paper.sources.map((s) => (
            <li key={s.key} className="space-y-1">
              <div className="flex flex-wrap items-center gap-1">
                <Badge variant="outline" className="font-mono text-[10px]">
                  {s.key}
                </Badge>
                {s.origin === "user" ? (
                  <Badge variant="secondary" className="text-[10px]">
                    yours
                  </Badge>
                ) : null}
                <Badge variant="outline" className="text-[10px]" title="Where the metadata was verified">
                  {s.verifiedVia === "user" ? "unverified (parsed)" : `verified · ${s.verifiedVia}`}
                </Badge>
                {paper.sections.some((x) => x.status === "done") ? (
                  s.cited ? (
                    <Badge className="bg-emerald-600/10 text-[10px] text-emerald-700 hover:bg-emerald-600/10 dark:text-emerald-400">cited</Badge>
                  ) : (
                    <Badge variant="outline" className="text-[10px] text-muted-foreground">
                      not yet cited
                    </Badge>
                  )
                ) : null}
              </div>
              <p className="leading-snug">
                {s.doi ? (
                  <a href={`https://doi.org/${s.doi}`} target="_blank" rel="noreferrer" className="font-medium hover:underline">
                    {s.title}
                  </a>
                ) : (
                  <span className="font-medium">{s.title}</span>
                )}
              </p>
              <p className="text-muted-foreground">
                {s.authors} · {s.year}
                {s.venue ? ` · ${s.venue}` : ""}
              </p>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function ActivityCard({ paper }: { paper: PaperView }) {
  const [open, setOpen] = useState(false);
  const items = [...paper.log].reverse();
  return (
    <Card>
      <CardHeader className="pb-3">
        <button type="button" onClick={() => setOpen((o) => !o)} className="text-left" aria-expanded={open}>
          <CardTitle className="text-base">Activity {open ? "▾" : "▸"}</CardTitle>
        </button>
      </CardHeader>
      {open ? (
        <CardContent>
          <ul className="max-h-64 space-y-2 overflow-y-auto text-xs">
            {items.map((l, i) => (
              <li key={i} className={l.level === "error" ? "text-destructive" : l.level === "warn" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>
                <span className="font-mono">{new Date(l.at).toLocaleTimeString()}</span> {l.message}
              </li>
            ))}
          </ul>
        </CardContent>
      ) : null}
    </Card>
  );
}

function PaperPreview({ paper }: { paper: PaperView }) {
  const writing = paper.status === "queued" || paper.status === "running";
  return (
    <Card className="overflow-hidden">
      <CardContent className="px-6 py-8 sm:px-12">
        <article className="mx-auto max-w-[68ch] font-serif text-[17px] leading-relaxed">
          {paper.abstract ? (
            <section className="mb-10">
              <h2 className="mb-3 text-center text-lg font-bold">Abstract</h2>
              <p>{paper.abstract}</p>
              {paper.keywords.length ? (
                <p className="mt-3 indent-8">
                  <i>Keywords:</i> {paper.keywords.join(", ")}
                </p>
              ) : null}
            </section>
          ) : null}

          {paper.sections.length === 0 ? (
            writing ? (
              <div className="space-y-3 font-sans">
                <p className="text-center text-sm text-muted-foreground">{paper.message}</p>
                <Skeleton className="mx-auto h-5 w-1/2" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-11/12" />
                <Skeleton className="h-4 w-4/5" />
              </div>
            ) : paper.status === "failed" ? (
              <p className="text-center font-sans text-sm text-muted-foreground">
                Nothing was written. <Link href="/" className="underline">Start a new paper</Link>
              </p>
            ) : null
          ) : (
            paper.sections.map((s, i) => (
              <section key={i} className="mb-8">
                <h2 className="mb-3 text-center text-lg font-bold">{s.heading}</h2>
                {s.blocks.length ? (
                  s.blocks.map((b, j) =>
                    b.type === "h" ? (
                      <h3 key={j} className="mb-2 mt-5 font-bold">
                        {b.text}
                      </h3>
                    ) : (
                      <p key={j} className="mb-3 indent-8">
                        {b.text}
                      </p>
                    ),
                  )
                ) : (
                  <div className="space-y-2 font-sans">
                    <Skeleton className="h-4 w-full" />
                    <Skeleton className="h-4 w-11/12" />
                    <Skeleton className="h-4 w-3/4" />
                  </div>
                )}
              </section>
            ))
          )}

          {paper.references.length ? (
            <section className="mt-12 border-t pt-8">
              <h2 className="mb-4 text-center text-lg font-bold">References</h2>
              <ol className="space-y-3">
                {paper.references.map((r) => (
                  <li key={r.key} className="pl-8 -indent-8 text-[15px]">
                    <ReferenceText runs={r.runs} />
                  </li>
                ))}
              </ol>
            </section>
          ) : null}

          {paper.tables.map((t) => (
            <section key={`t${t.number}`} className="mt-12 border-t pt-8">
              <p className="font-bold">Table {t.number}</p>
              <p className="mb-3 italic">{t.title}</p>
              <div className="overflow-x-auto">
                <table className="w-full border-y border-foreground/70 font-sans text-sm">
                  <thead>
                    <tr className="border-b border-foreground/70">
                      {t.columns.map((c) => (
                        <th key={c} scope="col" className="px-2 py-1.5 text-left font-semibold">
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {t.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, i) => (
                          <td key={i} className="px-2 py-1 align-top">
                            {c}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {t.note ? (
                <p className="mt-2 text-[15px]">
                  <i>Note.</i> {t.note}
                </p>
              ) : null}
            </section>
          ))}

          {paper.figures.map((f) => (
            <figure key={`f${f.number}`} className="mt-12 border-t pt-8">
              <p className="font-bold">Figure {f.number}</p>
              <p className="mb-3 italic">{f.title}</p>
              {/* eslint-disable-next-line @next/next/no-img-element -- server-rendered PNG, same bytes as the PDF/Word figure */}
              <img src={`/api/papers/${paper.id}/figures/${f.number}`} alt={f.alt} width={1600} height={900} className="h-auto w-full rounded border bg-white" />
              {f.note ? (
                <figcaption className="mt-2 text-[15px]">
                  <i>Note.</i> {f.note}
                </figcaption>
              ) : null}
            </figure>
          ))}
        </article>
      </CardContent>
    </Card>
  );
}
