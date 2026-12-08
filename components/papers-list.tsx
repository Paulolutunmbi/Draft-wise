"use client";

import { FileArchive, Loader2, Plus } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Skeleton } from "@/components/ui/skeleton";
import { PAPER_TYPES } from "@/lib/paper/types";
import type { PaperSummary } from "@/lib/paper/view";

export function PapersList() {
  const [papers, setPapers] = useState<PaperSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    fetch("/api/papers", { cache: "no-store" })
      .then(async (r) => {
        const body = await r.json();
        if (!r.ok) throw new Error(body.error ?? "Could not load papers");
        setPapers(body.papers);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  if (error) return <p className="text-destructive">{error}</p>;
  if (!papers)
    return (
      <div className="space-y-2">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-16 w-full" />
        ))}
      </div>
    );
  if (!papers.length)
    return (
      <Card className="flex flex-col items-center gap-3 p-10 text-center">
        <p className="text-muted-foreground">No papers yet.</p>
        <Link href="/" className={buttonVariants()}>
          <Plus className="size-4" /> Start your first paper
        </Link>
      </Card>
    );

  const done = papers.filter((p) => p.status === "done");
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allSelected = done.length > 0 && done.every((p) => selected.has(p.id));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Checkbox checked={allSelected} onCheckedChange={(c) => setSelected(c ? new Set(done.map((p) => p.id)) : new Set())} disabled={!done.length} />
          Select all finished
        </label>
        {selected.size ? (
          <a href={`/api/export/zip?ids=${[...selected].join(",")}`} className={buttonVariants({ variant: "outline" })}>
            <FileArchive className="size-4" /> Download {selected.size} as ZIP
          </a>
        ) : (
          <Button disabled variant="outline">
            <FileArchive className="size-4" /> Download as ZIP
          </Button>
        )}
      </div>
      <Card className="divide-y gap-0 py-0">
        {papers.map((p) => (
          <div key={p.id} className="flex items-center gap-3 px-4 py-3">
            <Checkbox
              checked={selected.has(p.id)}
              onCheckedChange={() => toggle(p.id)}
              disabled={p.status !== "done"}
              aria-label={`Select ${p.title ?? p.topic}`}
            />
            <Link href={`/papers/${p.id}`} className="min-w-0 flex-1">
              <p className="truncate font-medium hover:underline">{p.title ?? p.topic}</p>
              <p className="text-xs text-muted-foreground">
                {PAPER_TYPES[p.paperType]} · {new Date(p.createdAt).toLocaleString()}
              </p>
            </Link>
            {p.status === "done" ? (
              <Badge className="bg-emerald-600 text-white hover:bg-emerald-600">Ready</Badge>
            ) : p.status === "failed" ? (
              <Badge variant="destructive">Failed</Badge>
            ) : (
              <Badge variant="outline" className="gap-1">
                <Loader2 className="size-3 animate-spin" /> {p.progress}%
              </Badge>
            )}
          </div>
        ))}
      </Card>
    </div>
  );
}
