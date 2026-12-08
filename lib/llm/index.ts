import "server-only";
import { ConfigError } from "@/lib/db";
import { env, type LlmProvider } from "@/lib/env";
import { fetchWithRetry, HttpError } from "@/lib/http";

export type LlmTask = "topic" | "paper";

export interface CompleteOptions {
  provider: LlmProvider;
  /** Which task this call serves; selects the *_TOPIC_MODEL or *_PAPER_MODEL of the provider. */
  task: LlmTask;
  system: string;
  prompt: string;
  /** Ask the provider for a JSON object response. */
  json?: boolean;
  temperature?: number;
  maxTokens?: number;
}

/** Pick the configured provider for a task, falling back to the other one if its key is missing. */
export function resolveProvider(kind: LlmTask): LlmProvider {
  const wanted = kind === "topic" ? env.topicProvider : env.paperProvider;
  const has = (p: LlmProvider) => (p === "groq" ? !!env.groqKey : !!env.geminiKey);
  if (has(wanted)) return wanted;
  const other: LlmProvider = wanted === "groq" ? "gemini" : "groq";
  if (has(other)) return other;
  throw new ConfigError("No LLM API key configured. Set GROQ_API_KEY or GEMINI_API_KEY in .env.local.");
}

/** Full error body: quota details can sit past the first few hundred characters. */
async function errorBody(res: Response) {
  return res.text().catch(() => "");
}

const short = (body: string) => body.slice(0, 400);

const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models";

function groqModelFor(task: LlmTask): { model: string; envVar: string } {
  return task === "topic"
    ? { model: env.groqTopicModel, envVar: "GROQ_TOPIC_MODEL" }
    : { model: env.groqPaperModel, envVar: "GROQ_PAPER_MODEL" };
}

/** Extra completion tokens for reasoning models, whose hidden reasoning counts against the limit. */
export const GROQ_REASONING_HEADROOM = 2048;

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

/** Groq models that returned model_not_found during this process; skipped while a fallback exists. */
const missingGroqModels = new Set<string>();

function groqModelMissing(o: CompleteOptions, model: string, envVar: string, allowFallback: boolean): Promise<string> {
  const canFallBack = allowFallback && !!env.geminiKey;
  const message =
    `Groq model "${model}" is not available (404 model_not_found); Groq may have retired it. ` +
    `Check which models your key can use with GET ${GROQ_MODELS_URL} and set ${envVar} to a text-generation model from that list.`;
  if (!missingGroqModels.has(model)) {
    const next = canFallBack ? " Falling back to Gemini." : allowFallback ? " Set GEMINI_API_KEY to fall back to Gemini." : "";
    console.error(`[llm] ${message}${next}`);
    missingGroqModels.add(model);
  }
  if (canFallBack) return completeGemini(o, false);
  throw new ConfigError(message);
}

/** `allowFallback` is false when this call is already a fallback, so the providers never ping-pong. */
async function completeGroq(o: CompleteOptions, allowFallback = true): Promise<string> {
  const { model, envVar } = groqModelFor(o.task);
  if (allowFallback && missingGroqModels.has(model) && env.geminiKey) return completeGemini(o, false);

  const res = await fetchWithRetry(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${env.groqKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: o.system },
          { role: "user", content: o.prompt },
        ],
        temperature: o.temperature ?? 0.6,
        ...groqReasoningParams(model, o.maxTokens ?? 4096),
        ...(o.json ? { response_format: { type: "json_object" } } : {}),
      }),
    },
    { label: "Groq", retries: 3, timeoutMs: env.llmTimeoutMs, maxRetryAfterMs: 20_000 },
  );
  if (!res.ok) {
    const body = await errorBody(res);
    if (res.status === 404 && /model_not_found|does not exist/i.test(body)) return groqModelMissing(o, model, envVar, allowFallback);
    throw new HttpError(`Groq responded ${res.status}: ${short(body)}`, res.status);
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
  const choice = data.choices?.[0];
  const text = stripThinking(choice?.message?.content ?? "");
  if (!text.trim()) {
    if (choice?.finish_reason === "length") {
      throw new Error(`Groq (${model}) used its whole token limit on reasoning before answering. Raise maxTokens or use a different ${envVar}.`);
    }
    throw new Error(`Groq (${model}) returned an empty response`);
  }
  return text;
}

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
 * Retry policy for Gemini. 429, 500 and 503 ("model is overloaded / high demand") are transient:
 * each is retried up to `retries` times with exponential backoff and jitter
 * (base·2^n capped at maxDelayMs, times 50–100%) before the call falls back to Groq. Mutable so
 * tests can shrink the delays.
 */
export const geminiRetryPolicy = { retries: 5, baseDelayMs: 1_000, maxDelayMs: 16_000 };

/** Server-side statuses that mean "Gemini is busy, try again", not "this request is wrong". */
export function isGeminiOverloaded(status: number): boolean {
  return status === 500 || status === 503;
}

/** Gemini models found unusable during this process (retired, no free quota, not text); skipped while a fallback exists. */
const unusableGeminiModels = new Set<string>();

/**
 * Log why Gemini can't answer and hand the call to Groq when GROQ_API_KEY is set. Otherwise throw
 * `error` (a ConfigError for setup problems, an HttpError for a plain rate limit).
 */
function geminiFailed(o: CompleteOptions, message: string, error: Error, allowFallback: boolean, model?: string): Promise<string> {
  const canFallBack = allowFallback && !!env.groqKey;
  if (!model || !unusableGeminiModels.has(model)) {
    const groq = groqModelFor(o.task);
    const next = canFallBack
      ? ` Falling back to Groq (${groq.envVar}=${groq.model}).`
      : allowFallback
        ? " Set GROQ_API_KEY to fall back to Groq."
        : "";
    console.error(`[llm] ${message}${next}`);
    if (model) unusableGeminiModels.add(model);
  }
  if (canFallBack) return completeGroq(o, false);
  throw error;
}

/** `allowFallback` is false when this call is already a fallback, so the providers never ping-pong. */
async function completeGemini(o: CompleteOptions, allowFallback = true): Promise<string> {
  const { model, envVar } = geminiModelFor(o.task);
  if (allowFallback && unusableGeminiModels.has(model) && env.groqKey) return completeGroq(o, false);

  const problem = geminiModelProblem(model);
  if (problem) {
    const message = `${envVar}="${model}" cannot be used: ${problem}. Pick a text-generation model your key can use from GET ${GEMINI_MODELS_URL}.`;
    return geminiFailed(o, message, new ConfigError(message), allowFallback, model);
  }

  const res = await fetchWithRetry(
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
      giveUp: async (r) => isFreeTierNoQuota(await r.text()),
      onRetry: ({ attempt, retries, delayMs, status }) =>
        console.warn(`[llm] Gemini ${status ?? "network error"} for "${model}"; retry ${attempt}/${retries} in ${(delayMs / 1000).toFixed(1)}s.`),
    },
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
    if (res.status === 429) {
      const message = `Gemini rate limit or quota exceeded for model "${model}" (429), still failing after ${geminiRetryPolicy.retries} retries.`;
      return geminiFailed(o, message, new HttpError(`${message} ${short(body)}`, 429), allowFallback);
    }
    if (isGeminiOverloaded(res.status)) {
      // Transient: no model is marked unusable, so the next call tries Gemini again.
      const message = `Gemini is overloaded for model "${model}" (${res.status}${/high demand/i.test(body) ? ' "high demand"' : ""}), still failing after ${geminiRetryPolicy.retries} retries.`;
      return geminiFailed(o, message, new HttpError(`${message} ${short(body)}`, res.status), allowFallback);
    }
    throw new HttpError(`Gemini responded ${res.status}: ${short(body)}`, res.status);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
  };
  if (data.promptFeedback?.blockReason) throw new Error(`Gemini blocked the prompt: ${data.promptFeedback.blockReason}`);
  const cand = data.candidates?.[0];
  const text = stripThinking(
    (cand?.content?.parts ?? [])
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
  return text;
}

export async function complete(o: CompleteOptions): Promise<string> {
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
  for (let attempt = 0; ; attempt++) {
    const text = await complete({ ...o, prompt, json: true });
    try {
      return parse(extractJson(text));
    } catch (err) {
      if (attempt >= 1) throw new Error(`Model returned invalid JSON: ${(err as Error).message}`);
      prompt = `${o.prompt}\n\nYour previous reply could not be used (${(err as Error).message}). Reply with ONLY a valid JSON object matching the requested shape.`;
    }
  }
}
