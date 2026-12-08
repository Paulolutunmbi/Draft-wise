/**
 * Free-tier quota bookkeeping for the LLM client, all process-wide and in memory:
 *
 * - Daily quotas (requests or tokens per day). Once a provider answers that a model's daily quota is
 *   used up, that model is skipped until midnight Pacific time, when Google and Groq reset free-tier
 *   daily limits. Groq's tokens-per-day budget is also counted locally, so a request that would not
 *   fit is never sent.
 * - Per-minute limits, as sliding 60 s windows: Gemini requests per minute, Groq requests and tokens
 *   per minute. A call waits just long enough for room in the window instead of failing.
 * - Token estimates for sizing Groq requests under its tokens-per-minute limit.
 *
 * State is per process: several server instances each keep their own counts, so the providers' own
 * 429 answers stay the final word (see lib/llm/index.ts).
 */
import { recordWait } from "@/lib/perf/timing";

/** Time source; tests swap it for a fake clock so waits are instant. */
export const clock = {
  now: () => Date.now(),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
};

// ---------------------------------------------------------------------------
// Errors

/** Every configured provider has used up its daily quota: nothing will work until tomorrow. */
export class CapacityError extends Error {
  readonly retryAt: number;
  constructor(retryAt = nextPacificMidnight()) {
    super(
      `Daily capacity reached: Draftwise has used today's free AI generation quota. Please try again tomorrow ` +
        `(the quota resets at midnight Pacific time, ${untilText(retryAt)}).`,
    );
    this.name = "CapacityError";
    this.retryAt = retryAt;
  }
}

// ---------------------------------------------------------------------------
// Pacific time

const PACIFIC = "America/Los_Angeles";
const pacificParts = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function partsAt(ms: number) {
  const p = Object.fromEntries(pacificParts.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, h: Number(p.hour), m: Number(p.minute), s: Number(p.second) };
}

/** The calendar day in Pacific time, e.g. "2026-12-08": the day free-tier daily quotas count against. */
export function pacificDay(now = clock.now()): string {
  return partsAt(now).day;
}

/** Epoch ms of the next midnight in Pacific time (daylight-saving days included). */
export function nextPacificMidnight(now = clock.now()): number {
  const { h, m, s } = partsAt(now);
  const sinceMidnight = ((h * 60 + m) * 60 + s) * 1000 + (now % 1000);
  let at = now - sinceMidnight + 24 * 3_600_000;
  // On a 23- or 25-hour day the guess lands an hour off midnight; nudge it back.
  const hour = partsAt(at).h;
  if (hour === 23) at += 3_600_000;
  else if (hour === 1) at -= 3_600_000;
  return at;
}

/** "in about 5 hours", "in about 40 minutes". */
export function untilText(at: number, now = clock.now()): string {
  const mins = Math.max(1, Math.round((at - now) / 60_000));
  if (mins < 90) return `in about ${mins} minute${mins === 1 ? "" : "s"}`;
  return `in about ${Math.round(mins / 60)} hours`;
}

// ---------------------------------------------------------------------------
// Daily quotas

/**
 * A 429 body that says a per-day quota is used up (Gemini's "…PerDay…" quota ids, Groq's "requests
 * per day (RPD)" / "tokens per day (TPD)"), as opposed to a per-minute limit that clears on its own.
 */
export function isDailyQuotaError(body: string): boolean {
  return /per[ _-]?day|\b(?:RPD|TPD)\b|daily (?:limit|quota)/i.test(body);
}

const exhausted = new Map<string, number>();
const exhaustedKey = (provider: string, model: string) => `${provider}:${model}`;

/** Remember that a model's daily quota is used up, until midnight Pacific. Returns that time. */
export function markExhausted(provider: string, model: string, now = clock.now()): number {
  const until = nextPacificMidnight(now);
  exhausted.set(exhaustedKey(provider, model), until);
  return until;
}

/** When the model's daily quota resets, if it is used up; otherwise undefined. */
export function exhaustedUntil(provider: string, model: string, now = clock.now()): number | undefined {
  const key = exhaustedKey(provider, model);
  const until = exhausted.get(key);
  if (until === undefined) return undefined;
  if (now >= until) {
    exhausted.delete(key);
    return undefined;
  }
  return until;
}

const dailyTokens = new Map<string, { day: string; used: number }>();

/** Count tokens a model used today (Pacific day). */
export function addDailyTokens(model: string, tokens: number, now = clock.now()) {
  const day = pacificDay(now);
  const cur = dailyTokens.get(model);
  dailyTokens.set(model, { day, used: (cur?.day === day ? cur.used : 0) + tokens });
}

export function dailyTokensUsed(model: string, now = clock.now()): number {
  const cur = dailyTokens.get(model);
  return cur?.day === pacificDay(now) ? cur.used : 0;
}

// ---------------------------------------------------------------------------
// Per-minute windows

export interface Reservation {
  /** Replace the reserved amount with what the request actually used (0 if it was rejected). */
  settle(actual: number): void;
}

/**
 * A sliding window of `capacity()` units per `windowMs` (requests, or tokens). `acquire` waits until
 * the amount fits, then reserves it. `block` pauses the window after a provider's 429 (Retry-After).
 */
export class RateWindow {
  private events: { at: number; amount: number }[] = [];
  private blockedUntil = 0;

  constructor(
    private readonly capacity: () => number,
    private readonly windowMs = 60_000,
  ) {}

  private prune(now: number) {
    this.events = this.events.filter((e) => e.at + this.windowMs > now);
  }

  /** How long to wait before `amount` fits (0 if it fits now). */
  delayFor(amount: number, now = clock.now()): number {
    this.prune(now);
    const cap = this.capacity();
    const need = Math.min(amount, cap); // a request bigger than the window can only wait for an empty one
    let wait = Math.max(0, this.blockedUntil - now);
    let used = this.events.reduce((a, e) => a + e.amount, 0);
    for (const e of this.events) {
      if (used + need <= cap) break;
      used -= e.amount;
      wait = Math.max(wait, e.at + this.windowMs - now);
    }
    return wait;
  }

  used(now = clock.now()): number {
    this.prune(now);
    return this.events.reduce((a, e) => a + e.amount, 0);
  }

  block(ms: number, now = clock.now()) {
    this.blockedUntil = Math.max(this.blockedUntil, now + ms);
  }

  /** Wait until `amount` fits, then reserve it. Resolves to the reservation and the time waited. */
  async acquire(amount: number, onWait?: (ms: number) => void): Promise<Reservation & { waitedMs: number }> {
    let waitedMs = 0;
    for (;;) {
      const delay = this.delayFor(amount);
      if (delay <= 0) break;
      onWait?.(delay);
      recordWait("rateLimit", delay);
      await clock.sleep(delay);
      waitedMs += delay;
    }
    const event = { at: clock.now(), amount };
    this.events.push(event);
    return {
      waitedMs,
      settle: (actual: number) => {
        event.amount = Math.max(0, actual);
      },
    };
  }

  reset() {
    this.events = [];
    this.blockedUntil = 0;
  }
}

const windows = new Map<string, RateWindow>();

/** The window for a provider/model/metric, created on first use with a lazily read capacity. */
export function windowFor(key: string, capacity: () => number): RateWindow {
  let w = windows.get(key);
  if (!w) windows.set(key, (w = new RateWindow(capacity)));
  return w;
}

// ---------------------------------------------------------------------------
// Token estimates

/**
 * Rough token count for prompt text. Deliberately pessimistic (3.3 characters per token; English
 * prose averages ~4) so a request sized with it stays under the provider's limit.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.3);
}

/** Per-message overhead of the chat format. */
export const MESSAGE_OVERHEAD_TOKENS = 16;

/** For tests: forget every quota, window and counter. */
export function resetLimits() {
  exhausted.clear();
  dailyTokens.clear();
  windows.clear();
}
