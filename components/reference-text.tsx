import type { TextRun } from "@/lib/scholarly/apa";

/** Renders an APA reference, italicising journal names, volumes and book titles; links the DOI. */
export function ReferenceText({ runs }: { runs: TextRun[] }) {
  return (
    <>
      {runs.map((r, i) => {
        if (r.italic) return <i key={i}>{r.text}</i>;
        const parts = r.text.split(/(https?:\/\/\S+)/g);
        return (
          <span key={i}>
            {parts.map((part, j) =>
              /^https?:\/\//.test(part) ? (
                <a key={j} href={part} target="_blank" rel="noreferrer" className="break-all text-primary underline-offset-2 hover:underline">
                  {part}
                </a>
              ) : (
                part
              ),
            )}
          </span>
        );
      })}
    </>
  );
}
