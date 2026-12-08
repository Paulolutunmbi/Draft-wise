import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCitationIndex, formatParenthetical, formatReferenceAuthors, initials, runsToPlain } from "@/lib/scholarly/apa";
import { normalizeDoi, splitName } from "@/lib/scholarly/normalize";
import { rebuildAbstract } from "@/lib/scholarly/openalex";
import { dedupeRecords, rankRecords } from "@/lib/scholarly/aggregator";
import { parseApaReference } from "@/lib/scholarly/userRefs";
import { checkCitations, renderCitations, repairCitations, stripInvalidCitations, toBlocks } from "@/lib/paper/citations";
import type { ScholarlyRecord } from "@/lib/scholarly/types";

const src = (key: string, family: string[], year: number, title: string, extra: Partial<ScholarlyRecord> = {}) => ({
  key,
  title,
  year,
  authors: family.map((f) => ({ family: f, given: "Alex B." })),
  venue: "Journal of Tests",
  volume: "12",
  issue: "3",
  pages: "45–67",
  doi: `10.1000/${key.toLowerCase()}`,
  providers: ["crossref" as const],
  ...extra,
});

const sources = [
  src("S1", ["Smith"], 2020, "Remote work and well-being"),
  src("S2", ["Lee", "Park"], 2019, "Productivity at home"),
  src("S3", ["García", "Chen", "Okafor"], 2021, "Hybrid teams"),
  src("S4", ["Smith"], 2020, "A second Smith paper"),
];
const index = buildCitationIndex(sources);

describe("normalize", () => {
  it("normalises DOIs", () => {
    assert.equal(normalizeDoi("https://doi.org/10.1037/ABC.123."), "10.1037/abc.123");
    assert.equal(normalizeDoi("doi: 10.1000/xyz"), "10.1000/xyz");
    assert.equal(normalizeDoi("not a doi"), undefined);
  });
  it("splits names with particles", () => {
    assert.deepEqual(splitName("Jean-Paul van der Berg"), { family: "van der Berg", given: "Jean-Paul" });
    assert.deepEqual(splitName("Doe, Jane"), { family: "Doe", given: "Jane" });
  });
});

describe("openalex", () => {
  it("rebuilds inverted-index abstracts", () => {
    assert.equal(rebuildAbstract({ Hello: [0], world: [1, 3], big: [2] }), "Hello world big world");
    assert.equal(rebuildAbstract(null), undefined);
  });
});

describe("apa", () => {
  it("formats initials", () => {
    assert.equal(initials("John Andrew"), "J. A.");
    assert.equal(initials("Jean-Paul"), "J.-P.");
    assert.equal(initials("J.A."), "J. A.");
  });
  it("formats author lists", () => {
    assert.equal(formatReferenceAuthors([{ family: "Smith", given: "Jo" }]), "Smith, J.");
    assert.equal(formatReferenceAuthors([{ family: "A", given: "B" }, { family: "C", given: "D" }]), "A, B., & C, D.");
    const many = Array.from({ length: 22 }, (_, i) => ({ family: `F${i}`, given: "G" }));
    assert.match(formatReferenceAuthors(many), /F18, G\., \. \. \. F21, G\.$/);
  });
  it("formats a journal reference", () => {
    assert.equal(
      index.get("S2")!.referencePlain,
      "Lee, A. B., & Park, A. B. (2019). Productivity at home. Journal of Tests, 12(3), 45–67. https://doi.org/10.1000/s2",
    );
    assert.deepEqual(
      index.get("S2")!.reference.filter((r) => r.italic).map((r) => r.text),
      ["Journal of Tests, 12"],
    );
  });
  it("builds in-text citations and disambiguates same author-year", () => {
    assert.equal(index.get("S2")!.parenthetical, "Lee & Park, 2019");
    assert.equal(index.get("S2")!.narrative, "Lee and Park (2019)");
    assert.equal(index.get("S3")!.parenthetical, "García et al., 2021");
    // "A second Smith paper" sorts before "Remote work…" -> a, b
    assert.equal(index.get("S4")!.yearLabel, "2020a");
    assert.equal(index.get("S1")!.yearLabel, "2020b");
    assert.match(index.get("S1")!.referencePlain, /\(2020b\)/);
  });
  it("orders multiple works alphabetically", () => {
    assert.equal(formatParenthetical([index.get("S3")!, index.get("S2")!]), "(García et al., 2021; Lee & Park, 2019)");
  });
  it("formats books with italic titles", () => {
    const b = buildCitationIndex([{ ...src("B1", ["Doe"], 2018, "A book"), venue: undefined, type: "book", publisher: "Big Press" }]);
    assert.equal(runsToPlain(b.get("B1")!.reference), "Doe, A. B. (2018). A book. Big Press. https://doi.org/10.1000/b1");
    assert.equal(b.get("B1")!.reference[1].italic, true);
  });
});

describe("citations", () => {
  it("renders markers as APA", () => {
    const out = renderCitations("Work matters [S2]. [@S3] argue otherwise [S1; S2].", index);
    assert.equal(out, "Work matters (Lee & Park, 2019). García et al. (2021) argue otherwise (Lee & Park, 2019; Smith, 2020b).");
  });
  it("accepts valid markers and matching hand-typed citations", () => {
    const c = checkCitations("A [S1]. B (Lee & Park, 2019). García et al. (2021) found.", index);
    assert.deepEqual(c.invalid, []);
    assert.deepEqual([...c.citedKeys].sort(), ["S1", "S2", "S3"]);
  });
  it("flags unknown keys, malformed markers and invented citations", () => {
    const c = checkCitations("A [S9]. B (S2). C (Brown, 2018). D Jones et al. (2017) said.", index);
    assert.equal(c.invalid.length, 4, c.invalid.join("\n"));
  });
  it("ignores non-citation parentheses", () => {
    const c = checkCitations("Between 2010 and 2020 (a decade), growth (in 2019) slowed.", index);
    assert.deepEqual(c.invalid, []);
  });
  it("strips invalid citations as a last resort", () => {
    const out = stripInvalidCitations("A [S1; S9]. B [S9]. C (Brown, 2018; Lee & Park, 2019).", index);
    assert.equal(out, "A [S1]. B. C (Lee & Park, 2019).");
  });
  it("repairs mis-bracketed markers and drops unknown keys next to valid ones, without a rewrite", () => {
    const out = repairCitations("A (S2). B [S 3]. C (S1; @S2). D [S1; S9]. E [S9]. F (Brown, 2018). G (see S2 and others).", index);
    assert.equal(out, "A [S2]. B [S3]. C [S1; @S2]. D [S1]. E [S9]. F (Brown, 2018). G (see S2 and others).");
    // What it can't fix safely is left for the validator: a lone unknown key, an invented citation, prose.
    assert.equal(checkCitations(out, index).invalid.length, 3);
  });
  it("never turns a marker with an unknown key into a citation", () => {
    assert.equal(repairCitations("X (S9). Y (S2; S9).", index), "X (S9). Y (S2; S9).");
  });
  it("splits blocks and subheadings", () => {
    assert.deepEqual(toBlocks("### Sub\nPara one\ncontinues.\n\n**Bold** text."), [
      { type: "h", text: "Sub" },
      { type: "p", text: "Para one continues." },
      { type: "p", text: "Bold text." },
    ]);
  });
});

describe("aggregator", () => {
  const rec = (title: string, extra: Partial<ScholarlyRecord> = {}): ScholarlyRecord => ({
    title,
    authors: [{ family: "X" }],
    year: 2020,
    providers: ["openalex"],
    ...extra,
  });
  it("dedupes by DOI and title, keeping distinct DOIs apart", () => {
    const out = dedupeRecords([
      rec("Remote work and employee well-being", { doi: "10.1/a", providerRank: 0.9 }),
      rec("Remote Work and Employee Well-Being!", { abstract: "abc", providers: ["semanticscholar"] }),
      rec("Other", { doi: "10.1/a" }),
      rec("Remote work and employee well-being", { doi: "10.1/b" }),
    ]);
    assert.equal(out.length, 2);
    assert.equal(out[0].abstract, "abc");
    assert.deepEqual(out[0].providers.sort(), ["openalex", "semanticscholar"]);
  });
  it("ranks relevant, recent work first", () => {
    const ranked = rankRecords(
      [rec("Medieval pottery", { year: 1990, providerRank: 0.5 }), rec("Remote work well-being", { year: 2023, providerRank: 0.5 })],
      "remote work well-being",
      2026,
    );
    assert.equal(ranked[0].title, "Remote work well-being");
  });
});

describe("user references", () => {
  it("parses an APA reference", () => {
    const r = parseApaReference("Smith, J. A., & Lee, K. (2021). Working from home: A review. Journal of Work, 12(3), 45-67.");
    assert.ok(r);
    assert.equal(r.year, 2021);
    assert.deepEqual(r.authors.map((a) => a.family), ["Smith", "Lee"]);
    assert.equal(r.title, "Working from home: A review");
    assert.equal(r.venue, "Journal of Work");
    assert.equal(r.pages, "45–67");
  });
});
