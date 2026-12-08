import { Document, Font, Image, Page, StyleSheet, Text, View, renderToBuffer } from "@react-pdf/renderer";
import { CHART_PRINT_WIDTH_IN, CHART_SIZE, renderBarChartPng } from "@/lib/charts/barChart";
import { columnWeights } from "@/lib/paper/exhibits";
import type { FigureView, PaperView, TableView } from "@/lib/paper/view";

// APA papers aren't hyphenated; react-pdf hyphenates by default.
Font.registerHyphenationCallback((word) => [word]);

/**
 * APA 7 student-paper layout rendered with @react-pdf/renderer (pure Node, no headless browser),
 * so it runs inside a normal serverless function on Vercel or any Node host.
 *
 * Uses the PDF standard Times fonts (no font files to ship). These only cover the WinAnsi
 * (Latin-1 + typographic punctuation) range, so other characters are transliterated.
 */

const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
const FALLBACKS: Record<string, string> = { ł: "l", Ł: "L", đ: "d", Đ: "D", ı: "i", ħ: "h", "‐": "-", "‑": "-", "′": "'", "″": '"', "−": "-", "≤": "<=", "≥": ">=", "≈": "~", "×": "x", " ": " " };
const ok = (c: string) => {
  const n = c.codePointAt(0)!;
  return (n >= 0x20 && n <= 0x7e) || (n >= 0xa0 && n <= 0xff) || n === 0x0a || WIN_ANSI_EXTRA.has(c);
};

export function pdfSafe(s: string): string {
  let out = "";
  for (const c of s) {
    if (ok(c)) out += c;
    else if (FALLBACKS[c]) out += FALLBACKS[c];
    else {
      const folded = c.normalize("NFKD").replace(/[̀-ͯ]/g, "");
      out += folded && [...folded].every(ok) ? folded : "?";
    }
  }
  return out;
}

const styles = StyleSheet.create({
  page: { fontFamily: "Times-Roman", fontSize: 12, lineHeight: 2, paddingTop: 54, paddingBottom: 72, paddingHorizontal: 72 },
  pageNumber: { position: "absolute", top: 36, right: 72, fontSize: 12 },
  titleBlock: { marginTop: 160, textAlign: "center" },
  title: { fontFamily: "Times-Roman", fontWeight: "bold", textAlign: "center" },
  centerLine: { textAlign: "center" },
  heading1: { fontWeight: "bold", textAlign: "center" },
  heading2: { fontWeight: "bold" },
  para: { textIndent: 36, textAlign: "left" },
  abstractPara: { textAlign: "left" },
  keywords: { textIndent: 36 },
  // Hanging indent: react-pdf ignores padding on Text here, but honours margin + negative indent.
  reference: { marginLeft: 36, textIndent: -36 },
  italic: { fontStyle: "italic" },
  // APA tables: "Table n" in bold, title in italics, horizontal rules only; cells single-spaced.
  label: { fontWeight: "bold" },
  table: { marginTop: 6, borderTopWidth: 1, borderBottomWidth: 1, borderColor: "#000" },
  headRow: { flexDirection: "row", borderBottomWidth: 1, borderColor: "#000" },
  row: { flexDirection: "row" },
  cell: { paddingVertical: 3, paddingHorizontal: 4, fontSize: 10, lineHeight: 1.25 },
  headCell: { paddingVertical: 3, paddingHorizontal: 4, fontSize: 10, lineHeight: 1.25, fontWeight: "bold" },
  note: { marginTop: 6 },
  figure: { marginTop: 6 },
});

function Note({ text }: { text?: string }) {
  return text ? (
    <Text style={styles.note}>
      <Text style={styles.italic}>Note. </Text>
      {pdfSafe(text)}
    </Text>
  ) : null;
}

function PdfTable({ table, newPage }: { table: TableView; newPage: boolean }) {
  const widths = columnWeights(table).map((w) => `${(w * 100).toFixed(2)}%`);
  return (
    <View break={newPage}>
      <Text style={styles.label}>Table {table.number}</Text>
      <Text style={styles.italic}>{pdfSafe(table.title)}</Text>
      <View style={styles.table}>
        <View style={styles.headRow} fixed>
          {table.columns.map((c, i) => (
            <Text key={i} style={[styles.headCell, { width: widths[i] }]}>
              {pdfSafe(c)}
            </Text>
          ))}
        </View>
        {table.rows.map((r, j) => (
          <View key={j} style={styles.row} wrap={false}>
            {r.map((c, i) => (
              <Text key={i} style={[styles.cell, { width: widths[i] }]}>
                {pdfSafe(c)}
              </Text>
            ))}
          </View>
        ))}
      </View>
      <Note text={table.note} />
    </View>
  );
}

function PdfFigure({ figure, newPage }: { figure: FigureView; newPage: boolean }) {
  const width = CHART_PRINT_WIDTH_IN * 72;
  const png = Buffer.from(renderBarChartPng(figure.chart));
  return (
    <View break={newPage}>
      <Text style={styles.label}>Figure {figure.number}</Text>
      <Text style={styles.italic}>{pdfSafe(figure.title)}</Text>
      {/* eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image has no alt; the caption and note describe it */}
      <Image style={[styles.figure, { width, height: (width * CHART_SIZE.height) / CHART_SIZE.width }]} src={{ data: png, format: "png" }} />
      <Note text={figure.note} />
    </View>
  );
}

function PageNumber() {
  return <Text style={styles.pageNumber} fixed render={({ pageNumber }) => String(pageNumber)} />;
}

export function PaperDocument({ paper }: { paper: PaperView }) {
  const title = pdfSafe(paper.title ?? paper.options.topic);
  const date = new Date(paper.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  return (
    <Document title={title} author={paper.options.author ? pdfSafe(paper.options.author) : undefined} creator="Draftwise" producer="Draftwise">
      {/* Title page */}
      <Page size="LETTER" style={styles.page}>
        <PageNumber />
        <View style={styles.titleBlock}>
          <Text style={styles.title}>{title}</Text>
          <Text> </Text>
          {paper.options.author ? <Text style={styles.centerLine}>{pdfSafe(paper.options.author)}</Text> : null}
          {paper.options.affiliation ? <Text style={styles.centerLine}>{pdfSafe(paper.options.affiliation)}</Text> : null}
          <Text style={styles.centerLine}>{date}</Text>
        </View>
      </Page>

      {/* Abstract */}
      {paper.abstract ? (
        <Page size="LETTER" style={styles.page}>
          <PageNumber />
          <Text style={styles.heading1}>Abstract</Text>
          <Text style={styles.abstractPara}>{pdfSafe(paper.abstract)}</Text>
          {paper.keywords.length ? (
            <Text style={styles.keywords}>
              <Text style={styles.italic}>Keywords: </Text>
              {pdfSafe(paper.keywords.join(", "))}
            </Text>
          ) : null}
        </Page>
      ) : null}

      {/* Body */}
      <Page size="LETTER" style={styles.page}>
        <PageNumber />
        <Text style={styles.title}>{title}</Text>
        {paper.sections.map((s, i) => (
          <View key={i}>
            <Text style={styles.heading1} minPresenceAhead={48}>
              {pdfSafe(s.heading)}
            </Text>
            {s.blocks.map((b, j) =>
              b.type === "h" ? (
                <Text key={j} style={styles.heading2} minPresenceAhead={48}>
                  {pdfSafe(b.text)}
                </Text>
              ) : (
                <Text key={j} style={styles.para}>
                  {pdfSafe(b.text)}
                </Text>
              ),
            )}
          </View>
        ))}
      </Page>

      {/* References */}
      {paper.references.length ? (
        <Page size="LETTER" style={styles.page}>
          <PageNumber />
          <Text style={styles.heading1}>References</Text>
          {paper.references.map((r) => (
            <Text key={r.key} style={styles.reference}>
              {/* Plain runs must be raw strings: a nested <Text> as first child breaks the hanging indent. */}
              {r.runs.map((run, k) =>
                run.italic ? (
                  <Text key={k} style={styles.italic}>
                    {pdfSafe(run.text)}
                  </Text>
                ) : (
                  pdfSafe(run.text)
                ),
              )}
            </Text>
          ))}
        </Page>
      ) : null}

      {/* Tables, then figures, each on its own page after the references (APA 7 §7.6 option). */}
      {paper.tables.length || paper.figures.length ? (
        <Page size="LETTER" style={styles.page}>
          <PageNumber />
          {paper.tables.map((t, i) => (
            <PdfTable key={`t${t.number}`} table={t} newPage={i > 0} />
          ))}
          {paper.figures.map((f, i) => (
            <PdfFigure key={`f${f.number}`} figure={f} newPage={paper.tables.length > 0 || i > 0} />
          ))}
        </Page>
      ) : null}
    </Document>
  );
}

export async function renderPaperPdf(paper: PaperView): Promise<Uint8Array> {
  const buf = await renderToBuffer(<PaperDocument paper={paper} />);
  return new Uint8Array(buf);
}
