import { PapersList } from "@/components/papers-list";

export const metadata = { title: "My papers · Draftwise" };

export default function PapersPage() {
  return (
    <div className="space-y-6">
      <h1 className="font-serif text-3xl font-semibold tracking-tight">My papers</h1>
      <PapersList />
    </div>
  );
}
