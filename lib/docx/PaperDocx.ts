import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  ImageRun,
  LineRuleType,
  Packer,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableLayoutType,
  TableRow,
  TextRun,
  WidthType,
  type IParagraphOptions,
} from "docx";
import { CHART_PRINT_WIDTH_IN, CHART_SIZE, renderBarChartPng } from "@/lib/charts/barChart";
import { columnWeights } from "@/lib/paper/exhibits";
import { paperTitle } from "@/lib/paper/filename";
import type { FigureView, PaperView, TableView } from "@/lib/paper/view";

/**
 * Editable Word version of a paper, built with the `docx` package (plain Node, no Word needed) from
 * the same PaperView the PDF renders, in the same order: title page, abstract, body, references,
 * tables, figures.
 *
 * Times New Roman 10 pt, double-spaced, US Letter with 1″ margins. Headings use Word's built-in
 * Title / Heading 1 / Heading 2 styles, so they show in the Navigation Pane. The page number sits
 * in the footer. Text is written as-is in UTF-8 (unlike the PDF's standard fonts, nothing is
 * transliterated), and every script slot of the font is set, so ł, ö, é stay Times New Roman.
 */

const FONT = "Times New Roman";
const FONT_ALL_SCRIPTS = { ascii: FONT, hAnsi: FONT, cs: FONT, eastAsia: FONT };
const SIZE = 20; // half-points: 10 pt
const DOUBLE = { line: 480, lineRule: LineRuleType.AUTO, before: 0, after: 0 };
const SINGLE = { line: 240, lineRule: LineRuleType.AUTO, before: 0, after: 0 };
const HALF_INCH = 720; // twips
const PAGE = { width: 12240, height: 15840, margin: 1440 }; // Letter, 1″ margins (twips)
const TEXT_WIDTH = PAGE.width - 2 * PAGE.margin;
const BLACK = "000000";

const run = (text: string, opts: { bold?: boolean; italics?: boolean } = {}) => new TextRun({ text, ...opts });
const para = (children: (TextRun | ImageRun)[], opts: Omit<IParagraphOptions, "children"> = {}) => new Paragraph({ ...opts, children });

function note(text?: string): Paragraph[] {
  return text ? [para([run("Note. ", { italics: true }), run(text)])] : [];
}

/** APA table caption: "Table n" in bold, then the title in italics on its own line. */
function caption(label: string, title: string, pageBreakBefore: boolean): Paragraph[] {
  return [
    para([run(label, { bold: true })], { style: "Caption", pageBreakBefore, keepNext: true }),
    para([run(title, { italics: true })], { style: "Caption", keepNext: true }),
  ];
}

const RULE = { style: BorderStyle.SINGLE, size: 8, color: BLACK };
const NONE = { style: BorderStyle.NONE, size: 0, color: "auto" };

function wordTable(table: TableView, pageBreakBefore: boolean): (Paragraph | Table)[] {
  const widths = columnWeights(table).map((w) => Math.round(w * TEXT_WIDTH));
  const cell = (text: string, i: number, header: boolean) =>
    new TableCell({
      width: { size: widths[i], type: WidthType.DXA },
      margins: { top: 40, bottom: 40, left: 80, right: 80 },
      borders: header ? { bottom: RULE } : undefined,
      children: [para([run(text, { bold: header })], { style: "TableText" })],
    });
  return [
    ...caption(`Table ${table.number}`, table.title, pageBreakBefore),
    new Table({
      width: { size: TEXT_WIDTH, type: WidthType.DXA },
      columnWidths: widths,
      layout: TableLayoutType.FIXED,
      // APA: horizontal rules only (top, under the header, bottom).
      borders: { top: RULE, bottom: RULE, left: NONE, right: NONE, insideHorizontal: NONE, insideVertical: NONE },
      rows: [
        new TableRow({ tableHeader: true, cantSplit: true, children: table.columns.map((c, i) => cell(c, i, true)) }),
        ...table.rows.map((r) => new TableRow({ cantSplit: true, children: r.map((c, i) => cell(c, i, false)) })),
      ],
    }),
    ...note(table.note),
  ];
}

function wordFigure(figure: FigureView, pageBreakBefore: boolean): Paragraph[] {
  const width = CHART_PRINT_WIDTH_IN * 96; // ImageRun sizes are pixels at 96 per inch
  const height = Math.round((width * CHART_SIZE.height) / CHART_SIZE.width);
  return [
    ...caption(`Figure ${figure.number}`, figure.title, pageBreakBefore),
    para(
      [
        new ImageRun({
          type: "png",
          data: renderBarChartPng(figure.chart),
          transformation: { width, height },
          altText: { name: `Figure ${figure.number}`, title: figure.title, description: figure.alt },
        }),
      ],
      { keepNext: !!figure.note, spacing: SINGLE },
    ),
    ...note(figure.note),
  ];
}

export function buildPaperDocument(paper: PaperView): Document {
  const title = paperTitle(paper);
  const date = new Date(paper.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  const o = paper.options;
  const children: (Paragraph | Table)[] = [];

  // Title page
  children.push(para([run(title)], { heading: HeadingLevel.TITLE, spacing: { ...DOUBLE, before: 4 * 480 } }));
  children.push(para([]));
  if (o.author) children.push(para([run(o.author)], { alignment: AlignmentType.CENTER }));
  if (o.affiliation) children.push(para([run(o.affiliation)], { alignment: AlignmentType.CENTER }));
  children.push(para([run(date)], { alignment: AlignmentType.CENTER }));

  // Abstract
  if (paper.abstract) {
    children.push(para([run("Abstract")], { heading: HeadingLevel.HEADING_1, pageBreakBefore: true }));
    children.push(para([run(paper.abstract)]));
    if (paper.keywords.length) {
      children.push(para([run("Keywords: ", { italics: true }), run(paper.keywords.join(", "))], { indent: { firstLine: HALF_INCH } }));
    }
  }

  // Body: the title again (bold, centred, as APA repeats it), then the sections.
  children.push(para([run(title, { bold: true })], { alignment: AlignmentType.CENTER, pageBreakBefore: true }));
  for (const s of paper.sections) {
    children.push(para([run(s.heading)], { heading: HeadingLevel.HEADING_1 }));
    for (const b of s.blocks) {
      children.push(b.type === "h" ? para([run(b.text)], { heading: HeadingLevel.HEADING_2 }) : para([run(b.text)], { indent: { firstLine: HALF_INCH } }));
    }
  }

  // References: hanging indent, italic runs as APA requires (journal, volume, book titles).
  if (paper.references.length) {
    children.push(para([run("References")], { heading: HeadingLevel.HEADING_1, pageBreakBefore: true }));
    for (const r of paper.references) {
      children.push(para(r.runs.map((x) => run(x.text, { italics: !!x.italic })), { indent: { left: HALF_INCH, hanging: HALF_INCH } }));
    }
  }

  // Tables, then figures, each starting a new page (same placement as the PDF).
  paper.tables.forEach((t) => children.push(...wordTable(t, true)));
  paper.figures.forEach((f) => children.push(...wordFigure(f, true)));

  const heading = (alignment: (typeof AlignmentType)[keyof typeof AlignmentType]) => ({
    run: { font: FONT_ALL_SCRIPTS, size: SIZE, bold: true, italics: false, color: BLACK },
    paragraph: { alignment, spacing: DOUBLE, keepNext: true, keepLines: true },
  });

  return new Document({
    title,
    creator: o.author || "Draftwise",
    description: `APA 7 paper generated by Draftwise: ${o.topic}`,
    keywords: paper.keywords.join(", "),
    styles: {
      default: {
        document: { run: { font: FONT_ALL_SCRIPTS, size: SIZE, color: BLACK }, paragraph: { spacing: DOUBLE } },
        title: heading(AlignmentType.CENTER),
        heading1: heading(AlignmentType.CENTER),
        heading2: heading(AlignmentType.LEFT),
      },
      paragraphStyles: [
        {
          id: "Caption",
          name: "Caption",
          basedOn: "Normal",
          next: "Normal",
          quickFormat: true,
          run: { font: FONT_ALL_SCRIPTS, size: SIZE, italics: false, bold: false, color: BLACK },
          paragraph: { spacing: DOUBLE, keepNext: true },
        },
        {
          id: "TableText",
          name: "Table Text",
          basedOn: "Normal",
          run: { font: FONT_ALL_SCRIPTS, size: SIZE },
          paragraph: { spacing: SINGLE },
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: PAGE.width, height: PAGE.height },
            margin: { top: PAGE.margin, bottom: PAGE.margin, left: PAGE.margin, right: PAGE.margin },
          },
        },
        footers: {
          default: new Footer({
            children: [para([new TextRun({ children: [PageNumber.CURRENT] })], { alignment: AlignmentType.CENTER, spacing: SINGLE })],
          }),
        },
        children,
      },
    ],
  });
}

export async function renderPaperDocx(paper: PaperView): Promise<Uint8Array> {
  return new Uint8Array(await Packer.toBuffer(buildPaperDocument(paper)));
}
