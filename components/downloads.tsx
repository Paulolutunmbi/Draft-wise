"use client";

import { FileArchive, FileDown, FileType } from "lucide-react";
import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ZIP_FORMAT_LABELS, ZIP_FORMATS, type ZipFormat } from "@/lib/paper/types";

/** "Download PDF" and "Download Word (.docx)" for one finished paper. */
export function PaperDownloads({ id, size = "sm", stacked = false }: { id: string; size?: "sm" | "lg"; stacked?: boolean }) {
  return (
    <div className={stacked ? "flex flex-col gap-2" : "flex flex-wrap gap-2"}>
      <a href={`/api/papers/${id}/pdf`} className={buttonVariants({ size })}>
        <FileDown className="size-4" /> Download PDF
      </a>
      <a href={`/api/papers/${id}/docx`} className={buttonVariants({ size, variant: "outline" })}>
        <FileType className="size-4" /> Download Word (.docx)
      </a>
    </div>
  );
}

/** "Download all as ZIP" with a choice of PDF only, Word only, or both. */
export function ZipDownload({ ids, label = "Download all as ZIP" }: { ids: string[]; label?: string }) {
  const [format, setFormat] = useState<ZipFormat>("both");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select items={ZIP_FORMAT_LABELS} value={format} onValueChange={(v) => setFormat(v as ZipFormat)}>
        <SelectTrigger className="w-40" aria-label="Files in the ZIP">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ZIP_FORMATS.map((f) => (
            <SelectItem key={f} value={f}>
              {ZIP_FORMAT_LABELS[f]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {ids.length ? (
        <a href={`/api/export/zip?${new URLSearchParams({ ids: ids.join(","), format })}`} className={buttonVariants({ variant: "outline" })}>
          <FileArchive className="size-4" /> {label}
        </a>
      ) : (
        <Button variant="outline" disabled>
          <FileArchive className="size-4" /> {label}
        </Button>
      )}
    </div>
  );
}
