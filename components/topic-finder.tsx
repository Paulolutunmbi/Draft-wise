"use client";

import { Lightbulb, Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PAPER_TYPES, type AcademicLevel, type PaperType } from "@/lib/paper/types";

export interface TopicIdea {
  title: string;
  description: string;
  searchQuery: string;
  paperType: PaperType;
}

export function TopicFinder({ level, onPick }: { level: AcademicLevel; onPick: (t: TopicIdea) => void }) {
  const [discipline, setDiscipline] = useState("");
  const [interests, setInterests] = useState("");
  const [loading, setLoading] = useState(false);
  const [topics, setTopics] = useState<TopicIdea[]>([]);

  async function find(refresh = false) {
    if (discipline.trim().length < 2) {
      toast.error("Enter a discipline or course first.");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch("/api/topics", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ discipline, interests: interests || undefined, level, refresh }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error ?? "Could not get topics");
      setTopics(body.topics);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Card className="h-fit">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Lightbulb className="size-4" /> Need a topic?
        </CardTitle>
        <CardDescription>Get focused, researchable ideas for your course.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void find();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="discipline">Discipline or course</Label>
            <Input id="discipline" placeholder="e.g. Public health, Microeconomics" value={discipline} onChange={(e) => setDiscipline(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="interests">Interests (optional)</Label>
            <Input id="interests" placeholder="e.g. urban air quality, adolescents" value={interests} onChange={(e) => setInterests(e.target.value)} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={loading} className="flex-1">
              {loading ? <Loader2 className="size-4 animate-spin" /> : null}
              Suggest topics
            </Button>
            {topics.length ? (
              <Button type="button" variant="outline" size="icon" disabled={loading} onClick={() => find(true)} aria-label="Suggest different topics">
                <RefreshCw className="size-4" />
              </Button>
            ) : null}
          </div>
        </form>

        {topics.length ? (
          <ul className="space-y-2">
            {topics.map((t) => (
              <li key={t.title}>
                <button
                  type="button"
                  onClick={() => onPick(t)}
                  className="w-full rounded-lg border p-3 text-left transition-colors hover:border-primary/40 hover:bg-muted/60"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-sm font-medium leading-snug">{t.title}</span>
                    <Badge variant="secondary" className="shrink-0">
                      {PAPER_TYPES[t.paperType]}
                    </Badge>
                  </div>
                  {t.description ? <p className="mt-1 text-xs text-muted-foreground">{t.description}</p> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
    </Card>
  );
}
