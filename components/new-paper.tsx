"use client";

import { ArrowLeft, ArrowRight, Check, Loader2, RefreshCw, Sparkles, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { PaperCount } from "@/components/paper-count";
import { DEFAULT_SETTINGS, PaperSettings, type Settings } from "@/components/paper-settings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PAPER_COUNT, topicsToRequest } from "@/lib/batch/count";
import { addTopics, approve, approvedTopics, createPool, poolStatus, remove, topicKey, unapprove, type TopicIdea, type TopicPool } from "@/lib/batch/topicPool";
import { PAPER_TYPES } from "@/lib/paper/types";

type Step = "start" | "topics" | "generate";
const STEPS: { id: Step | "download"; label: string }[] = [
  { id: "start", label: "Topic & number" },
  { id: "topics", label: "Approve topics" },
  { id: "generate", label: "Generate" },
  { id: "download", label: "Download" },
];

async function fetchTopics(body: Record<string, unknown>): Promise<TopicIdea[]> {
  const res = await fetch("/api/topics", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(json.issues?.join("; ") ?? json.error ?? "Could not get topics");
  return json.topics;
}

export function NewPaper() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("start");
  const [topic, setTopic] = useState("");
  const [count, setCount] = useState<number>(PAPER_COUNT.default);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [pool, setPool] = useState<TopicPool | null>(null);
  const [busy, setBusy] = useState<"topics" | "more" | "generate" | null>(null);

  async function suggest(e?: React.FormEvent) {
    e?.preventDefault();
    if (topic.trim().length < 2) return toast.error("Enter a topic first.");
    setBusy("topics");
    try {
      const topics = await fetchTopics({ discipline: topic, level: settings.level, count: topicsToRequest(count) });
      setPool(createPool(topics, count));
      setStep("topics");
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function more() {
    if (!pool) return;
    setBusy("more");
    try {
      const status = poolStatus(pool);
      const topics = await fetchTopics({ discipline: topic, level: settings.level, count: Math.max(5, status.emptySlots + 5), exclude: pool.seen });
      const next = addTopics(pool, topics);
      if (next.seen.length === pool.seen.length) toast.message("No new topics came back. Try again or broaden your topic.");
      setPool(next);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function generate() {
    if (!pool) return;
    setBusy("generate");
    try {
      const res = await fetch("/api/batches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...settings,
          topic,
          requested: count,
          topics: approvedTopics(pool).map((t) => ({ topic: t.title, searchQuery: t.searchQuery, paperType: t.paperType })),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.issues?.join("; ") ?? body.error ?? "Could not start generation");
      router.push(`/batches/${body.id}`);
    } catch (err) {
      toast.error((err as Error).message);
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <StepIndicator current={step} />
      {step === "start" ? (
        <Card>
          <form onSubmit={suggest}>
            <CardHeader>
              <CardTitle>What should the papers be about?</CardTitle>
              <CardDescription>Enter a topic, choose how many papers you want, and Draftwise suggests related topics for you to approve.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6 pt-6">
              <div className="space-y-1.5">
                <Label htmlFor="topic" className="text-base">
                  Topic
                </Label>
                <Textarea
                  id="topic"
                  rows={3}
                  required
                  minLength={2}
                  autoFocus
                  placeholder="e.g. Remote work and employee well-being, or a course such as Public health"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  className="text-base"
                />
              </div>
              <PaperCount value={count} onChange={setCount} />
              <PaperSettings value={settings} onChange={setSettings} />
            </CardContent>
            <CardFooter className="mt-6 border-t pt-6">
              <Button type="submit" size="lg" disabled={busy === "topics"} className="w-full sm:w-auto">
                {busy === "topics" ? <Loader2 className="size-4 animate-spin" /> : <ArrowRight className="size-4" />}
                Continue: suggest {topicsToRequest(count)} topics
              </Button>
            </CardFooter>
          </form>
        </Card>
      ) : null}

      {step === "topics" && pool ? (
        <TopicsStep
          pool={pool}
          setPool={setPool}
          busy={busy === "more"}
          onMore={more}
          onBack={() => setStep("start")}
          onNext={() => setStep("generate")}
        />
      ) : null}

      {step === "generate" && pool ? (
        <Card>
          <CardHeader>
            <CardTitle>Generate {approvedTopics(pool).length} papers</CardTitle>
            <CardDescription>
              One job is queued per approved topic. Papers generate a few at a time (set by the server) so free-tier API limits aren&apos;t hit. You can leave the page and come
              back.
            </CardDescription>
          </CardHeader>
          <CardContent className="pt-4">
            <ol className="list-decimal space-y-2 pl-5 text-sm">
              {approvedTopics(pool).map((t) => (
                <li key={topicKey(t)}>
                  <span className="font-medium">{t.title}</span> <span className="text-muted-foreground">· {PAPER_TYPES[t.paperType]}</span>
                </li>
              ))}
            </ol>
          </CardContent>
          <CardFooter className="mt-6 flex flex-wrap gap-2 border-t pt-6">
            <Button variant="outline" size="lg" onClick={() => setStep("topics")} disabled={busy === "generate"}>
              <ArrowLeft className="size-4" /> Back
            </Button>
            <Button size="lg" onClick={generate} disabled={busy === "generate" || approvedTopics(pool).length === 0}>
              {busy === "generate" ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
              Generate all approved papers
            </Button>
          </CardFooter>
        </Card>
      ) : null}
    </div>
  );
}

function StepIndicator({ current }: { current: Step }) {
  const at = STEPS.findIndex((s) => s.id === current);
  return (
    <ol className="flex flex-wrap items-center gap-2 text-sm" aria-label="Steps">
      {STEPS.map((s, i) => (
        <li key={s.id} className="flex items-center gap-2" aria-current={i === at ? "step" : undefined}>
          <span
            className={`grid size-6 place-items-center rounded-full text-xs font-semibold ${
              i < at ? "bg-primary/15 text-primary" : i === at ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
            }`}
          >
            {i < at ? <Check className="size-3.5" /> : i + 1}
          </span>
          <span className={i === at ? "font-medium" : "text-muted-foreground"}>{s.label}</span>
          {i < STEPS.length - 1 ? <span className="mx-1 h-px w-6 bg-border" aria-hidden /> : null}
        </li>
      ))}
    </ol>
  );
}

function TopicsStep(props: { pool: TopicPool; setPool: (p: TopicPool) => void; busy: boolean; onMore: () => void; onBack: () => void; onNext: () => void }) {
  const { pool, setPool, busy, onMore, onBack, onNext } = props;
  const status = poolStatus(pool);
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Approve your topics</CardTitle>
          <Badge variant={status.approved === status.target ? "default" : "secondary"} className="text-sm" aria-live="polite">
            {status.label}
          </Badge>
        </div>
        <CardDescription>
          Approve the topics you want a paper for. Remove one and a spare takes its place
          {status.sparesLeft ? ` (${status.sparesLeft} spare${status.sparesLeft === 1 ? "" : "s"} left)` : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 pt-4">
        <ul className="grid gap-3 sm:grid-cols-2">
          {pool.visible.map((t) => {
            const key = topicKey(t);
            const approved = pool.approved.includes(key);
            return (
              <li key={key} className={`flex flex-col gap-3 rounded-lg border p-4 transition-colors ${approved ? "border-primary/50 bg-primary/5" : ""}`}>
                <div className="space-y-1">
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-medium leading-snug">{t.title}</span>
                    <Badge variant="outline" className="shrink-0">
                      {PAPER_TYPES[t.paperType]}
                    </Badge>
                  </div>
                  {t.description ? <p className="text-sm text-muted-foreground">{t.description}</p> : null}
                </div>
                <div className="mt-auto flex gap-2">
                  <Button
                    size="sm"
                    variant={approved ? "default" : "outline"}
                    aria-pressed={approved}
                    onClick={() => setPool(approved ? unapprove(pool, key) : approve(pool, key))}
                  >
                    <Check className="size-3.5" /> {approved ? "Approved" : "Approve"}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setPool(remove(pool, key))} aria-label={`Remove ${t.title}`}>
                    <X className="size-3.5" /> Remove
                  </Button>
                </div>
              </li>
            );
          })}
          {Array.from({ length: status.emptySlots }, (_, i) => (
            <li key={`empty-${i}`} className="grid min-h-28 place-items-center rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              No spare topics left for this slot
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPool(pool.visible.reduce((p, t) => approve(p, topicKey(t)), pool))}
            disabled={status.approved === pool.visible.length}
          >
            <Check className="size-3.5" /> Approve all
          </Button>
          {status.needsMore ? (
            <Button variant="outline" size="sm" onClick={onMore} disabled={busy}>
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />} Generate more topics
            </Button>
          ) : null}
        </div>
      </CardContent>
      <CardFooter className="mt-6 flex flex-wrap gap-2 border-t pt-6">
        <Button variant="outline" size="lg" onClick={onBack}>
          <ArrowLeft className="size-4" /> Back
        </Button>
        <Button size="lg" onClick={onNext} disabled={status.approved === 0}>
          Continue with {status.approved} paper{status.approved === 1 ? "" : "s"} <ArrowRight className="size-4" />
        </Button>
      </CardFooter>
    </Card>
  );
}
