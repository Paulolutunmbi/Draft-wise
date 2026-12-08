/**
 * Word export: build a .docx from a sample finished paper (through the same toPaperView the PDF
 * uses), unzip it, and check headings, tables, references, Unicode, figures, styles and footer.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import JSZip from "jszip";
import type { PaperRecord } from "@/lib/models/Paper";
import type { PaperView } from "@/lib/paper/view";
import type { KeyedSource } from "@/lib/scholarly/types";

const source = (n: number, authors: KeyedSource["authors"], year: number, venue: string): KeyedSource => ({
  key: `S${n}`,
  title: `Study ${n} of remote work and well-being`,
  authors,
  year,
  venue,
  volume: String(n),
  issue: "2",
  pages: "10-20",
  doi: `10.1000/s${n}`,
  type: "journal-article",
  providers: ["crossref"],
  verifiedVia: "crossref",
  origin: "search",
  score: 1,
});

const sources: KeyedSource[] = [
  source(1, [{ family: "Łukasiewicz-Wójcik", given: "Zofia" }], 2019, "Journal of Telework Studies"),
  source(2, [{ family: "Müller", given: "Jörg" }, { family: "Éclair", given: "Amélie" }], 2021, "Arbeit & Gesundheit"),
  source(3, [{ family: "Smith", given: "Ann" }, { family: "Lee", given: "Kim" }, { family: "Park", given: "Jo" }], 2021, "Work & Stress"),
];

const record = {
  _id: "000000000000000000000042",
  options: { topic: "Remote work and well-being", paperType: "literature-review", level: "undergraduate", length: "short", sourceCount: 3, author: "Zofia Łukasiewicz", affiliation: "Uniwersytet Łódzki" },
  status: "done",
  stage: "done",
  progress: 100,
  message: "Paper ready",
  log: [],
  lockedUntil: null,
  failures: 0,
  sources,
  title: "Remote Work, Well-Being and Żółć: A Review",
  keywords: ["remote work", "well-being"],
  abstract: "This review synthesises research on remote work and well-being across three verified studies.",
  sections: [
    { heading: "Introduction", purpose: "", sourceKeys: ["S1"], targetWords: 100, content: "Remote work has grown [S1].\n\nIt matters [S1; S2].", status: "done", attempts: 1, revisions: 0, issues: [], mustCite: [] },
    { heading: "Discussion", purpose: "", sourceKeys: ["S2", "S3"], targetWords: 100, content: "### Benefits\n\n[@S2] report gains [S3].", status: "done", attempts: 1, revisions: 0, issues: [], mustCite: [] },
  ],
  references: ["S1", "S2", "S3"],
  warnings: [],
  createdAt: new Date("2026-03-01T12:00:00Z"),
  updatedAt: new Date("2026-03-01T12:00:00Z"),
} as unknown as PaperRecord;

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Paragraphs of document.xml as { style, text, xml }. */
function paragraphs(xml: string) {
  return [...xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)].map((m) => ({
    style: /<w:pStyle w:val="([^"]+)"/.exec(m[1])?.[1],
    text: unescape([...m[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((t) => t[1]).join("")),
    xml: m[1],
  }));
}

describe("Word (.docx) export", () => {
  let view: PaperView;
  let zip: JSZip;
  let doc: string;
  let paras: ReturnType<typeof paragraphs>;

  before(async () => {
    const { toPaperView } = await import("@/lib/paper/serialize");
    const { renderPaperDocx } = await import("@/lib/docx/PaperDocx");
    view = toPaperView(record);
    const bytes = await renderPaperDocx(view);
    assert.equal(bytes[0], 0x50); // "PK": a ZIP container
    zip = await JSZip.loadAsync(bytes);
    doc = await zip.file("word/document.xml")!.async("string");
    paras = paragraphs(doc);
  });

  it("uses the same section order as the PDF, with real Title / Heading 1 / Heading 2 styles", () => {
    const headings = paras.filter((p) => p.style && /^(Title|Heading\d)$/.test(p.style)).map((p) => `${p.style}:${p.text}`);
    assert.deepEqual(headings, [
      "Title:Remote Work, Well-Being and Żółć: A Review",
      "Heading1:Abstract",
      "Heading1:Introduction",
      "Heading1:Discussion",
      "Heading2:Benefits",
      "Heading1:References",
    ]);
    const order = ["Abstract", "Introduction", "Discussion", "References", "Table 1", "Table 2", "Figure 1"].map((t) => paras.findIndex((p) => p.text === t));
    assert.ok(order.every((i, k) => i > -1 && (k === 0 || i > order[k - 1])), `order: ${order}`);
  });

  it("contains the expected number of real Word tables, with captions", () => {
    assert.equal(view.tables.length, 2);
    assert.equal((doc.match(/<w:tbl>/g) ?? []).length, view.tables.length);
    for (const t of view.tables) {
      const i = paras.findIndex((p) => p.text === `Table ${t.number}`);
      assert.equal(paras[i].style, "Caption");
      assert.equal(paras[i + 1].text, t.title);
      assert.match(paras[i + 1].xml, /<w:i\/>/);
    }
    // Table cells hold editable text, e.g. the per-section citation counts.
    assert.ok(paras.some((p) => p.text === "Characteristics of the Sources Reviewed"));
    assert.ok(paras.some((p) => p.text === "Łukasiewicz-Wójcik"));
    assert.ok(paras.some((p) => p.text === "Total"));
  });

  it("lists every reference with a hanging indent and APA italics", () => {
    assert.equal(view.references.length, 3);
    for (const r of view.references) {
      const p = paras.find((x) => x.text === r.plain);
      assert.ok(p, `missing reference: ${r.plain}`);
      assert.match(p.xml, /<w:ind w:left="720" w:hanging="720"\/>/);
      for (const italic of r.runs.filter((x) => x.italic)) {
        assert.ok(p.xml.includes("<w:i/>"), `no italics in ${r.plain}`);
        assert.ok(italic.text.trim().length > 0);
      }
    }
  });

  it("keeps non-ASCII names intact (title page, references, document properties)", async () => {
    assert.ok(paras.some((p) => p.text === "Zofia Łukasiewicz"));
    assert.ok(paras.some((p) => p.text === "Uniwersytet Łódzki"));
    assert.ok(paras.some((p) => p.text.startsWith("Łukasiewicz-Wójcik, Z. (2019).")));
    assert.ok(paras.some((p) => p.text.startsWith("Müller, J., & Éclair, A. (2021).")));
    assert.ok(doc.includes("Łukasiewicz-Wójcik"), "raw UTF-8 in document.xml");
    const core = await zip.file("docProps/core.xml")!.async("string");
    assert.ok(core.includes("Zofia Łukasiewicz"));
  });

  it("renders the in-text citations, not the [S1] markers", () => {
    const body = paras.map((p) => p.text).join("\n");
    assert.ok(!/\[@?S\d/.test(body));
    assert.ok(body.includes("(Łukasiewicz-Wójcik, 2019)"));
  });

  it("embeds the figure as a PNG with a caption and alt text", async () => {
    const media = Object.keys(zip.files).filter((f) => f.startsWith("word/media/"));
    assert.equal(media.length, 1);
    const png = await zip.file(media[0])!.async("uint8array");
    assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const i = paras.findIndex((p) => p.text === "Figure 1");
    assert.equal(paras[i].style, "Caption");
    assert.equal(paras[i + 1].text, "Publication Years of the Sources Reviewed");
    assert.match(paras[i + 2].xml, /<w:drawing>/);
    assert.match(doc, /descr="Bar chart of sources by publication year: 2019: 1; 2020: 0; 2021: 2\."/);
  });

  it("is Times New Roman 10 pt, double-spaced, with the page number in the footer", async () => {
    const styles = await zip.file("word/styles.xml")!.async("string");
    assert.match(styles, /<w:rFonts w:ascii="Times New Roman" w:cs="Times New Roman" w:eastAsia="Times New Roman" w:hAnsi="Times New Roman"\/>/);
    assert.match(styles, /<w:sz w:val="20"\/>/);
    assert.match(styles, /w:line="480"/);
    for (const id of ["Title", "Heading1", "Heading2", "Caption"]) assert.match(styles, new RegExp(`w:styleId="${id}"`));
    const footers = Object.keys(zip.files).filter((f) => /^word\/footer\d*\.xml$/.test(f));
    assert.equal(footers.length, 1);
    const footer = await zip.file(footers[0])!.async("string");
    assert.match(footer, /<w:instrText[^>]*>\s*PAGE\s*<\/w:instrText>/);
  });
});

describe("download filenames", () => {
  it("sanitises the title but keeps Unicode letters", async () => {
    const { attachmentHeader, sanitizeFilename, asciiSlug } = await import("@/lib/paper/filename");
    assert.equal(sanitizeFilename('Wpływ: pracy/zdalnej? "na" <zdrowie>| '), "Wpływ pracy zdalnej na zdrowie");
    assert.equal(sanitizeFilename("..."), "paper");
    assert.equal(sanitizeFilename("CON"), "paper");
    assert.equal(sanitizeFilename("a".repeat(300)).length, 120);
    assert.equal(sanitizeFilename("Remote work and well-being in hybrid teams", "paper", 30), "Remote work and well-being in");
    assert.equal(asciiSlug("Łódź & Köln: Ünïcode"), "lodz-koln-unicode");
    const header = attachmentHeader("Żółć / Review", "docx");
    assert.equal(header, `attachment; filename="zolc-review.docx"; filename*=UTF-8''%C5%BB%C3%B3%C5%82%C4%87%20Review.docx`);
  });
});
