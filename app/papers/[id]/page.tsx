import { PaperDetail } from "@/components/paper-detail";

export default async function PaperPage({ params }: PageProps<"/papers/[id]">) {
  const { id } = await params;
  return <PaperDetail id={id} />;
}
