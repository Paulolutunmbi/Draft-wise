import "server-only";
import { recordWait } from "@/lib/perf/timing";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RetryOptions {
  /** Retries after the first attempt. */
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  /** Give up instead of waiting if the server asks for a longer Retry-After than this. */
  maxRetryAfterMs?: number;
  label?: string;
  /**
   * Called with a copy of a retryable response before waiting; return true to stop retrying and
   * return it (e.g. a quota error that no amount of waiting will fix).
   */
  giveUp?: (res: Response) => Promise<boolean>;
  /** Called before each wait: the retry about to happen (1-based), the delay, and the status (none for a network error). */
  onRetry?: (info: { attempt: number; retries: number; delayMs: number; status?: number }) => void;
  /** Awaited before every attempt, retries included (e.g. to wait for room under a requests-per-minute limit). */
  beforeAttempt?: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff with jitter: base·2^attempt capped at max, then scaled by a random 50–100%. */
export function backoff(attempt: number, base: number, max: number): number {
  const exp = Math.min(max, base * 2 ** attempt);
  return Math.round(exp * (0.5 + Math.random() * 0.5)); // jitter
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function isRetryableStatus(status: number) {
  return status === 429 || status === 408 || (status >= 500 && status !== 501);
}

/**
 * fetch with timeout, exponential backoff + jitter, and 429/Retry-After handling.
 * Returns the final Response (which may be non-2xx); network errors throw after retries.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  opts: RetryOptions = {},
): Promise<Response> {
  const {
    retries = 4,
    baseDelayMs = 500,
    maxDelayMs = 15_000,
    timeoutMs = 20_000,
    maxRetryAfterMs = 30_000,
    label = new URL(url).host,
    giveUp,
    onRetry,
    beforeAttempt,
  } = opts;

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    await beforeAttempt?.();
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (attempt >= retries) {
        throw new Error(`${label}: request failed after ${attempt + 1} attempts: ${(err as Error).message}`);
      }
      const delayMs = backoff(attempt, baseDelayMs, maxDelayMs);
      onRetry?.({ attempt: attempt + 1, retries, delayMs });
      recordWait("retry", delayMs);
      await sleep(delayMs);
      continue;
    }

    if (!isRetryableStatus(res.status) || attempt >= retries) return res;
    const copy = giveUp ? res.clone() : undefined;
    if (giveUp && (await giveUp(copy!).catch(() => false))) return res;

    const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
    if (retryAfter !== undefined && retryAfter > maxRetryAfterMs) return res; // too long to wait inside a request
    // A cloned body is a tee: cancelling one branch only settles once the other is cancelled (or read) too.
    await Promise.all([res.body?.cancel().catch(() => {}), copy?.body?.cancel().catch(() => {})]);
    const delayMs = retryAfter ?? backoff(attempt, baseDelayMs, maxDelayMs);
    onRetry?.({ attempt: attempt + 1, retries, delayMs, status: res.status });
    recordWait(res.status === 429 ? "rateLimit" : "retry", delayMs);
    await sleep(delayMs);
  }
}

export async function fetchJson<T>(url: string, init: RequestInit = {}, opts: RetryOptions = {}): Promise<T> {
  const res = await fetchWithRetry(url, init, opts);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new HttpError(`${opts.label ?? new URL(url).host} responded ${res.status}`, res.status, body.slice(0, 500));
  }
  return (await res.json()) as T;
}

/** Run async work over items with bounded concurrency, preserving order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
