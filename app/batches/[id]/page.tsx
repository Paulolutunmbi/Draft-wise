import { BatchDetail } from "@/components/batch-detail";

export const metadata = { title: "Your papers · Draftwise" };

export default async function BatchPage({ params }: PageProps<"/batches/[id]">) {
  const { id } = await params;
  return <BatchDetail id={id} />;
}
