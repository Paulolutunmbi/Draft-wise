/**
 * End-to-end pipeline test with all HTTP mocked at the fetch level (OpenAlex, Crossref, doi.org,
 * Groq) and an in-memory stand-in for the Paper collection. The fake LLM misbehaves on purpose:
 * it cites a non-existent source, leaves sources uncited, and puts citations in the abstract.
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { PaperRecord } from "@/lib/models/Paper";

process.env.GROQ_API_KEY = "test-key";
process.env.PAPER_PROVIDER = "groq";
process.env.TOPIC_PROVIDER = "groq";
delete process.env.MONGODB_URI;
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_PAPER_MODEL;
delete process.env.SEMANTIC_SCHOLAR_API_KEY;

// ---------------------------------------------------------------------------- fake HTTP

const works = [1, 2, 3, 4, 5, 6].map((n) => ({
  id: `https://openalex.org/W${n}`,
  doi: `https://doi.org/10.1000/w${n}`,
  display_name: `Remote work study number ${n} on employee well-being`,
  publication_year: 2018 + n,
  type: "article",
  cited_by_count: 10 * n,
  authorships: [{ author: { display_name: `Alex Author${n}` } }, { author: { display_name: `Sam Writer${n}` } }],
  primary_location: { source: { display_name: "Journal of Remote Work" } },
  biblio: { volume: String(n), issue: "1", first_page: "1", last_page: "20" },
  abstract_inverted_index: { This: [0], study: [1], examines: [2], remote: [3], work: [4] },
}));

const calls = { llm: 0, sectionPrompts: [] as string[], models: new Set<string>() };

function llmReply(system: string, user: string): string {
  calls.llm++;
  if (system.includes("plan well-structured")) {
    return JSON.stringify({
      title: "Remote Work and Employee Well-Being: A Review",
      keywords: ["remote work", "well-being"],
      // S5 deliberately unassigned (pipeline must assign it); S9 is bogus and must be dropped.
      sections: [
        { heading: "Introduction", purpose: "Introduce", sourceKeys: ["S1", "S9"], targetWords: 300 },
        { heading: "Discussion", purpose: "Discuss", sourceKeys: ["S2", "S3", "S4"], targetWords: 600 },
        { heading: "Conclusion", purpose: "Conclude", sourceKeys: ["S1"], targetWords: 200 },
      ],
    });
  }
  if (system.includes("concise APA 7 abstracts")) {
    return JSON.stringify({ abstract: `This review synthesises research on remote work [S1] and well-being (Smith, 2019). ${"It finds mixed effects. ".repeat(5)}`, keywords: ["remote work", "well-being", "telework"] });
  }
  const heading = user.match(/Section to write: "([^"]+)"/)?.[1];
  calls.sectionPrompts.push(heading ?? "?");
  if (heading === "Introduction") {
    // First attempt cites a key that does not exist; the retry (which receives feedback) is clean.
    return user.includes("citation problems")
      ? "Remote work has grown rapidly [S1].\n\nThis review examines its effects."
      : "Remote work has grown rapidly [S1]. Some argue it is harmful [S99].";
  }
  if (heading === "Discussion") {
    // Revisions cite S4 when asked but never S5, so S5 must end up pruned.
    return user.includes("CURRENT DRAFT")
      ? "### Benefits\n\n[@S2] report gains [S3]. Flexibility matters [S4]."
      : "### Benefits\n\n[@S2] report gains [S3].";
  }
  return "In sum, remote work reshapes well-being [S1].";
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith("https://api.openalex.org/works")) return json({ meta: { count: works.length }, results: works });
  const cr = url.match(/^https:\/\/api\.crossref\.org\/works\/10\.1000\/w(\d)/);
  if (cr) {
    const n = Number(cr[1]);
    if (n === 6) return json({ status: "error" }, 404); // unresolvable DOI → must be dropped
    const w = works[n - 1];
    return json({
      message: {
        DOI: `10.1000/w${n}`,
        title: [w.display_name],
        author: [
          { family: `Author${n}`, given: "Alex" },
          { family: `Writer${n}`, given: "Sam" },
        ],
        issued: { "date-parts": [[w.publication_year]] },
        "container-title": ["Journal of Remote Work"],
        volume: String(n),
        issue: "1",
        page: "1-20",
        type: "journal-article",
      },
    });
  }
  if (url.startsWith("https://doi.org/")) return new Response("not found", { status: 404 });
  if (url.startsWith("https://api.groq.com/")) {
    const body = JSON.parse(String(init?.body));
    calls.models.add(body.model);
    return json({ choices: [{ message: { content: llmReply(body.messages[0].content, body.messages[1].content) }, finish_reason: "stop" }] });
  }
  throw new Error(`Unexpected fetch: ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------------------- fake persistence

let doc: PaperRecord;

function applyUpdate(update: { $set?: Record<string, unknown>; $push?: { log?: { $each: unknown[] } } }) {
  const target = doc as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(update.$set ?? {})) {
    const m = k.match(/^sections\.(\d+)$/);
    if (m) doc.sections[Number(m[1])] = v as PaperRecord["sections"][number];
    else target[k] = v;
  }
  if (update.$push?.log) doc.log.push(...(update.$push.log.$each as PaperRecord["log"]));
  doc.updatedAt = new Date();
}

describe("generation pipeline (mocked HTTP)", () => {
  let runStep: (p: PaperRecord) => Promise<boolean>;
  let toPaperView: typeof import("@/lib/paper/serialize").toPaperView;
  let paperToMarkdown: typeof import("@/lib/paper/markdown").paperToMarkdown;

  before(async () => {
    const { Paper } = await import("@/lib/models/Paper");
    Object.assign(Paper, { updateOne: async (_filter: unknown, update: Parameters<typeof applyUpdate>[0]) => applyUpdate(update) });
    ({ runStep } = await import("@/lib/paper/pipeline"));
    ({ toPaperView } = await import("@/lib/paper/serialize"));
    ({ paperToMarkdown } = await import("@/lib/paper/markdown"));

    doc = {
      _id: "000000000000000000000001" as unknown as PaperRecord["_id"],
      options: { topic: "How does remote work affect employee well-being?", paperType: "literature-review", level: "undergraduate", length: "short", sourceCount: 5 },
      status: "running",
      stage: "sources",
      progress: 0,
      message: "",
      log: [],
      lockedUntil: null,
      failures: 0,
      sources: [],
      keywords: [],
      sections: [],
      references: [],
      warnings: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  });

  it("runs every stage to a validated paper", async () => {
    let steps = 0;
    while (await runStep(structuredClone(doc))) {
      if (++steps > 40) assert.fail(`pipeline did not terminate; stage=${doc.stage}`);
    }
    assert.equal(doc.status, "done", doc.error);
    assert.equal(doc.stage, "done");
    assert.equal(doc.progress, 100);
  });

  it("verified sources: dropped the unresolvable DOI and keyed the rest", () => {
    assert.equal(doc.sources.length, 5);
    assert.ok(doc.sources.every((s) => s.verifiedVia === "crossref" && s.doi !== "10.1000/w6"));
    assert.deepEqual(doc.sources.map((s) => s.key), ["S1", "S2", "S3", "S4", "S5"]);
  });

  it("outline: dropped bogus keys and assigned every source", () => {
    const assigned = new Set(doc.sections.flatMap((s) => s.sourceKeys));
    assert.ok(!assigned.has("S9"));
    for (const k of ["S1", "S2", "S3", "S4", "S5"]) assert.ok(assigned.has(k), `${k} unassigned`);
  });

  it("wrote the paper with the default Groq paper model", () => {
    assert.deepEqual([...calls.models], ["openai/gpt-oss-120b"]);
  });

  it("regenerated the section with an invalid citation", () => {
    assert.equal(calls.sectionPrompts.filter((h) => h === "Introduction").length, 2);
    assert.ok(!doc.sections[0].content.includes("S99"));
  });

  it("regenerated for coverage, then pruned the source that was never cited", () => {
    assert.equal(doc.sections[1].revisions, 2);
    assert.deepEqual(doc.validation?.prunedKeys, ["S5"]);
    assert.deepEqual(doc.validation?.invalidCitations, []);
    assert.deepEqual(doc.references, ["S1", "S2", "S3", "S4"]);
    assert.equal(doc.validation?.ok, false);
    assert.ok(doc.warnings.some((w) => w.includes("Removed 1 uncited source")));
  });

  it("abstract contains no citations", () => {
    assert.ok(doc.abstract && !/\[S\d|Smith, 2019/.test(doc.abstract), doc.abstract);
  });

  it("view: every rendered citation matches a reference and every reference is cited", () => {
    const view = toPaperView(doc);
    assert.equal(view.references.length, 4);
    const text = view.sections.flatMap((s) => s.blocks.map((b) => b.text)).join("\n");
    assert.ok(!/\[@?S\d/.test(text), "unrendered marker left in text");
    for (const r of view.references) {
      const surname = r.plain.split(",")[0];
      assert.ok(text.includes(surname), `${surname} is in references but never cited`);
    }
    assert.ok(!text.includes("Author5"), "pruned source still cited");
    assert.match(text, /Author2 and Writer2 \(2020\) report gains \(Author3 & Writer3, 2021\)/);
    const md = paperToMarkdown(view);
    assert.match(md, /## References\n\nAuthor1, A\., & Writer1, S\. \(2019\)\. Remote work study number 1 on employee well-being\. \*Journal of Remote Work, 1\*\(1\), 1–20\. https:\/\/doi\.org\/10\.1000\/w1/);
  });
});
