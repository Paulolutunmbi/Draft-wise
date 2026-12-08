// Isomorphic topic-review state for the "Topics" step. Pure functions: every change returns a new pool.
import type { PaperType } from "@/lib/paper/types";

export interface TopicIdea {
  title: string;
  description: string;
  searchQuery: string;
  paperType: PaperType;
}

export interface TopicPool {
  /** How many papers the user asked for: the number of topic cards on screen. */
  target: number;
  /** Cards on screen, at most `target`. */
  visible: TopicIdea[];
  /** Generated topics waiting to replace removed ones. */
  spares: TopicIdea[];
  /** Titles (normalised) of approved visible topics. */
  approved: string[];
  /** Titles (normalised) of every topic ever seen, so "Generate more" never repeats one. */
  seen: string[];
}

export const topicKey = (t: Pick<TopicIdea, "title">) =>
  t.title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function dedupe(topics: TopicIdea[], seen: Set<string>): TopicIdea[] {
  const out: TopicIdea[] = [];
  for (const t of topics) {
    const k = topicKey(t);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

/** Fill empty card slots from the spares, in order. */
function fill(pool: TopicPool): TopicPool {
  const missing = pool.target - pool.visible.length;
  if (missing <= 0 || !pool.spares.length) return pool;
  return { ...pool, visible: [...pool.visible, ...pool.spares.slice(0, missing)], spares: pool.spares.slice(missing) };
}

export function createPool(topics: TopicIdea[], target: number): TopicPool {
  const seen = new Set<string>();
  const unique = dedupe(topics, seen);
  return fill({ target, visible: [], spares: unique, approved: [], seen: [...seen] });
}

const isVisible = (pool: TopicPool, key: string) => pool.visible.some((t) => topicKey(t) === key);

export function approve(pool: TopicPool, key: string): TopicPool {
  if (!isVisible(pool, key) || pool.approved.includes(key)) return pool;
  return { ...pool, approved: [...pool.approved, key] };
}

export function unapprove(pool: TopicPool, key: string): TopicPool {
  return { ...pool, approved: pool.approved.filter((k) => k !== key) };
}

/** Remove a card; the next spare takes its place (same position) if there is one. */
export function remove(pool: TopicPool, key: string): TopicPool {
  const i = pool.visible.findIndex((t) => topicKey(t) === key);
  if (i === -1) return pool;
  const visible = [...pool.visible];
  const [next, ...spares] = pool.spares;
  if (next) visible.splice(i, 1, next);
  else visible.splice(i, 1);
  return { ...pool, visible, spares, approved: pool.approved.filter((k) => k !== key) };
}

/** Add newly generated topics (skipping any seen before) and fill empty slots. */
export function addTopics(pool: TopicPool, topics: TopicIdea[]): TopicPool {
  const seen = new Set(pool.seen);
  const fresh = dedupe(topics, seen);
  return fill({ ...pool, spares: [...pool.spares, ...fresh], seen: [...seen] });
}

export function approvedTopics(pool: TopicPool): TopicIdea[] {
  return pool.visible.filter((t) => pool.approved.includes(topicKey(t)));
}

export function poolStatus(pool: TopicPool) {
  const approved = approvedTopics(pool).length;
  return {
    approved,
    target: pool.target,
    /** e.g. "4 of 6 approved" */
    label: `${approved} of ${pool.target} approved`,
    sparesLeft: pool.spares.length,
    /** No spares left, so a removal (or an empty slot) can only be filled by generating more. */
    needsMore: pool.spares.length === 0,
    emptySlots: pool.target - pool.visible.length,
  };
}
