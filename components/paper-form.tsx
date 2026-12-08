"use client";

import { BookOpenCheck, ChevronDown, Loader2, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, type Dispatch, type SetStateAction } from "react";
import { toast } from "sonner";
import { ReferenceText } from "@/components/reference-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import type { TextRun } from "@/lib/scholarly/apa";
import { ACADEMIC_LEVELS, PAPER_LENGTHS, PAPER_TYPES, type AcademicLevel, type PaperLength, type PaperType } from "@/lib/paper/types";

export interface FormState {
  topic: string;
  searchQuery: string;
  paperType: PaperType;
  level: AcademicLevel;
  length: PaperLength;
  sourceCount: number;
  instructions: string;
  userReferences: string;
  author: string;
  affiliation: string;
}

const lengthItems = Object.fromEntries(Object.entries(PAPER_LENGTHS).map(([k, v]) => [k, v.label]));

interface PreviewSource {
  title: string;
  year: number;
  doi?: string;
  verifiedVia: string;
  hasAbstract: boolean;
  apa: TextRun[];
}

export function PaperForm({ form, setForm }: { form: FormState; setForm: Dispatch<SetStateAction<FormState>> }) {
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<{ sources: PreviewSource[]; warnings: string[] } | null>(null);
  const [showMore, setShowMore] = useState(false);
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  async function previewSources() {
    const q = form.searchQuery || form.topic;
    if (q.trim().length < 5) return toast.error("Enter a topic first.");
    setPreviewing(true);
    try {
      const res = await fetch(`/api/sources?${new URLSearchParams({ q, n: String(form.sourceCount) })}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Source search failed");
      setPreview(body);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setPreviewing(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await fetch("/api/papers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.issues?.join("; ") ?? body.error ?? "Could not start generation");
      router.push(`/papers/${body.id}`);
    } catch (err) {
      toast.error((err as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <Card id="paper-form" className="scroll-mt-6">
      <form onSubmit={submit}>
        <CardHeader>
          <CardTitle>New paper</CardTitle>
          <CardDescription>One paper per request. Generation runs in the background — you can leave the page and come back.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-5 pt-6">
          <div className="space-y-1.5">
            <Label htmlFor="topic">Topic or research question</Label>
            <Textarea
              id="topic"
              rows={3}
              required
              minLength={5}
              placeholder="e.g. How does remote work affect employee well-being and productivity?"
              value={form.topic}
              onChange={(e) => setForm((f) => ({ ...f, topic: e.target.value, searchQuery: "" }))}
            />
            {form.searchQuery ? (
              <p className="text-xs text-muted-foreground">
                Literature search: <span className="font-mono">{form.searchQuery}</span>
              </p>
            ) : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label>Paper type</Label>
              <Select items={PAPER_TYPES} value={form.paperType} onValueChange={(v) => set("paperType", v as PaperType)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PAPER_TYPES).map(([k, label]) => (
                    <SelectItem key={k} value={k}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Level</Label>
              <Select items={ACADEMIC_LEVELS} value={form.level} onValueChange={(v) => set("level", v as AcademicLevel)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(ACADEMIC_LEVELS).map(([k, label]) => (
                    <SelectItem key={k} value={k}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Length</Label>
              <Select items={lengthItems} value={form.length} onValueChange={(v) => set("length", v as PaperLength)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Object.entries(PAPER_LENGTHS).map(([k, { label }]) => (
                    <SelectItem key={k} value={k}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="sourceCount">Verified sources to find</Label>
              <span className="text-sm tabular-nums text-muted-foreground">{form.sourceCount}</span>
            </div>
            <input
              id="sourceCount"
              type="range"
              min={3}
              max={25}
              value={form.sourceCount}
              onChange={(e) => set("sourceCount", Number(e.target.value))}
              className="w-full accent-primary"
            />
            <Button type="button" variant="link" size="sm" className="h-auto px-0" disabled={previewing} onClick={previewSources}>
              {previewing ? <Loader2 className="size-3.5 animate-spin" /> : <BookOpenCheck className="size-3.5" />}
              Preview the sources Draftwise would use
            </Button>
          </div>

          {preview ? (
            <div className="rounded-lg border bg-muted/30 p-3">
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {preview.sources.length} verified source{preview.sources.length === 1 ? "" : "s"}
              </p>
              <ol className="max-h-72 space-y-2 overflow-y-auto pr-1 text-sm">
                {preview.sources.map((s) => (
                  <li key={s.doi ?? s.title} className="pl-6 -indent-6 leading-snug">
                    <ReferenceText runs={s.apa} />
                    {!s.hasAbstract ? (
                      <Badge variant="outline" className="ml-2 indent-0 text-[10px]">
                        no abstract
                      </Badge>
                    ) : null}
                  </li>
                ))}
              </ol>
              {preview.warnings.map((w) => (
                <p key={w} className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                  {w}
                </p>
              ))}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="refs">Your references (optional)</Label>
            <Textarea
              id="refs"
              rows={4}
              placeholder={"One per line — a DOI or an APA reference, e.g.\n10.1037/apl0000881\nSmith, J., & Lee, K. (2021). Title of the article. Journal Name, 12(3), 45–67."}
              value={form.userReferences}
              onChange={(e) => set("userReferences", e.target.value)}
              className="font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">These are added on top of the sources found and are verified with Crossref where possible.</p>
          </div>

          <button
            type="button"
            className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setShowMore((s) => !s)}
            aria-expanded={showMore}
          >
            <ChevronDown className={`size-4 transition-transform ${showMore ? "rotate-180" : ""}`} /> More options
          </button>
          {showMore ? (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="instructions">Instructions for the writer</Label>
                <Textarea
                  id="instructions"
                  rows={3}
                  placeholder="e.g. Focus on studies from Europe; include a section on policy implications."
                  value={form.instructions}
                  onChange={(e) => set("instructions", e.target.value)}
                />
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="author">Author name (title page)</Label>
                  <Input id="author" value={form.author} onChange={(e) => set("author", e.target.value)} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="affiliation">Affiliation / course</Label>
                  <Input id="affiliation" value={form.affiliation} onChange={(e) => set("affiliation", e.target.value)} />
                </div>
              </div>
            </div>
          ) : null}
        </CardContent>
        <CardFooter className="mt-6 border-t pt-6">
          <Button type="submit" size="lg" disabled={submitting} className="w-full sm:w-auto">
            {submitting ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
            Generate paper
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}
