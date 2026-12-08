/**
 * Multi-paper flow: the "Number of papers" selector, how many topics to request, the topic pool's
 * approve / remove / replace logic, and the MAX_CONCURRENT_PAPERS scheduling rules.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clampPaperCount, PAPER_COUNT, stepPaperCount, topicsToRequest } from "@/lib/batch/count";
import { CONCURRENCY, holdsSlot, keepsSlot, parseMaxConcurrent, pickJobsToStart, SLOT_STALE_MS, type SlotJob } from "@/lib/batch/concurrency";
import { addTopics, approve, approvedTopics, createPool, poolStatus, remove, topicKey, unapprove, type TopicIdea } from "@/lib/batch/topicPool";

const topic = (n: number | string): TopicIdea => ({ title: `Topic ${n}`, description: "", searchQuery: `q ${n}`, paperType: "research-paper" });
const topics = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => topic(from + i));
const titles = (ts: TopicIdea[]) => ts.map((t) => t.title);

describe("number of papers selector", () => {
  it("defaults to 3 and stays within 1 to 20", () => {
    assert.deepEqual(PAPER_COUNT, { min: 1, max: 20, default: 3 });
    assert.equal(clampPaperCount(undefined), 3);
    assert.equal(clampPaperCount("abc"), 3);
    assert.equal(clampPaperCount(NaN), 3);
    assert.equal(clampPaperCount(0), 1);
    assert.equal(clampPaperCount(-4), 1);
    assert.equal(clampPaperCount(21), 20);
    assert.equal(clampPaperCount(999), 20);
    assert.equal(clampPaperCount("7"), 7);
    assert.equal(clampPaperCount(4.6), 5);
  });

  it("steps by one without leaving the range", () => {
    assert.equal(stepPaperCount(3, 1), 4);
    assert.equal(stepPaperCount(3, -1), 2);
    assert.equal(stepPaperCount(1, -1), 1);
    assert.equal(stepPaperCount(20, 1), 20);
  });

  it("requests at least requested + 5 topics, and never fewer than 8", () => {
    assert.equal(topicsToRequest(1), 8);
    assert.equal(topicsToRequest(3), 8);
    assert.equal(topicsToRequest(4), 9);
    assert.equal(topicsToRequest(6), 11);
    assert.equal(topicsToRequest(20), 25);
    for (let n = 1; n <= 20; n++) assert.ok(topicsToRequest(n) >= Math.max(n + 5, 8));
  });
});

describe("topic pool: approve, remove and replace", () => {
  it("shows `target` cards and keeps the rest as spares, skipping duplicates", () => {
    const pool = createPool([...topics(1, 11), topic(3), { ...topic(4), title: "  topic  4 " }], 6);
    assert.deepEqual(titles(pool.visible), titles(topics(1, 6)));
    assert.deepEqual(titles(pool.spares), titles(topics(7, 11)));
    assert.equal(poolStatus(pool).label, "0 of 6 approved");
  });

  it("counts approvals ('4 of 6 approved') and ignores unknown or repeated approvals", () => {
    let pool = createPool(topics(1, 11), 6);
    for (const n of [1, 2, 3, 4, 4]) pool = approve(pool, topicKey(topic(n)));
    pool = approve(pool, topicKey(topic(10))); // a spare, not on screen
    assert.equal(poolStatus(pool).label, "4 of 6 approved");
    pool = unapprove(pool, topicKey(topic(2)));
    assert.equal(poolStatus(pool).approved, 3);
    assert.deepEqual(titles(approvedTopics(pool)), ["Topic 1", "Topic 3", "Topic 4"]);
  });

  it("replaces a removed card with the next spare in the same position", () => {
    let pool = createPool(topics(1, 8), 3);
    pool = approve(pool, topicKey(topic(2)));
    pool = remove(pool, topicKey(topic(2)));
    assert.deepEqual(titles(pool.visible), ["Topic 1", "Topic 4", "Topic 3"]);
    assert.equal(poolStatus(pool).approved, 0, "a removed topic is no longer approved");
    assert.equal(pool.spares.length, 4);
  });

  it("asks for more topics once the spares run out, and refills empty slots when they arrive", () => {
    let pool = createPool(topics(1, 4), 3); // one spare
    pool = remove(pool, topicKey(topic(1)));
    assert.deepEqual(titles(pool.visible), ["Topic 4", "Topic 2", "Topic 3"]);
    assert.equal(poolStatus(pool).needsMore, true);
    pool = remove(pool, topicKey(topic(2)));
    assert.deepEqual(titles(pool.visible), ["Topic 4", "Topic 3"]);
    assert.equal(poolStatus(pool).emptySlots, 1);

    // "Generate more topics": already-seen titles (even removed ones) are not shown again.
    pool = addTopics(pool, [topic(1), topic(2), topic(5), topic(6)]);
    assert.deepEqual(titles(pool.visible), ["Topic 4", "Topic 3", "Topic 5"]);
    assert.deepEqual(titles(pool.spares), ["Topic 6"]);
    assert.equal(poolStatus(pool).needsMore, false);
  });

  it("approved topics follow the on-screen order", () => {
    let pool = createPool(topics(1, 10), 5);
    for (const n of [5, 1, 3]) pool = approve(pool, topicKey(topic(n)));
    assert.deepEqual(titles(approvedTopics(pool)), ["Topic 1", "Topic 3", "Topic 5"]);
  });
});

describe("MAX_CONCURRENT_PAPERS", () => {
  it("defaults to 1 and is capped at 3", () => {
    assert.deepEqual(CONCURRENCY, { default: 1, max: 3 });
    assert.equal(parseMaxConcurrent(undefined), 1);
    assert.equal(parseMaxConcurrent(""), 1);
    assert.equal(parseMaxConcurrent("0"), 1);
    assert.equal(parseMaxConcurrent("-2"), 1);
    assert.equal(parseMaxConcurrent("lots"), 1);
    assert.equal(parseMaxConcurrent("2"), 2);
    assert.equal(parseMaxConcurrent("3"), 3);
    assert.equal(parseMaxConcurrent("10"), 3);
  });

  it("reads the env variable through env.maxConcurrentPapers", async () => {
    const { env } = await import("@/lib/env");
    const saved = process.env.MAX_CONCURRENT_PAPERS;
    try {
      delete process.env.MAX_CONCURRENT_PAPERS;
      assert.equal(env.maxConcurrentPapers, 1);
      process.env.MAX_CONCURRENT_PAPERS = "2";
      assert.equal(env.maxConcurrentPapers, 2);
      process.env.MAX_CONCURRENT_PAPERS = "8";
      assert.equal(env.maxConcurrentPapers, 3);
    } finally {
      if (saved === undefined) delete process.env.MAX_CONCURRENT_PAPERS;
      else process.env.MAX_CONCURRENT_PAPERS = saved;
    }
  });

  const NOW = 1_000_000_000;
  const job = (id: string, status: SlotJob["status"], extra: Partial<SlotJob> = {}): SlotJob => ({
    id,
    status,
    lockedUntil: null,
    updatedAt: new Date(NOW - 1000),
    createdAt: new Date(NOW - 100_000 + Number(id.replace(/\D/g, "") || 0)),
    startedAt: status === "running" ? new Date(NOW - 5000) : null,
    ...extra,
  });

  it("starts only as many queued jobs as there are free slots, oldest first", () => {
    const queued = ["p1", "p2", "p3", "p4"].map((id) => job(id, "queued"));
    assert.deepEqual(pickJobsToStart(queued, 1, NOW), ["p1"]);
    assert.deepEqual(pickJobsToStart(queued, 3, NOW), ["p1", "p2", "p3"]);
    assert.deepEqual(pickJobsToStart([job("p0", "running"), ...queued], 1, NOW), ["p0"], "p0 resumes; no slot for the rest");
    assert.deepEqual(pickJobsToStart([job("p0", "running", { lockedUntil: new Date(NOW + 9999) }), ...queued], 2, NOW), ["p1"]);
  });

  it("a running job that stopped updating long ago no longer holds a slot", () => {
    const stale = job("p0", "running", { updatedAt: new Date(NOW - SLOT_STALE_MS - 1) });
    assert.equal(holdsSlot(stale, NOW), false);
    assert.equal(holdsSlot(job("p9", "running"), NOW), true);
    assert.equal(holdsSlot(job("p8", "done"), NOW), false);
    assert.deepEqual(pickJobsToStart([stale, job("p1", "queued")], 1, NOW), ["p0", "p1"]);
  });

  it("when two workers claim at once, only the first `limit` keep their slot", () => {
    const a = job("a", "running", { startedAt: new Date(NOW - 10) });
    const b = job("b", "running", { startedAt: new Date(NOW - 5) });
    const c = job("c", "running", { startedAt: new Date(NOW - 5) });
    assert.equal(keepsSlot("a", [a, b, c], 1, NOW), true);
    assert.equal(keepsSlot("b", [a, b, c], 1, NOW), false);
    assert.equal(keepsSlot("b", [a, b, c], 2, NOW), true);
    assert.equal(keepsSlot("c", [c, b, a], 2, NOW), false, "same start time: id breaks the tie the same way for everyone");
    assert.equal(keepsSlot("a", [b], 1, NOW), false, "not among the slot holders");
  });

  for (const limit of [1, 2, 3]) {
    it(`simulated batch of 7 with limit ${limit}: never more than ${limit} running, all finish, failures don't block others`, () => {
      const jobs = new Map(Array.from({ length: 7 }, (_, i) => [`p${i + 1}`, job(`p${i + 1}`, "queued")]));
      const stepsLeft = new Map([...jobs.keys()].map((id, i) => [id, 2 + (i % 3)]));
      let now = NOW;
      let peak = 0;
      for (let tick = 0; tick < 200 && [...jobs.values()].some((j) => j.status === "queued" || j.status === "running"); tick++) {
        now += 1000;
        // Every pick races: all chosen workers claim before any of them checks.
        const picked = pickJobsToStart([...jobs.values()], limit, now);
        for (const id of picked) {
          const j = jobs.get(id)!;
          if (j.status === "queued") Object.assign(j, { status: "running", startedAt: new Date(now), updatedAt: new Date(now) });
        }
        for (const id of picked) {
          if (!keepsSlot(id, [...jobs.values()], limit, now)) Object.assign(jobs.get(id)!, { status: "queued", startedAt: null });
        }
        const running = [...jobs.values()].filter((j) => holdsSlot(j, now));
        peak = Math.max(peak, running.length);
        assert.ok(running.length <= limit, `tick ${tick}: ${running.length} running`);
        for (const j of running) {
          j.updatedAt = new Date(now);
          const left = stepsLeft.get(j.id)! - 1;
          stepsLeft.set(j.id, left);
          if (left <= 0) j.status = j.id === "p3" ? "failed" : "done";
        }
      }
      assert.equal(peak, limit);
      assert.deepEqual(
        [...jobs.values()].map((j) => `${j.id}:${j.status}`),
        ["p1:done", "p2:done", "p3:failed", "p4:done", "p5:done", "p6:done", "p7:done"],
      );
    });
  }
});
