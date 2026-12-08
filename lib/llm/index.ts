import "server-only";
import { ConfigError } from "@/lib/db";
import { env, type LlmProvider } from "@/lib/env";
import { fetchWithRetry, HttpError, parseRetryAfter } from "@/lib/http";
import { annotate, recordTokens } from "@/lib/perf/timing";
import {
  addDailyTokens,
  CapacityError,
  dailyTokensUsed,
  estimateTokens,
  exhaustedUntil,
  isDailyQuotaError,
  markExhausted,
  MESSAGE_OVERHEAD_TOKENS,
  type Reservation,
  resetLimits,
  untilText,
  windowFor,
} from "./limits";

export { CapacityError } from "./limits";

export type LlmTask = "topic" | "paper";

export interface PromptParts {
  system: string;
  prompt: string;
}

export interface CompleteOptions extends PromptParts {
  provider: LlmProvider;
  /** Which task this call serves; selects the *_TOPIC_MODEL or *_PAPER_MODEL of the provider. */
  task: LlmTask;
  /** Ask the provider for a JSON object response. */
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
  /**
   * Rebuild a smaller prompt (fewer or shorter sources) that fits in `maxPromptTokens`, or the
   * smallest one possible. Used to keep Groq requests under its tokens-per-minute limit, including
   * when a Gemini call falls back to Groq.
   */
  fit?: (maxPromptTokens: number) => PromptParts;
}

const other = (p: LlmProvider): LlmProvider => (p === "groq" ? "gemini" : "groq");
const hasKey = (p: LlmProvider) => (p === "groq" ? !!env.groqKey : !!env.geminiKey);
const num = (n: number) => Math.round(n).toLocaleString("en-US");

/** Full error body: quota details can sit past the first few hundred characters. */
async function errorBody(res: Response) {
  return res.text().catch(() => "");
}

const short = (body: string) => body.slice(0, 400);

// ---------------------------------------------------------------------------
// Which provider can take a call

/** Groq models that returned model_not_found during this process; skipped while a fallback exists. */
const missingGroqModels = new Set<string>();
/** Gemini models found unusable during this process (retired, no free quota, not text); skipped while a fallback exists. */
const unusableGeminiModels = new Set<string>();

const modelFor = (p: LlmProvider, task: LlmTask) => (p === "groq" ? groqModelFor(task) : geminiModelFor(task)).model;

/** The provider's model for the task is known to be broken (retired, no free quota) in this process. */
function broken(p: LlmProvider, task: LlmTask) {
  return p === "groq" ? missingGroqModels.has(modelFor(p, task)) : unusableGeminiModels.has(modelFor(p, task));
}

/** True if `p` can take a call for `task` now: key set, model not known broken, daily quota left. */
function usable(p: LlmProvider, task: LlmTask): boolean {
  return hasKey(p) && !broken(p, task) && exhaustedUntil(p, modelFor(p, task)) === undefined;
}

/**
 * A CapacityError if every configured provider that could serve `task` has used up its daily
 * quota for it, so nothing will work until the quotas reset; otherwise undefined.
 */
function capacityErrorFor(task: LlmTask): CapacityError | undefined {
  const candidates = (["groq", "gemini"] as const).filter((p) => hasKey(p) && !broken(p, task));
  if (!candidates.length) return undefined; // a setup problem, reported as such
  const until = candidates.map((p) => exhaustedUntil(p, modelFor(p, task)));
  if (until.some((u) => u === undefined)) return undefined;
  return new CapacityError(Math.min(...(until as number[])));
}

/**
 * Pick the provider for a task: the configured one, or the other one if the configured one has no
 * key or has used up its daily quota. Throws a CapacityError when every provider is out of quota.
 */
export function resolveProvider(kind: LlmTask): LlmProvider {
  const wanted = kind === "topic" ? env.topicProvider : env.paperProvider;
  if (!hasKey(wanted) && !hasKey(other(wanted))) {
    throw new ConfigError("No LLM API key configured. Set GROQ_API_KEY or GEMINI_API_KEY in .env.local.");
  }
  const capacity = capacityErrorFor(kind);
  if (capacity) throw capacity;
  for (const p of [wanted, other(wanted)]) if (usable(p, kind)) return p;
  return hasKey(wanted) ? wanted : other(wanted);
}

/** Where a call for `task` asked of `provider` will actually go right now. */
function effectiveProvider(provider: LlmProvider, task: LlmTask): LlmProvider {
  if (!usable(provider, task)) return usable(other(provider), task) ? other(provider) : provider;
  if (provider === "gemini" && Date.now() < geminiBusyUntil && usable("groq", task)) return "groq";
  return provider;
}

/**
 * How many calls for `task` to start at once (the section-wave size): MAX_CONCURRENT_LLM_CALLS for
 * Gemini, 1 when the calls will go to Groq, which never runs two calls at the same time.
 */
export function parallelCallsFor(provider: LlmProvider, task: LlmTask): number {
  return effectiveProvider(provider, task) === "groq" ? 1 : env.maxConcurrentLlmCalls;
}

// ---------------------------------------------------------------------------
// Concurrency: per-provider slots. Gemini allows MAX_CONCURRENT_LLM_CALLS calls in flight (default 2);
// Groq one, because its 8K tokens-per-minute limit fits about one request at a time anyway. A call
// that falls back to the other provider releases its slot first and then takes one there.

const slots: Record<LlmProvider, { inFlight: number; waiters: (() => void)[] }> = {
  groq: { inFlight: 0, waiters: [] },
  gemini: { inFlight: 0, waiters: [] },
};
const slotLimit = (p: LlmProvider) => (p === "groq" ? 1 : env.maxConcurrentLlmCalls);

async function withSlot<T>(p: LlmProvider, fn: () => Promise<T>): Promise<T> {
  const s = slots[p];
  if (s.inFlight >= slotLimit(p)) {
    const t0 = Date.now();
    while (s.inFlight >= slotLimit(p)) await new Promise<void>((r) => s.waiters.push(r));
    annotate(`queued ${Date.now() - t0}ms for a ${p} slot`);
  }
  s.inFlight++;
  try {
    return await fn();
  } finally {
    s.inFlight--;
    s.waiters.shift()?.();
  }
}

// ---------------------------------------------------------------------------
// Groq

const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";
const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";

function groqModelFor(task: LlmTask): { model: string; envVar: string } {
  return task === "topic"
    ? { model: env.groqTopicModel, envVar: "GROQ_TOPIC_MODEL" }
    : { model: env.groqPaperModel, envVar: "GROQ_PAPER_MODEL" };
}

/**
 * Extra completion tokens for reasoning models, whose hidden reasoning counts against the limit. Kept
 * small: with reasoning_effort "low" gpt-oss rarely reasons for more than a few hundred tokens, and
 * every token reserved here counts against Groq's 8K tokens-per-minute limit.
 */
export const GROQ_REASONING_HEADROOM = 1024;

/**
 * Request fields for Groq's reasoning models. The reasoning stays out of `content` (so JSON
 * parsing only sees the answer), and the limit gets headroom so it isn't spent before the
 * answer starts. Other models get nothing extra: Groq rejects these fields for them.
 */
export function groqReasoningParams(model: string, maxTokens: number): Record<string, unknown> {
  if (/gpt-oss/i.test(model)) {
    return { max_completion_tokens: maxTokens + GROQ_REASONING_HEADROOM, reasoning_effort: "low", include_reasoning: false };
  }
  if (/qwen3/i.test(model)) {
    return { max_completion_tokens: maxTokens + GROQ_REASONING_HEADROOM, reasoning_format: "hidden" };
  }
  return { max_completion_tokens: maxTokens };
}

/** Drop any inline <think>…</think> block a reasoning model leaves in its answer. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^[\s\S]*<\/think>/i, "");
}

/** Share of GROQ_TPM one request may use (prompt estimate plus max output): estimates are approximate. */
export const GROQ_REQUEST_SHARE = 0.95;
/** Fewest completion tokens a Groq request is sent with; below this the prompt is cut instead. */
export const GROQ_MIN_COMPLETION = 1536;
/** Characters kept from the end of a prompt that has to be cut: the task instructions live there. */
const CUT_TAIL_CHARS = 1500;

export interface GroqPlan extends PromptParts {
  /** max_completion_tokens to send. */
  maxCompletionTokens: number;
  /** Estimated prompt tokens. */
  promptTokens: number;
  /** What the request can count against the tokens-per-minute limit: prompt plus max output. */
  totalTokens: number;
  /** "fit": rebuilt smaller with `fit`; "cut": the prompt text itself was shortened. */
  trimmed: "none" | "fit" | "cut";
}

const promptEstimate = (p: PromptParts) => estimateTokens(p.system) + estimateTokens(p.prompt) + 2 * MESSAGE_OVERHEAD_TOKENS;

/** Shorten the prompt to about `maxTokens` tokens, keeping its start and its closing instructions. */
function cutPrompt(p: PromptParts, maxTokens: number): PromptParts {
  const room = Math.max(200, maxTokens - estimateTokens(p.system) - 2 * MESSAGE_OVERHEAD_TOKENS - 20);
  const chars = Math.floor(room * 3.3);
  if (p.prompt.length <= chars) return p;
  const tail = Math.min(CUT_TAIL_CHARS, Math.floor(chars / 2));
  return { system: p.system, prompt: `${p.prompt.slice(0, chars - tail)}\n[…shortened to fit the model's token limit…]\n${p.prompt.slice(-tail)}` };
}

/**
 * Size a Groq request so prompt plus max output stays within `cap` tokens. The full answer limit is
 * kept when the prompt can be made to fit around it with `fit` (fewer and shorter sources);
 * otherwise the answer limit shrinks, down to GROQ_MIN_COMPLETION, and as a last resort the prompt
 * text is cut.
 */
export function planGroqRequest(o: Pick<CompleteOptions, "system" | "prompt" | "maxTokens" | "fit">, model: string, cap: number): GroqPlan {
  const want = groqReasoningParams(model, o.maxTokens ?? 4096).max_completion_tokens as number;
  const floor = Math.min(want, GROQ_MIN_COMPLETION);
  let parts: PromptParts = { system: o.system, prompt: o.prompt };
  let promptTokens = promptEstimate(parts);
  let trimmed: GroqPlan["trimmed"] = "none";

  if (promptTokens + want > cap && o.fit) {
    const roomy = cap - want > 0 ? o.fit(cap - want) : undefined;
    parts = roomy && promptEstimate(roomy) <= cap - want ? roomy : o.fit(cap - floor);
    promptTokens = promptEstimate(parts);
    trimmed = "fit";
  }
  if (cap - promptTokens < floor) {
    parts = cutPrompt(parts, cap - floor);
    promptTokens = promptEstimate(parts);
    trimmed = "cut";
  }
  const maxCompletionTokens = Math.max(1, Math.min(want, cap - promptTokens));
  return { ...parts, maxCompletionTokens, promptTokens, totalTokens: promptTokens + maxCompletionTokens, trimmed };
}

/** How long Groq asks us to wait after a 429: its "try again in 1m2.5s" text, else Retry-After. */
export function groqRetryDelayMs(res: Response, body: string): number | undefined {
  const m = /try again in (?:(\d+)m)?(\d+(?:\.\d+)?)(ms|s)\b/i.exec(body);
  if (m) return Math.ceil(Number(m[1] ?? 0) * 60_000 + Number(m[2]) * (m[3].toLowerCase() === "ms" ? 1 : 1000));
  return parseRetryAfter(res.headers.get("retry-after"));
}

/**
 * Groq 429 handling for per-minute limits: up to `rateLimitRetries` waits of the time Groq asks for
 * (never more than `maxWaitMs`), and a smaller request after a "request too large". Mutable for tests.
 */
export const groqRetryPolicy = { rateLimitRetries: 4, maxWaitMs: 90_000, fallbackWaitMs: 5_000 };

type GroqSend = { daily: string } | { res: Response; plan: GroqPlan; reservation?: Reservation };

/**
 * Send one Groq request, inside the Groq slot: size it, wait for room under the requests- and
 * tokens-per-minute limits, and wait out per-minute 429s. A daily-quota answer comes back as
 * `{ daily }` straight away, without retries.
 */
async function sendGroq(o: CompleteOptions, model: string): Promise<GroqSend> {
  const rpm = windowFor(`groq:${model}:rpm`, () => env.groqRpm);
  const tpm = windowFor(`groq:${model}:tpm`, () => env.groqTpm);
  let cap = Math.floor(env.groqTpm * GROQ_REQUEST_SHARE);

  for (let attempt = 0; ; attempt++) {
    const plan = planGroqRequest(o, model, cap);
    const usedToday = dailyTokensUsed(model);
    if (usedToday + plan.totalTokens > env.groqTpd) {
      return { daily: `${num(usedToday)} of the ${num(env.groqTpd)} tokens a day (GROQ_TPD) already used; this request needs up to ${num(plan.totalTokens)}` };
    }
    if (plan.trimmed !== "none") annotate(`groq prompt ${plan.trimmed === "cut" ? "cut" : "trimmed"} to ~${plan.promptTokens} tokens, max output ${plan.maxCompletionTokens}`);

    await rpm.acquire(1);
    const reservation = await tpm.acquire(plan.totalTokens);
    if (reservation.waitedMs) annotate(`waited ${(reservation.waitedMs / 1000).toFixed(1)}s for Groq tokens-per-minute room`);

    const res = await fetchWithRetry(
      GROQ_CHAT_URL,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${env.groqKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: plan.system },
            { role: "user", content: plan.prompt },
          ],
          temperature: o.temperature ?? 0.6,
          ...groqReasoningParams(model, o.maxTokens ?? 4096),
          max_completion_tokens: plan.maxCompletionTokens,
          ...(o.json ? { response_format: { type: "json_object" } } : {}),
        }),
      },
      // 429s are handled below (daily vs per-minute); 5xx and network errors are retried here.
      { label: "Groq", retries: 3, timeoutMs: env.llmTimeoutMs, giveUp: async (r) => r.status === 429 },
    );
    if (res.status !== 429 && res.status !== 413) return { res, plan, reservation };

    reservation.settle(0); // a rejected request uses no tokens
    const body = await errorBody(res);
    if (isDailyQuotaError(body)) return { daily: short(body) };
    const rejected = () => ({ res: new Response(body, { status: res.status, headers: res.headers }), plan });
    if (attempt >= groqRetryPolicy.rateLimitRetries) return rejected();

    if (res.status === 413 || /request too large|reduce your message size/i.test(body)) {
      cap = Math.floor(cap * 0.75);
      console.warn(`[llm] Groq: request too large for "${model}" (${res.status}); retrying within ${num(cap)} tokens.`);
      continue;
    }
    const wait = groqRetryDelayMs(res, body) ?? groqRetryPolicy.fallbackWaitMs;
    if (wait > groqRetryPolicy.maxWaitMs) return rejected();
    tpm.block(wait + 250);
    console.warn(`[llm] Groq 429 (per-minute limit) for "${model}"; waiting ${(wait / 1000).toFixed(1)}s, retry ${attempt + 1}/${groqRetryPolicy.rateLimitRetries}.`);
  }
}

function groqModelMissing(o: CompleteOptions, model: string, envVar: string, allowFallback: boolean): Promise<string> {
  const canFallBack = allowFallback && usable("gemini", o.task);
  const message =
    `Groq model "${model}" is not available (404 model_not_found); Groq may have retired it. ` +
    `Check which models your key can use with GET ${GROQ_MODELS_URL} and set ${envVar} to a text-generation model from that list.`;
  if (!missingGroqModels.has(model)) {
    const next = canFallBack ? " Falling back to Gemini." : allowFallback && !env.geminiKey ? " Set GEMINI_API_KEY to fall back to Gemini." : "";
    console.error(`[llm] ${message}${next}`);
    missingGroqModels.add(model);
  }
  if (canFallBack) return completeGemini(o, false);
  throw new ConfigError(message);
}

/** Groq's daily quota for the model is used up: go to Gemini, or explain that capacity is gone. */
function groqOutOfQuota(o: CompleteOptions, model: string, until: number, allowFallback: boolean): Promise<string> {
  if (allowFallback && usable("gemini", o.task)) {
    annotate("groq daily quota used up → gemini");
    return completeGemini(o, false);
  }
  throw capacityErrorFor(o.task) ?? new HttpError(`Groq's daily quota for model "${model}" is used up; it resets at midnight Pacific (${untilText(until)}).`, 429);
}

/** `allowFallback` is false when this call is already a fallback, so the providers never ping-pong. */
async function completeGroq(o: CompleteOptions, allowFallback = true): Promise<string> {
  const { model, envVar } = groqModelFor(o.task);
  if (allowFallback && missingGroqModels.has(model) && usable("gemini", o.task)) return completeGemini(o, false);
  const known = exhaustedUntil("groq", model);
  if (known !== undefined) return groqOutOfQuota(o, model, known, allowFallback);

  const sent = await withSlot("groq", () => sendGroq(o, model));
  if ("daily" in sent) {
    const until = markExhausted("groq", model);
    const next = allowFallback && usable("gemini", o.task) ? " Falling back to Gemini." : "";
    console.error(`[llm] Groq's daily quota for "${model}" is used up (${sent.daily}). Not retrying; skipping it until midnight Pacific (${untilText(until)}).${next}`);
    return groqOutOfQuota(o, model, until, allowFallback);
  }

  const { res, plan, reservation } = sent;
  if (!res.ok) {
    const body = await errorBody(res);
    if (res.status === 404 && /model_not_found|does not exist/i.test(body)) return groqModelMissing(o, model, envVar, allowFallback);
    throw new HttpError(`Groq responded ${res.status}: ${short(body)}`, res.status);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = data.choices?.[0];
  const content = choice?.message?.content ?? "";
  const input = data.usage?.prompt_tokens ?? plan.promptTokens;
  const output = data.usage?.completion_tokens ?? estimateTokens(content);
  // Without a usage report, keep counting the whole reservation (the safe side of the limits).
  const counted = data.usage ? input + output : plan.totalTokens;
  reservation?.settle(counted);
  addDailyTokens(model, counted);
  recordTokens({ provider: "groq", model, input, output });

  const text = stripThinking(content);
  if (!text.trim()) {
    if (choice?.finish_reason === "length") {
      throw new Error(`Groq (${model}) used its whole token limit on reasoning before answering. Raise maxTokens or use a different ${envVar}.`);
    }
    throw new Error(`Groq (${model}) returned an empty response`);
  }
  annotate(`groq:${model}`);
  return text;
}

// ---------------------------------------------------------------------------
// Gemini

export const GEMINI_MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";

function geminiModelFor(task: LlmTask): { model: string; envVar: string } {
  const { model, envVar } =
    task === "topic"
      ? { model: env.geminiTopicModel, envVar: "GEMINI_TOPIC_MODEL" }
      : { model: env.geminiPaperModel, envVar: "GEMINI_PAPER_MODEL" };
  // The models endpoint lists names as "models/<id>"; accept either form.
  return { model: model.replace(/^models\//, ""), envVar };
}

const NON_TEXT_GEMINI = /image|imagen|tts|lyria|omni|transcribe|robotics|antigravity|deep-research|embedding|veo|native-audio/i;

/** Why a Gemini model name can't serve text generation here, or undefined if it looks usable. */
export function geminiModelProblem(model: string): string | undefined {
  if (/^gemini-4(?![\d])/i.test(model)) return "gemini-4 models are paid only";
  if (NON_TEXT_GEMINI.test(model)) return "it is not a text-generation model";
  return undefined;
}

/** Extra output tokens for Gemini's thinking, which counts against maxOutputTokens. */
export const GEMINI_THINKING_HEADROOM = 4096;

/**
 * Output limit (and thinking level for Gemini 3.x) so thinking can't use up the budget before the
 * answer starts. Thought parts are filtered out of the reply, so JSON parsing only sees the answer.
 */
export function geminiGenerationLimits(model: string, maxTokens: number): Record<string, unknown> {
  const maxOutputTokens = Math.max(maxTokens, 4096) + GEMINI_THINKING_HEADROOM;
  const major = Number(/^gemini-(\d+)/i.exec(model)?.[1] ?? 0);
  return major >= 3 ? { maxOutputTokens, thinkingConfig: { thinkingLevel: "low" } } : { maxOutputTokens };
}

/** A quota error saying the free tier gets nothing for this model (waiting won't help). */
export function isFreeTierNoQuota(body: string): boolean {
  return /free[_ -]?tier/i.test(body) && /limit["']?\s*[:=]\s*["']?0(?![\d.])|no quota/i.test(body);
}

/**
 * Retry policy for Gemini, with exponential backoff and jitter (base·2^n capped at maxDelayMs, times
 * 50–100%). "Busy" answers (429 rate limit, 500 and 503 "model is overloaded / high demand") rarely
 * clear within one request, so after `busyRetries` of them the call falls back to Groq, and for
 * `busyCooldownMs` afterwards further calls go straight to Groq instead of paying the same retries
 * again; then Gemini is tried again. A 429 for the daily quota is never retried. Network errors get
 * up to `retries`. Mutable so tests can shrink the delays.
 */
export const geminiRetryPolicy = { retries: 5, busyRetries: 2, busyCooldownMs: 60_000, baseDelayMs: 1_000, maxDelayMs: 16_000 };

/** Until when Gemini counts as busy (calls go to Groq). Process-wide. */
let geminiBusyUntil = 0;

/** For tests: forget that Gemini was busy. */
export function resetGeminiBusy() {
  geminiBusyUntil = 0;
}

/** For tests: forget Gemini's busy state and every daily quota, rate window and token count. */
export function resetLlmLimits() {
  resetGeminiBusy();
  resetLimits();
}

/** Server-side statuses that mean "Gemini is busy, try again", not "this request is wrong". */
export function isGeminiOverloaded(status: number): boolean {
  return status === 500 || status === 503;
}

/** Statuses that mean "Gemini is busy right now", not "this request is wrong". */
const isGeminiBusy = (status: number) => status === 429 || isGeminiOverloaded(status);

/** Why a fallback to Groq is not possible, for log lines. */
function noGroqNote(allowFallback: boolean) {
  if (!allowFallback) return "";
  return env.groqKey ? " Groq can't take the call either (daily quota used up or model unavailable)." : " Set GROQ_API_KEY to fall back to Groq.";
}

/**
 * Log why Gemini can't answer and hand the call to Groq when Groq can take it. Otherwise throw
 * `error` (a ConfigError for setup problems, an HttpError for a plain rate limit).
 */
function geminiFailed(o: CompleteOptions, message: string, error: Error, allowFallback: boolean, model?: string): Promise<string> {
  const canFallBack = allowFallback && usable("groq", o.task);
  if (!model || !unusableGeminiModels.has(model)) {
    const groq = groqModelFor(o.task);
    const next = canFallBack ? ` Falling back to Groq (${groq.envVar}=${groq.model}).` : noGroqNote(allowFallback);
    console.error(`[llm] ${message}${next}`);
    if (model) unusableGeminiModels.add(model);
  }
  annotate(`gemini failed (${error instanceof HttpError ? error.status : error.name})${canFallBack ? " → groq fallback" : ""}`);
  if (canFallBack) return completeGroq(o, false);
  throw capacityErrorFor(o.task) ?? error;
}

/** Gemini's daily quota for the model is used up: go to Groq, or explain that capacity is gone. */
function geminiOutOfQuota(o: CompleteOptions, model: string, until: number, allowFallback: boolean): Promise<string> {
  if (allowFallback && usable("groq", o.task)) {
    annotate("gemini daily quota used up → groq");
    return completeGroq(o, false);
  }
  throw capacityErrorFor(o.task) ?? new HttpError(`Gemini's daily quota for model "${model}" is used up; it resets at midnight Pacific (${untilText(until)}).`, 429);
}

/** `allowFallback` is false when this call is already a fallback, so the providers never ping-pong. */
async function completeGemini(o: CompleteOptions, allowFallback = true): Promise<string> {
  const { model, envVar } = geminiModelFor(o.task);
  if (allowFallback && unusableGeminiModels.has(model) && usable("groq", o.task)) return completeGroq(o, false);
  const known = exhaustedUntil("gemini", model);
  if (known !== undefined) return geminiOutOfQuota(o, model, known, allowFallback);
  if (allowFallback && usable("groq", o.task) && Date.now() < geminiBusyUntil) {
    annotate("gemini busy (recent 429/503) → groq");
    return completeGroq(o, false);
  }

  const problem = geminiModelProblem(model);
  if (problem) {
    const message = `${envVar}="${model}" cannot be used: ${problem}. Pick a text-generation model your key can use from GET ${GEMINI_MODELS_URL}.`;
    return geminiFailed(o, message, new ConfigError(message), allowFallback, model);
  }

  // Every attempt, retries included, waits for room under the requests-per-minute limit.
  const rpm = windowFor(`gemini:${model}:rpm`, () => env.geminiRpm);
  let busy = 0;
  let retried = 0;
  const res = await withSlot("gemini", () =>
    fetchWithRetry(
      `${GEMINI_MODELS_URL}/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: { "x-goog-api-key": env.geminiKey!, "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: o.system }] },
          contents: [{ role: "user", parts: [{ text: o.prompt }] }],
          generationConfig: {
            temperature: o.temperature ?? 0.6,
            ...geminiGenerationLimits(model, o.maxTokens ?? 4096),
            ...(o.json ? { responseMimeType: "application/json" } : {}),
          },
        }),
      },
      {
        label: "Gemini",
        ...geminiRetryPolicy,
        timeoutMs: env.llmTimeoutMs,
        maxRetryAfterMs: 20_000,
        beforeAttempt: async () => {
          const { waitedMs } = await rpm.acquire(1);
          if (waitedMs) annotate(`waited ${(waitedMs / 1000).toFixed(1)}s for Gemini requests-per-minute room`);
        },
        // Quota errors that waiting won't fix stop at once; busy past busyRetries hands the call to Groq.
        giveUp: async (r) => {
          const body = await r.text();
          if (isFreeTierNoQuota(body) || (r.status === 429 && isDailyQuotaError(body))) return true;
          return isGeminiBusy(r.status) && ++busy > geminiRetryPolicy.busyRetries;
        },
        onRetry: ({ attempt, retries, delayMs, status }) => {
          retried = attempt;
          console.warn(`[llm] Gemini ${status ?? "network error"} for "${model}"; retry ${attempt}/${retries} in ${(delayMs / 1000).toFixed(1)}s.`);
        },
      },
    ),
  );
  if (!res.ok) {
    const body = await errorBody(res);
    if (res.status === 404 && /no longer available|not found|not supported/i.test(body)) {
      const message =
        `Gemini model "${model}" is no longer available (404); Google may have retired it for new projects. ` +
        `Check which models your key can use with GET ${GEMINI_MODELS_URL} and set ${envVar} to a text-generation model from that list.`;
      return geminiFailed(o, message, new ConfigError(message), allowFallback, model);
    }
    if (isFreeTierNoQuota(body)) {
      const message =
        `Gemini's free tier has no quota for model "${model}" (${res.status}). Set ${envVar} to a model your tier includes ` +
        `(see GET ${GEMINI_MODELS_URL}) or enable billing on the Google project.`;
      return geminiFailed(o, message, new ConfigError(message), allowFallback, model);
    }
    if (res.status === 429 && isDailyQuotaError(body)) {
      const until = markExhausted("gemini", model);
      const next = allowFallback && usable("groq", o.task) ? " Falling back to Groq." : "";
      console.error(`[llm] Gemini's daily quota for model "${model}" is used up (429). Not retrying; skipping it until midnight Pacific (${untilText(until)}).${next}`);
      return geminiOutOfQuota(o, model, until, allowFallback);
    }
    const canCoolDown = allowFallback && usable("groq", o.task);
    const coolDown = canCoolDown ? ` Gemini calls go to Groq for the next ${Math.round(geminiRetryPolicy.busyCooldownMs / 1000)}s.` : "";
    if (isGeminiBusy(res.status) && canCoolDown) geminiBusyUntil = Date.now() + geminiRetryPolicy.busyCooldownMs;
    if (res.status === 429) {
      const message = `Gemini rate limit or quota exceeded for model "${model}" (429), still failing after ${retried} retries.${coolDown}`;
      return geminiFailed(o, message, new HttpError(`${message} ${short(body)}`, 429), allowFallback);
    }
    if (isGeminiOverloaded(res.status)) {
      // Transient: no model is marked unusable, so Gemini is tried again after the cool-down.
      const message = `Gemini is overloaded for model "${model}" (${res.status}${/high demand/i.test(body) ? ' "high demand"' : ""}), still failing after ${retried} retries.${coolDown}`;
      return geminiFailed(o, message, new HttpError(`${message} ${short(body)}`, res.status), allowFallback);
    }
    throw new HttpError(`Gemini responded ${res.status}: ${short(body)}`, res.status);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  };
  const u = data.usageMetadata;
  const cand = data.candidates?.[0];
  const parts = cand?.content?.parts ?? [];
  recordTokens({
    provider: "gemini",
    model,
    input: u?.promptTokenCount ?? promptEstimate(o),
    output: u ? (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) : estimateTokens(parts.map((p) => p.text ?? "").join("")),
  });
  if (data.promptFeedback?.blockReason) throw new Error(`Gemini blocked the prompt: ${data.promptFeedback.blockReason}`);
  const text = stripThinking(
    parts
      .filter((p) => !p.thought)
      .map((p) => p.text ?? "")
      .join(""),
  );
  if (!text.trim()) {
    if (cand?.finishReason === "MAX_TOKENS") {
      throw new Error(`Gemini (${model}) used its whole token limit on thinking before answering. Raise maxTokens or use a different ${envVar}.`);
    }
    throw new Error(`Gemini (${model}) returned an empty response (finishReason: ${cand?.finishReason ?? "unknown"})`);
  }
  annotate(`gemini:${model}`);
  return text;
}

// ---------------------------------------------------------------------------

export async function complete(o: CompleteOptions): Promise<string> {
  const capacity = capacityErrorFor(o.task);
  if (capacity) throw capacity;
  return o.provider === "groq" ? completeGroq(o) : completeGemini(o);
}

/** Pull a JSON object out of a model response (tolerates code fences and leading prose). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("No JSON object in model response");
  return JSON.parse(body.slice(start, end + 1));
}

/** Complete and parse JSON, validating with `parse`; retries once with the error fed back. */
export async function completeJson<T>(o: CompleteOptions, parse: (value: unknown) => T): Promise<T> {
  let prompt = o.prompt;
  let fit = o.fit;
  for (let attempt = 0; ; attempt++) {
    const text = await complete({ ...o, prompt, fit, json: true });
    try {
      return parse(extractJson(text));
    } catch (err) {
      if (attempt >= 1) throw new Error(`Model returned invalid JSON: ${(err as Error).message}`);
      const note = `\n\nYour previous reply could not be used (${(err as Error).message}). Reply with ONLY a valid JSON object matching the requested shape.`;
      prompt = `${o.prompt}${note}`;
      if (o.fit) {
        const fitBase = o.fit;
        fit = (max) => {
          const p = fitBase(max - estimateTokens(note));
          return { ...p, prompt: `${p.prompt}${note}` };
        };
      }
    }
  }
}
