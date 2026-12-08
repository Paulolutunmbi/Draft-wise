"use client";

import { AlertTriangle, CheckCircle2, Clock, ExternalLink, Loader2, RotateCcw, XCircle } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { PaperDownloads, ZipDownload } from "@/components/downloads";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { PAPER_TYPES } from "@/lib/paper/types";
import type { BatchView, PaperSummary } from "@/lib/paper/view";

const POLL_MS = 2500;
const active = (p: PaperSummary) => p.status === "queued" || p.status === "running";

/**
 * Generate & download: per-paper progress for a batch. Polling the batch also starts queued papers
 * as concurrency slots free up. A failed paper can be retried on its own; finished ones are kept.
 */
export function BatchDetail({ id }: { id: string }) {
  const [batch, setBatch] = useState<BatchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/batches/${id}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
      setBatch(body);
      setError(null);
      return body as BatchView;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, [id]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const b = await load();
      if (!cancelled && (!b || b.papers.some(active))) timer = setTimeout(poll, POLL_MS);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [load, tick]);

  async function retry(paperId: string) {
    const res = await fetch(`/api/papers/${paperId}/retry`, { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return toast.error(body.error ?? "Could not retry this paper.");
    toast.success("Paper queued again. The others are unaffected.");
    setTick((t) => t + 1); // restart polling
  }

  if (!batch) {
    return error ? (
      <Alert variant="destructive">
        <XCircle />
        <AlertTitle>Could not load this batch</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    ) : (
      <div className="space-y-3">
        <Skeleton className="h-8 w-1/2" />
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-24 w-full" />
        ))}
      </div>
    );
  }

  const done = batch.papers.filter((p) => p.status === "done");
  const failed = batch.papers.filter((p) => p.status === "failed");
  const running = batch.papers.filter((p) => p.status === "running").length;
  const overall = Math.round(batch.papers.reduce((n, p) => n + (p.status === "done" ? 100 : p.status === "failed" ? 0 : p.progress), 0) / batch.papers.length);

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">Topic: {batch.topic}</p>
        <h1 className="font-serif text-2xl font-semibold tracking-tight sm:text-3xl">
          {done.length} of {batch.papers.length} papers ready
        </h1>
        <Progress value={overall} aria-label="Overall progress" />
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {batch.papers.some(active)
            ? `${running} generating now (up to ${batch.maxConcurrent} at a time), ${batch.papers.filter((p) => p.status === "queued").length} waiting.`
            : failed.length
              ? `Finished, with ${failed.length} failed. Retry them below; finished papers are kept.`
              : "All papers are ready."}
        </p>
      </div>

      {error ? (
        <Alert>
          <AlertTriangle />
          <AlertTitle>Connection problem</AlertTitle>
          <AlertDescription>{error}. Still retrying.</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Download</CardTitle>
          <CardDescription>
            {done.length ? `Every finished paper (${done.length}) in one ZIP. Papers still generating can be downloaded later.` : "Available once the first paper is ready."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ZipDownload ids={done.map((p) => p.id)} label={done.length === batch.papers.length ? "Download all as ZIP" : `Download ${done.length} finished as ZIP`} />
        </CardContent>
      </Card>

      <ol className="space-y-3">
        {batch.papers.map((p, i) => (
          <li key={p.id}>
            <Card className="gap-3 py-4">
              <CardContent className="space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <p className="text-xs text-muted-foreground">
                      Paper {i + 1} · {PAPER_TYPES[p.paperType]}
                    </p>
                    <p className="font-medium leading-snug">{p.title ?? p.topic}</p>
                    {p.title ? <p className="text-xs text-muted-foreground">Topic: {p.topic}</p> : null}
                  </div>
                  <StatusBadge paper={p} />
                </div>
                {active(p) ? (
                  <div className="space-y-1">
                    <Progress value={p.status === "queued" ? 0 : p.progress} aria-label={`Progress of paper ${i + 1}`} />
                    <p className="text-xs text-muted-foreground">{p.message}</p>
                  </div>
                ) : null}
                {p.status === "failed" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-destructive/5 p-3 text-sm">
                    <p className="text-destructive">{p.error ?? "Generation failed."}</p>
                    <Button size="sm" variant="outline" onClick={() => retry(p.id)}>
                      <RotateCcw className="size-3.5" /> Retry this paper
                    </Button>
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  {p.status === "done" ? <PaperDownloads id={p.id} /> : null}
                  <Link href={`/papers/${p.id}`} className={buttonVariants({ size: "sm", variant: "ghost" })}>
                    <ExternalLink className="size-3.5" /> {p.status === "done" ? "Open" : "Watch live"}
                  </Link>
                </div>
              </CardContent>
            </Card>
          </li>
        ))}
      </ol>
    </div>
  );
}

function StatusBadge({ paper }: { paper: PaperSummary }) {
  if (paper.status === "done")
    return (
      <Badge className="gap-1 bg-emerald-600 text-white hover:bg-emerald-600">
        <CheckCircle2 className="size-3" /> Ready
      </Badge>
    );
  if (paper.status === "failed")
    return (
      <Badge variant="destructive" className="gap-1">
        <XCircle className="size-3" /> Failed
      </Badge>
    );
  if (paper.status === "queued")
    return (
      <Badge variant="outline" className="gap-1">
        <Clock className="size-3" /> Queued
      </Badge>
    );
  return (
    <Badge variant="outline" className="gap-1">
      <Loader2 className="size-3 animate-spin" /> {paper.progress}%
    </Badge>
  );
}
