import { NewPaper } from "@/components/new-paper";

export default function Home() {
  return (
    <div className="mx-auto max-w-4xl space-y-8">
      <div className="max-w-2xl space-y-2">
        <h1 className="font-serif text-3xl font-semibold tracking-tight">Draft papers from verified sources</h1>
        <p className="text-muted-foreground">
          Enter a topic and how many papers you need. Draftwise suggests related topics, writes one paper per topic you approve from real, DOI-verified literature, and checks
          every citation against the APA 7 reference list. Download each paper as PDF or editable Word.
        </p>
      </div>
      <NewPaper />
    </div>
  );
}
