"use client";

import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ACADEMIC_LEVELS, PAPER_LENGTHS, type AcademicLevel, type PaperLength } from "@/lib/paper/types";

/** Settings shared by every paper in a batch. */
export interface Settings {
  level: AcademicLevel;
  length: PaperLength;
  sourceCount: number;
  instructions: string;
  userReferences: string;
  author: string;
  affiliation: string;
}

export const DEFAULT_SETTINGS: Settings = {
  level: "undergraduate",
  length: "medium",
  sourceCount: 10,
  instructions: "",
  userReferences: "",
  author: "",
  affiliation: "",
};

const lengthItems = Object.fromEntries(Object.entries(PAPER_LENGTHS).map(([k, v]) => [k, v.label]));

export function PaperSettings({ value, onChange }: { value: Settings; onChange: (s: Settings) => void }) {
  const [open, setOpen] = useState(false);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="space-y-4">
      <button
        type="button"
        className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <ChevronDown className={`size-4 transition-transform ${open ? "rotate-180" : ""}`} /> Paper settings
        <span className="font-normal">
          ({ACADEMIC_LEVELS[value.level]}, {PAPER_LENGTHS[value.length].label.split(" ")[0].toLowerCase()}, {value.sourceCount} sources)
        </span>
      </button>
      {open ? (
        <div className="space-y-4 rounded-lg border bg-muted/20 p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Level</Label>
              <Select items={ACADEMIC_LEVELS} value={value.level} onValueChange={(v) => set("level", v as AcademicLevel)}>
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
              <Label>Length (each paper)</Label>
              <Select items={lengthItems} value={value.length} onValueChange={(v) => set("length", v as PaperLength)}>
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
              <Label htmlFor="sourceCount">Verified sources per paper</Label>
              <span className="text-sm tabular-nums text-muted-foreground">{value.sourceCount}</span>
            </div>
            <input
              id="sourceCount"
              type="range"
              min={3}
              max={25}
              value={value.sourceCount}
              onChange={(e) => set("sourceCount", Number(e.target.value))}
              className="w-full accent-primary"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="refs">Your references (optional, added to every paper)</Label>
            <Textarea
              id="refs"
              rows={3}
              placeholder={"One per line: a DOI or an APA reference, e.g.\n10.1037/apl0000881"}
              value={value.userReferences}
              onChange={(e) => set("userReferences", e.target.value)}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="instructions">Instructions for the writer</Label>
            <Textarea
              id="instructions"
              rows={2}
              placeholder="e.g. Focus on studies from Europe; include policy implications."
              value={value.instructions}
              onChange={(e) => set("instructions", e.target.value)}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="author">Author name (title page)</Label>
              <Input id="author" value={value.author} onChange={(e) => set("author", e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="affiliation">Affiliation / course</Label>
              <Input id="affiliation" value={value.affiliation} onChange={(e) => set("affiliation", e.target.value)} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
