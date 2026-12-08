// Download filenames from the paper title (isomorphic).
import type { PaperView } from "./view";

const ILLEGAL = /[\/:*?"<>|\u0000-\u001f\u007f]+/g;

/**
 * The title made safe as a filename on Windows, macOS and Linux: no path separators, reserved
 * characters or control characters, whitespace collapsed, no trailing dots, at most `maxLength`
 * characters (cut at a word boundary when one is near). Unicode letters (ł, ö, é…) are kept.
 */
export function sanitizeFilename(title: string, fallback = "paper", maxLength = 120): string {
  let cleaned = title.normalize("NFC").replace(ILLEGAL, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length > maxLength) {
    const cut = cleaned.slice(0, maxLength);
    const space = cut.lastIndexOf(" ");
    cleaned = space > maxLength * 0.6 ? cut.slice(0, space) : cut;
  }
  cleaned = cleaned.replace(/[. ,;:-]+$/, "").trim();
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(cleaned) || !cleaned ? fallback : cleaned;
}

/** ASCII-only slug for the legacy `filename=` parameter and for ZIP entries. */
export function asciiSlug(title: string, fallback = "paper"): string {
  return (
    title
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/ł/g, "l")
      .replace(/Ł/g, "L")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || fallback
  );
}

export const paperTitle = (p: Pick<PaperView, "title" | "options">) => p.title ?? p.options.topic;

/**
 * Content-Disposition for a download: an ASCII fallback plus the full sanitised title as UTF-8
 * (RFC 6266 / 5987), so browsers save "Wpływ pracy zdalnej….docx" with its real characters.
 */
export function attachmentHeader(title: string, ext: string): string {
  const ascii = asciiSlug(title);
  const full = `${sanitizeFilename(title)}.${ext}`;
  return `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(full).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
