import { NewPaper } from "@/components/new-paper";

export default function Home() {
  return (
    <div className="space-y-8">
      <div className="max-w-2xl space-y-2">
        <h1 className="font-serif text-3xl font-semibold tracking-tight">Draft a paper from verified sources</h1>
        <p className="text-muted-foreground">
          Draftwise finds real, DOI-verified literature, writes one section at a time citing only those works, and checks every in-text
          citation against the APA 7 reference list.
        </p>
      </div>
      <NewPaper />
    </div>
  );
}
