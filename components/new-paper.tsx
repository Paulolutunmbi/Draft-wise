"use client";

import { useState } from "react";
import { PaperForm, type FormState } from "@/components/paper-form";
import { TopicFinder } from "@/components/topic-finder";

const initial: FormState = {
  topic: "",
  searchQuery: "",
  paperType: "research-paper",
  level: "undergraduate",
  length: "medium",
  sourceCount: 10,
  instructions: "",
  userReferences: "",
  author: "",
  affiliation: "",
};

export function NewPaper() {
  const [form, setForm] = useState<FormState>(initial);

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
      <TopicFinder
        level={form.level}
        onPick={(t) => {
          setForm((f) => ({ ...f, topic: t.title, searchQuery: t.searchQuery, paperType: t.paperType }));
          document.getElementById("paper-form")?.scrollIntoView({ behavior: "smooth", block: "start" });
        }}
      />
      <PaperForm form={form} setForm={setForm} />
    </div>
  );
}
