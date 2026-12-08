"use client";

import { Minus, Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { clampPaperCount, PAPER_COUNT, stepPaperCount } from "@/lib/batch/count";

/** "Number of papers": a − / + stepper with a typed value and a slider, 1 to 20. */
export function PaperCount({ value, onChange }: { value: number; onChange: (n: number) => void }) {
  // Typed text is kept as-is while editing and clamped when the field loses focus.
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor="paper-count" className="text-base">
          Number of papers
        </Label>
        <span className="text-xs text-muted-foreground">
          {PAPER_COUNT.min} to {PAPER_COUNT.max}
        </span>
      </div>
      <div className="flex items-center gap-3">
        <Button type="button" variant="outline" size="icon-lg" aria-label="One fewer paper" disabled={value <= PAPER_COUNT.min} onClick={() => onChange(stepPaperCount(value, -1))}>
          <Minus />
        </Button>
        <input
          id="paper-count"
          type="number"
          inputMode="numeric"
          min={PAPER_COUNT.min}
          max={PAPER_COUNT.max}
          value={draft ?? String(value)}
          onChange={(e) => {
            setDraft(e.target.value);
            const n = Number.parseInt(e.target.value, 10);
            if (Number.isFinite(n)) onChange(clampPaperCount(n));
          }}
          onBlur={() => setDraft(null)}
          className="h-9 w-16 rounded-lg border bg-transparent text-center text-lg font-semibold tabular-nums outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        <Button type="button" variant="outline" size="icon-lg" aria-label="One more paper" disabled={value >= PAPER_COUNT.max} onClick={() => onChange(stepPaperCount(value, 1))}>
          <Plus />
        </Button>
        <input
          type="range"
          aria-label="Number of papers"
          min={PAPER_COUNT.min}
          max={PAPER_COUNT.max}
          value={value}
          onChange={(e) => {
            setDraft(null);
            onChange(clampPaperCount(e.target.value));
          }}
          className="min-w-0 flex-1 accent-primary"
        />
      </div>
    </div>
  );
}
