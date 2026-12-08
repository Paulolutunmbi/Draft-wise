/**
 * LLM client: Groq model selection per task, reasoning-model request shape, JSON parsing with
 * reasoning output, the 404 model_not_found → Gemini fallback, Gemini model selection and thinking
 * limits, the Gemini 404 / 429 / free-tier-quota → Groq fallback, and 500/503 retries with backoff
 * before the Groq fallback, daily-quota exhaustion (no retries, remembered until midnight Pacific),
 * the Gemini requests-per-minute throttle, Groq request sizing under its 8K tokens-per-minute limit,
 * one-at-a-time Groq calls, and token accounting. HTTP is mocked at fetch; waits use a fake clock.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  complete,
  completeJson,
  extractJson,
  GEMINI_THINKING_HEADROOM,
  geminiGenerationLimits,
  geminiModelProblem,
  groqReasoningParams,
  GROQ_REASONING_HEADROOM,
  geminiRetryPolicy,
  isFreeTierNoQuota,
  isGeminiOverloaded,
  resetGeminiBusy,
  resetLlmLimits,
  stripThinking,
} from "@/lib/llm";
import { clock } from "@/lib/llm/limits";

// Fake clock for rate windows and daily quotas: sleeps are recorded and advance time instantly.
let fakeNow = Date.now();
let sleeps: number[] = [];
clock.now = () => fakeNow;
clock.sleep = async (ms: number) => {
  sleeps.push(ms);
  fakeNow += ms;
};

type Call = { url: string; body: Record<string, unknown> };
let calls: Call[] = [];
let groqReply: (body: Record<string, unknown>) => Response | Promise<Response>;
let geminiReply: (url: string, body: Record<string, unknown>) => Response | Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const groqOk = (content: string, finish_reason = "stop") => json({ choices: [{ message: { content }, finish_reason }] });
const modelNotFound = (model: string) =>
  json({ error: { message: `The model \`${model}\` does not exist or you do not have access to it.`, type: "invalid_request_error", code: "model_not_found" } }, 404);
const geminiOk = (parts: { text: string; thought?: boolean }[], finishReason = "STOP") => json({ candidates: [{ content: { parts }, finishReason }] });
const geminiGone = (model: string) =>
  json({ error: { code: 404, message: `models/${model} is no longer available to new users. Please update your code to use a newer model.`, status: "NOT_FOUND" } }, 404);
// Retry-After: 0 keeps fetchWithRetry from sleeping between attempts.
const geminiQuota = (message: string) =>
  new Response(JSON.stringify({ error: { code: 429, message, status: "RESOURCE_EXHAUSTED" } }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": "0" },
  });
const FREE_TIER_ZERO =
  "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\n" +
  "* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-x";

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const body = JSON.parse(String(init?.body ?? "{}"));
  calls.push({ url, body });
  if (url.startsWith("https://api.groq.com/")) return groqReply(body);
  if (url.startsWith("https://generativelanguage.googleapis.com/")) return geminiReply(url, body);
  throw new Error(`Unexpected fetch: ${url}`);
}) as typeof fetch;

const ENV_KEYS = ["GROQ_API_KEY", "GEMINI_API_KEY", "GROQ_TOPIC_MODEL", "GROQ_PAPER_MODEL", "GEMINI_TOPIC_MODEL", "GEMINI_PAPER_MODEL", "GROQ_TPD", "GROQ_TPM", "GEMINI_RPM", "MAX_CONCURRENT_LLM_CALLS"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realConsoleError = console.error;
const realConsoleWarn = console.warn;
let warnings: string[] = [];
// No real waiting between retries in tests.
Object.assign(geminiRetryPolicy, { baseDelayMs: 1, maxDelayMs: 4 });
let errors: string[] = [];

beforeEach(() => {
  resetLlmLimits();
  sleeps = [];
  calls = [];
  errors = [];
  warnings = [];
  console.error = (...args: unknown[]) => void errors.push(args.join(" "));
  console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
  process.env.GROQ_API_KEY = "test-key";
  delete process.env.GEMINI_API_KEY;
  delete process.env.GROQ_TOPIC_MODEL;
  delete process.env.GROQ_PAPER_MODEL;
  delete process.env.GEMINI_TOPIC_MODEL;
  delete process.env.GEMINI_PAPER_MODEL;
  for (const k of ["GROQ_TPD", "GROQ_TPM", "GEMINI_RPM", "MAX_CONCURRENT_LLM_CALLS"]) delete process.env[k];
  groqReply = () => groqOk("hello");
  geminiReply = () => geminiOk([{ text: "from gemini" }]);
});

afterEach(() => {
  console.error = realConsoleError;
  console.warn = realConsoleWarn;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const base = { provider: "groq" as const, system: "sys", prompt: "hi" };

describe("groq model selection", () => {
  it("defaults to gpt-oss-20b for topics and gpt-oss-120b for papers", async () => {
    await complete({ ...base, task: "topic" });
    await complete({ ...base, task: "paper" });
    assert.deepEqual(calls.map((c) => c.body.model), ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]);
  });

  it("honours GROQ_TOPIC_MODEL and GROQ_PAPER_MODEL", async () => {
    process.env.GROQ_TOPIC_MODEL = "qwen/qwen3.8-27b";
    process.env.GROQ_PAPER_MODEL = "openai/gpt-oss-20b";
    await complete({ ...base, task: "topic" });
    await complete({ ...base, task: "paper" });
    assert.deepEqual(calls.map((c) => c.body.model), ["qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
  });
});

describe("reasoning-model request shape", () => {
  it("gives gpt-oss headroom and keeps reasoning out of content", async () => {
    await complete({ ...base, task: "paper", maxTokens: 1200, json: true });
    const b = calls[0].body;
    assert.equal(b.max_completion_tokens, 1200 + GROQ_REASONING_HEADROOM);
    assert.equal(b.include_reasoning, false);
    assert.equal(b.reasoning_effort, "low");
    assert.equal(b.max_tokens, undefined);
    assert.deepEqual(b.response_format, { type: "json_object" });
  });

  it("hides qwen3 reasoning and sends no reasoning fields to other models", () => {
    assert.deepEqual(groqReasoningParams("qwen/qwen3.8-27b", 1000), { max_completion_tokens: 1000 + GROQ_REASONING_HEADROOM, reasoning_format: "hidden" });
    assert.deepEqual(groqReasoningParams("some/plain-model", 1000), { max_completion_tokens: 1000 });
  });

  it("parses JSON even when the reply still carries a <think> block with braces", async () => {
    groqReply = () => groqOk('<think>maybe {"a": 0}? no.</think>\n{"topics": ["x"]}');
    const out = await completeJson({ ...base, task: "topic" }, (v) => v as { topics: string[] });
    assert.deepEqual(out, { topics: ["x"] });
    assert.equal(stripThinking("reasoning only</think>answer"), "answer");
    assert.deepEqual(extractJson('```json\n{"k": 1}\n```'), { k: 1 });
  });

  it("explains an empty answer cut off by the token limit", async () => {
    groqReply = () => groqOk("", "length");
    await assert.rejects(complete({ ...base, task: "paper" }), /token limit on reasoning/);
  });
});

describe("404 model_not_found", () => {
  it("logs a pointer to the models endpoint and falls back to Gemini", async () => {
    process.env.GEMINI_API_KEY = "g-key";
    process.env.GROQ_PAPER_MODEL = "retired/model-a";
    groqReply = (b) => modelNotFound(String(b.model));

    assert.equal(await complete({ ...base, task: "paper" }), "from gemini");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /retired\/model-a/);
    assert.match(errors[0], /GET https:\/\/api\.groq\.com\/openai\/v1\/models/);
    assert.match(errors[0], /GROQ_PAPER_MODEL/);
    assert.match(errors[0], /Falling back to Gemini/);

    // Later calls skip the missing model and don't log again.
    calls = [];
    assert.equal(await complete({ ...base, task: "paper" }), "from gemini");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /generativelanguage/);
    assert.equal(errors.length, 1);
  });

  it("fails with a config error naming the env var when there is no Gemini key", async () => {
    process.env.GROQ_TOPIC_MODEL = "retired/model-b";
    groqReply = (b) => modelNotFound(String(b.model));
    await assert.rejects(complete({ ...base, task: "topic" }), (err: Error) => {
      assert.equal(err.name, "ConfigError");
      assert.match(err.message, /GROQ_TOPIC_MODEL/);
      assert.match(err.message, /\/openai\/v1\/models/);
      return true;
    });
    assert.match(errors[0], /Set GEMINI_API_KEY to fall back to Gemini/);
  });

  it("does not treat other errors as a missing model", async () => {
    groqReply = () => json({ error: { message: "bad request" } }, 400);
    await assert.rejects(complete({ ...base, task: "topic" }), /Groq responded 400/);
    assert.equal(errors.length, 0);
  });
});

const gem = { provider: "gemini" as const, system: "sys", prompt: "hi" };
const geminiCalls = () => calls.filter((c) => c.url.includes("generativelanguage"));
const groqCalls = () => calls.filter((c) => c.url.includes("api.groq.com"));

describe("gemini model selection", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "g-key";
  });

  it("defaults to gemini-3.5-flash-lite for both topics and papers (3.8 Flash's 20 requests a day can't carry a paper)", async () => {
    await complete({ ...gem, task: "topic" });
    await complete({ ...gem, task: "paper" });
    assert.match(calls[0].url, /\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
    assert.match(calls[1].url, /\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
    assert.ok(calls.every((c) => !c.url.includes("gemini-2.5")));
  });

  it("honours GEMINI_TOPIC_MODEL and GEMINI_PAPER_MODEL, with or without a models/ prefix", async () => {
    process.env.GEMINI_TOPIC_MODEL = "models/gemini-3.6-flash";
    process.env.GEMINI_PAPER_MODEL = "gemini-3.6-pro";
    await complete({ ...gem, task: "topic" });
    await complete({ ...gem, task: "paper" });
    assert.match(calls[0].url, /\/models\/gemini-3\.6-flash:generateContent$/);
    assert.match(calls[1].url, /\/models\/gemini-3\.6-pro:generateContent$/);
  });

  it("rejects non-text and paid-only models without calling Gemini", async () => {
    for (const m of ["gemini-3.5-flash-image", "gemini-3-tts", "lyria-2", "gemini-3-omni", "gemini-3-transcribe", "gemini-robotics-er", "antigravity-1", "deep-research-pro", "gemini-4-pro", "gemini-4.1-flash"]) {
      assert.ok(geminiModelProblem(m), m);
    }
    for (const m of ["gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.6-pro", "gemini-40"]) {
      assert.equal(geminiModelProblem(m), undefined, m);
    }

    delete process.env.GROQ_API_KEY;
    process.env.GEMINI_PAPER_MODEL = "gemini-4-pro";
    await assert.rejects(complete({ ...gem, task: "paper" }), (err: Error) => {
      assert.equal(err.name, "ConfigError");
      assert.match(err.message, /GEMINI_PAPER_MODEL="gemini-4-pro".*paid only/);
      return true;
    });
    assert.equal(calls.length, 0);
  });
});

describe("gemini thinking and token limits", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "g-key";
  });

  it("leaves thinking headroom and asks Gemini 3.x for a low thinking level", async () => {
    await complete({ ...gem, task: "paper", maxTokens: 6000, json: true });
    const cfg = calls[0].body.generationConfig as Record<string, unknown>;
    assert.equal(cfg.maxOutputTokens, 6000 + GEMINI_THINKING_HEADROOM);
    assert.deepEqual(cfg.thinkingConfig, { thinkingLevel: "low" });
    assert.equal(cfg.responseMimeType, "application/json");
    // Small requests still get room for an answer after thinking.
    assert.equal(geminiGenerationLimits("gemini-3.8-flash", 1200).maxOutputTokens, 4096 + GEMINI_THINKING_HEADROOM);
    assert.deepEqual(geminiGenerationLimits("gemma-3-27b-it", 1000), { maxOutputTokens: 4096 + GEMINI_THINKING_HEADROOM });
  });

  it("parses JSON when thought parts carry braces", async () => {
    geminiReply = () => geminiOk([{ text: 'maybe {"a": 0}? no.', thought: true }, { text: '{"topics": ["x"]}' }]);
    const out = await completeJson({ ...gem, task: "topic" }, (v) => v as { topics: string[] });
    assert.deepEqual(out, { topics: ["x"] });
  });

  it("explains an empty answer cut off by the token limit", async () => {
    geminiReply = () => geminiOk([{ text: "thinking…", thought: true }], "MAX_TOKENS");
    await assert.rejects(complete({ ...gem, task: "paper" }), /token limit on thinking.*GEMINI_PAPER_MODEL/);
  });
});

describe("gemini errors fall back to Groq", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "g-key";
  });

  it("404 no longer available: logs the models endpoint and falls back to Groq", async () => {
    process.env.GEMINI_PAPER_MODEL = "gemini-retired-a";
    process.env.GROQ_PAPER_MODEL = "openai/gpt-oss-120b";
    geminiReply = (url) => geminiGone(/models\/([^:]+)/.exec(url)![1]);

    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /gemini-retired-a/);
    assert.match(errors[0], /no longer available/);
    assert.match(errors[0], /GET https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models/);
    assert.match(errors[0], /GEMINI_PAPER_MODEL/);
    assert.match(errors[0], /Falling back to Groq \(GROQ_PAPER_MODEL=openai\/gpt-oss-120b\)/);
    assert.equal(groqCalls()[0].body.model, "openai/gpt-oss-120b");

    // Later calls skip the retired model and don't log again.
    calls = [];
    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(geminiCalls().length, 0);
    assert.equal(errors.length, 1);
  });

  it("404 without a Groq key: config error naming the env var", async () => {
    delete process.env.GROQ_API_KEY;
    process.env.GEMINI_TOPIC_MODEL = "gemini-retired-b";
    geminiReply = (url) => geminiGone(/models\/([^:]+)/.exec(url)![1]);
    await assert.rejects(complete({ ...gem, task: "topic" }), (err: Error) => {
      assert.equal(err.name, "ConfigError");
      assert.match(err.message, /GEMINI_TOPIC_MODEL/);
      assert.match(err.message, /\/v1beta\/models/);
      return true;
    });
    assert.match(errors[0], /Set GROQ_API_KEY to fall back to Groq/);
  });

  it("free tier with no quota: logs it, does not retry, and falls back to Groq", async () => {
    process.env.GEMINI_PAPER_MODEL = "gemini-paid-c";
    geminiReply = () => geminiQuota(FREE_TIER_ZERO);

    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(geminiCalls().length, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /free tier has no quota for model "gemini-paid-c"/);
    assert.match(errors[0], /GEMINI_PAPER_MODEL/);
    assert.match(errors[0], /Falling back to Groq/);
    assert.ok(isFreeTierNoQuota('{"message":"free_tier_requests","limit":0}'));
    assert.ok(!isFreeTierNoQuota("free_tier_requests, limit: 0.5"));
    assert.ok(!isFreeTierNoQuota("Quota exceeded for metric: generate_content_free_tier_requests, limit: 15"));
  });

  it("429 rate limit: logs it after retries and falls back to Groq", async () => {
    process.env.GEMINI_PAPER_MODEL = "gemini-busy-d";
    geminiReply = () => geminiQuota("Resource has been exhausted (e.g. check quota). free_tier_requests, limit: 15");

    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(geminiCalls().length, 3); // first attempt + 2 retries
    assert.equal(errors.length, 1);
    assert.match(errors[0], /rate limit or quota exceeded for model "gemini-busy-d" \(429\), still failing after 2 retries/);
    assert.match(errors[0], /Falling back to Groq/);

    // During the cool-down the next call goes straight to Groq ...
    calls = [];
    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(geminiCalls().length, 0);
    assert.equal(groqCalls().length, 1);

    // ... and a rate limit is transient, so the model is tried again after it.
    resetGeminiBusy();
    calls = [];
    await complete({ ...gem, task: "paper" });
    assert.equal(geminiCalls().length, 3);
  });

  it("429 without a Groq key: a retryable HttpError, not a config error", async () => {
    delete process.env.GROQ_API_KEY;
    process.env.GEMINI_PAPER_MODEL = "gemini-busy-e";
    geminiReply = () => geminiQuota("Resource has been exhausted (e.g. check quota).");
    await assert.rejects(complete({ ...gem, task: "paper" }), (err: Error & { status?: number }) => {
      assert.equal(err.name, "HttpError");
      assert.equal(err.status, 429);
      return true;
    });
  });

  it("never sends a fallback call back to the first provider", async () => {
    process.env.GEMINI_PAPER_MODEL = "gemini-retired-f";
    process.env.GROQ_PAPER_MODEL = "retired/model-f";
    geminiReply = (url) => geminiGone(/models\/([^:]+)/.exec(url)![1]);
    groqReply = (b) => modelNotFound(String(b.model));

    await assert.rejects(complete({ ...gem, task: "paper" }), (err: Error) => {
      assert.equal(err.name, "ConfigError");
      assert.match(err.message, /GROQ_PAPER_MODEL/);
      return true;
    });
    assert.equal(geminiCalls().length, 1);
    assert.equal(groqCalls().length, 1);
  });
});

describe("gemini 500/503 overload: retry with backoff, then Groq", () => {
  const overloaded = (status: number) =>
    json({ error: { code: status, message: "The model is overloaded due to high demand. Please try again later.", status: "UNAVAILABLE" } }, status);

  beforeEach(() => {
    process.env.GEMINI_API_KEY = "g-key";
  });

  it("treats only 500 and 503 as overload", () => {
    assert.ok(isGeminiOverloaded(503));
    assert.ok(isGeminiOverloaded(500));
    for (const s of [400, 404, 429, 501, 502]) assert.ok(!isGeminiOverloaded(s), String(s));
  });

  it("recovers when Gemini answers within the retries, without touching Groq", async () => {
    let n = 0;
    geminiReply = () => (++n <= 2 ? overloaded(503) : geminiOk([{ text: "from gemini" }]));
    assert.equal(await complete({ ...gem, task: "paper" }), "from gemini");
    assert.equal(geminiCalls().length, 3);
    assert.equal(groqCalls().length, 0);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Gemini 503 .*retry 1\/5/);
  });

  for (const status of [503, 500]) {
    it(`${status}: retries twice, then falls back to Groq once with a clear log line`, async () => {
      process.env.GEMINI_PAPER_MODEL = "gemini-busy-g";
      process.env.GROQ_PAPER_MODEL = "openai/gpt-oss-120b";
      geminiReply = () => overloaded(status);

      assert.equal(await complete({ ...gem, task: "paper" }), "hello");
      assert.equal(geminiCalls().length, 3, "first attempt + 2 retries");
      assert.equal(groqCalls().length, 1);
      assert.equal(groqCalls()[0].body.model, "openai/gpt-oss-120b");
      assert.equal(warnings.length, 2);
      assert.equal(errors.length, 1);
      assert.ok(errors[0].includes(`Gemini is overloaded for model "gemini-busy-g" (${status} "high demand"), still failing after 2 retries`), errors[0]);
      assert.match(errors[0], /Falling back to Groq \(GROQ_PAPER_MODEL=openai\/gpt-oss-120b\)/);

      // Overload is transient: after the cool-down the next call tries Gemini again.
      resetGeminiBusy();
      calls = [];
      await complete({ ...gem, task: "paper" });
      assert.equal(geminiCalls().length, 3);
    });
  }

  it("counts 429 and 503 answers together towards the busy limit", async () => {
    const seq = [503, 429, 503];
    let n = 0;
    geminiReply = () => {
      const st = seq[n++];
      return st === 429 ? geminiQuota("Resource has been exhausted (e.g. check quota).") : st ? overloaded(st) : geminiOk([{ text: "late" }]);
    };
    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(geminiCalls().length, 3, "first attempt + 2 retries, whatever mix of busy answers");
    assert.equal(groqCalls().length, 1);
  });

  it("network errors keep the full retry budget and do not trip the cool-down", async () => {
    let n = 0;
    geminiReply = () => {
      if (++n <= 3) throw new TypeError("fetch failed");
      return geminiOk([{ text: "after network blips" }]);
    };
    assert.equal(await complete({ ...gem, task: "paper" }), "after network blips");
    assert.equal(groqCalls().length, 0);
    geminiReply = () => geminiOk([{ text: "gemini again" }]);
    assert.equal(await complete({ ...gem, task: "paper" }), "gemini again");
  });

  it("uses GROQ_TOPIC_MODEL for topic calls", async () => {
    process.env.GROQ_TOPIC_MODEL = "qwen/qwen3.8-27b";
    geminiReply = () => overloaded(503);
    await complete({ ...gem, task: "topic" });
    assert.equal(groqCalls()[0].body.model, "qwen/qwen3.8-27b");
  });

  it("never loops back to Gemini when the Groq fallback also fails", async () => {
    geminiReply = () => overloaded(503);
    groqReply = () => json({ error: { message: "groq is down" } }, 503);
    await assert.rejects(complete({ ...gem, task: "paper" }), (err: Error & { status?: number }) => {
      assert.equal(err.name, "HttpError");
      assert.match(err.message, /Groq responded 503/);
      return true;
    });
    assert.equal(geminiCalls().length, 3);
    assert.equal(groqCalls().length, 4, "Groq's own retries only"); // Groq: first attempt + 3 retries
  });

  it("without a Groq key: a retryable HttpError carrying the status", async () => {
    delete process.env.GROQ_API_KEY;
    geminiReply = () => overloaded(503);
    await assert.rejects(complete({ ...gem, task: "paper" }), (err: Error & { status?: number }) => {
      assert.equal(err.name, "HttpError");
      assert.equal(err.status, 503);
      return true;
    });
    assert.match(errors[0], /Set GROQ_API_KEY to fall back to Groq/);
  });

  it("backoff grows exponentially with jitter and is capped", async () => {
    const { backoff } = await import("@/lib/http");
    for (let attempt = 0; attempt < 5; attempt++) {
      const exp = 1000 * 2 ** attempt;
      for (let i = 0; i < 50; i++) {
        const d = backoff(attempt, 1000, 16_000);
        assert.ok(d >= exp * 0.5 && d <= exp, `attempt ${attempt}: ${d}`);
      }
    }
    assert.ok(backoff(10, 1000, 16_000) <= 16_000);
    const samples = new Set(Array.from({ length: 20 }, () => backoff(3, 1000, 16_000)));
    assert.ok(samples.size > 1, "jitter varies the delay");
  });
});

// ---------------------------------------------------------------------------- free-tier limits

const GEMINI_DAILY_BODY = {
  error: {
    code: 429,
    message:
      "You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 500, model: gemini-3.5-flash-lite",
    status: "RESOURCE_EXHAUSTED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.QuotaFailure",
        violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier", quotaValue: "500" }],
      },
      { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "43s" },
    ],
  },
};
const geminiDaily = () => new Response(JSON.stringify(GEMINI_DAILY_BODY), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "0" } });
const groq429 = (text: string, retryAfter = "8") =>
  new Response(JSON.stringify({ error: { message: text, type: "tokens", code: "rate_limit_exceeded" } }), {
    status: 429,
    headers: { "Content-Type": "application/json", "Retry-After": retryAfter },
  });
const GROQ_RPD = "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on requests per day (RPD): Limit 1000, Used 1000, Requested 1. Please try again in 1m26.4s.";
const GROQ_TPM = "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 6500, Requested 2400. Please try again in 7.5s.";
const groqWithUsage = (content: string, prompt_tokens: number, completion_tokens: number) =>
  json({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens } });

describe("limits helpers", () => {
  it("finds the next midnight in Pacific time, across daylight-saving changes", async () => {
    const { nextPacificMidnight, pacificDay } = await import("@/lib/llm/limits");
    // 2026-12-08 15:30 PST (UTC-8) → 2026-12-09 00:00 PST = 08:00 UTC.
    assert.equal(nextPacificMidnight(Date.parse("2026-12-08T23:30:00Z")), Date.parse("2026-12-09T08:00:00Z"));
    // Summer (PDT, UTC-7): 2026-07-01 22:00 PDT → 2026-07-02 07:00 UTC.
    assert.equal(nextPacificMidnight(Date.parse("2026-07-02T05:00:00Z")), Date.parse("2026-07-02T07:00:00Z"));
    // The day clocks fall back (2026-11-01 is 25 hours long): midnight is 08:00 UTC on 11-02.
    assert.equal(nextPacificMidnight(Date.parse("2026-11-01T12:00:00Z")), Date.parse("2026-11-02T08:00:00Z"));
    // The day clocks spring forward (2026-03-08 is 23 hours long): midnight is 07:00 UTC on 03-09.
    assert.equal(nextPacificMidnight(Date.parse("2026-03-08T12:00:00Z")), Date.parse("2026-03-09T07:00:00Z"));
    assert.equal(pacificDay(Date.parse("2026-12-09T07:59:00Z")), "2026-12-08");
  });

  it("tells daily quota errors from per-minute ones", async () => {
    const { isDailyQuotaError } = await import("@/lib/llm/limits");
    assert.ok(isDailyQuotaError(JSON.stringify(GEMINI_DAILY_BODY)));
    assert.ok(isDailyQuotaError(GROQ_RPD));
    assert.ok(isDailyQuotaError("on tokens per day (TPD): Limit 200000, Used 199000, Requested 3000"));
    assert.ok(!isDailyQuotaError(GROQ_TPM));
    assert.ok(!isDailyQuotaError("quotaId: GenerateRequestsPerMinutePerProjectPerModel-FreeTier, limit: 15"));
  });

  it("a rate window waits exactly until the oldest use leaves it", async () => {
    const { RateWindow } = await import("@/lib/llm/limits");
    const w = new RateWindow(() => 8000);
    const t0 = fakeNow;
    await w.acquire(5000);
    fakeNow += 10_000;
    assert.equal(w.delayFor(3000), 0, "fits beside the first request");
    assert.equal(w.delayFor(3500), 50_000, "waits for the first request to age out");
    const r = await w.acquire(3500);
    assert.equal(r.waitedMs, 50_000);
    assert.equal(fakeNow - t0, 60_000);
    r.settle(1000);
    assert.equal(w.used(), 1000);
  });

  it("parses how long Groq asks to wait", async () => {
    const { groqRetryDelayMs } = await import("@/lib/llm");
    assert.equal(groqRetryDelayMs(new Response(""), "Please try again in 7.5s."), 7500);
    assert.equal(groqRetryDelayMs(new Response(""), "Please try again in 1m26.4s."), 86_400);
    assert.equal(groqRetryDelayMs(new Response(""), "Please try again in 350ms."), 350);
    assert.equal(groqRetryDelayMs(new Response("", { headers: { "Retry-After": "3" } }), "no hint"), 3000);
  });
});

describe("daily quota exhaustion: no retries, fall back at once, remember until midnight Pacific", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "g-key";
  });

  it("Gemini daily 429: one attempt, no backoff, straight to Groq; later calls skip Gemini until midnight", async () => {
    geminiReply = () => geminiDaily();
    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(geminiCalls().length, 1, "no retries");
    assert.equal(groqCalls().length, 1);
    assert.equal(warnings.length, 0, "no retry was scheduled");
    assert.equal(errors.length, 1);
    assert.match(errors[0], /daily quota for model "gemini-3\.5-flash-lite" is used up .*Not retrying; skipping it until midnight Pacific.*Falling back to Groq/);

    calls = [];
    assert.equal(await complete({ ...gem, task: "paper" }), "hello");
    assert.equal(await complete({ ...gem, task: "topic" }), "hello", "topics use the same model, so they skip it too");
    assert.equal(geminiCalls().length, 0);
    assert.equal(groqCalls().length, 2);

    // After midnight Pacific, Gemini is tried again.
    const { nextPacificMidnight } = await import("@/lib/llm/limits");
    fakeNow = nextPacificMidnight(fakeNow) + 1000;
    geminiReply = () => geminiOk([{ text: "gemini is back" }]);
    calls = [];
    assert.equal(await complete({ ...gem, task: "paper" }), "gemini is back");
  });

  it("Groq daily 429 (RPD): no retry, falls back to Gemini, and later Groq calls go straight to Gemini", async () => {
    groqReply = () => groq429(GROQ_RPD, "86");
    assert.equal(await complete({ ...base, task: "paper" }), "from gemini");
    assert.equal(groqCalls().length, 1);
    assert.equal(sleeps.length, 0, "no waiting for a daily limit");
    assert.match(errors[0], /Groq's daily quota for "openai\/gpt-oss-120b" is used up.*Falling back to Gemini/);

    calls = [];
    assert.equal(await complete({ ...base, task: "paper" }), "from gemini");
    assert.equal(groqCalls().length, 0);
    // The topic model is a different Groq model with its own quota.
    groqReply = (b) => (b.model === "openai/gpt-oss-120b" ? groq429(GROQ_RPD) : groqOk("hello"));
    calls = [];
    assert.equal(await complete({ ...base, task: "topic" }), "hello");
    assert.equal(groqCalls()[0].body.model, "openai/gpt-oss-20b");
  });

  it("resolveProvider prefers the provider that still has quota", async () => {
    const { resolveProvider } = await import("@/lib/llm");
    process.env.PAPER_PROVIDER = "gemini";
    try {
      assert.equal(resolveProvider("paper"), "gemini");
      geminiReply = () => geminiDaily();
      await complete({ ...gem, task: "paper" });
      assert.equal(resolveProvider("paper"), "groq");
    } finally {
      delete process.env.PAPER_PROVIDER;
    }
  });

  it("every provider out of quota: a friendly CapacityError, without further requests", async () => {
    const { resolveProvider } = await import("@/lib/llm");
    geminiReply = () => geminiDaily();
    groqReply = () => groq429(GROQ_RPD.replace("requests per day (RPD)", "tokens per day (TPD)"));
    await assert.rejects(complete({ ...gem, task: "paper" }), (err: Error) => {
      assert.equal(err.name, "CapacityError");
      assert.match(err.message, /^Daily capacity reached: .*Please try again tomorrow \(the quota resets at midnight Pacific time, in about \d+ (hours|minutes)\)\.$/);
      return true;
    });
    assert.equal(geminiCalls().length, 1);
    assert.equal(groqCalls().length, 1);

    calls = [];
    await assert.rejects(complete({ ...base, task: "paper" }), { name: "CapacityError" });
    assert.throws(() => resolveProvider("paper"), { name: "CapacityError" });
    assert.equal(calls.length, 0);
  });

  it("with a single provider configured, its daily quota running out is a CapacityError", async () => {
    delete process.env.GEMINI_API_KEY;
    groqReply = () => groq429(GROQ_RPD);
    await assert.rejects(complete({ ...base, task: "paper" }), { name: "CapacityError" });
  });

  it("the HTTP API answers a CapacityError with 429, the friendly message and Retry-After", async () => {
    const { errorResponse } = await import("@/lib/api");
    const { CapacityError } = await import("@/lib/llm");
    const res = errorResponse(new CapacityError(Date.now() + 3 * 3_600_000));
    assert.equal(res.status, 429);
    const body = (await res.json()) as { error: string; retryAt: string };
    assert.match(body.error, /Daily capacity reached.*try again tomorrow/);
    assert.ok(Number(res.headers.get("retry-after")) > 3 * 3600 - 60);
  });
});

describe("Groq daily token budget (GROQ_TPD)", () => {
  it("counts tokens Groq reports and stops sending once the day's budget can't fit a request", async () => {
    process.env.GROQ_TPD = "9000";
    groqReply = () => groqWithUsage("ok", 3000, 1500);
    await complete({ ...base, task: "paper", maxTokens: 500 });
    calls = [];
    // 4,500 used; the next request needs ~1,500+ tokens of output alone, plus a 3,000-token prompt.
    await assert.rejects(complete({ ...base, task: "paper", maxTokens: 3000, prompt: "x".repeat(10_000) }), (err: Error) => {
      assert.equal(err.name, "CapacityError");
      return true;
    });
    assert.equal(calls.length, 0, "nothing sent once the budget is gone");
    assert.match(errors[0], /4,500 of the 9,000 tokens a day \(GROQ_TPD\) already used/);
  });

  it("with Gemini configured, falls back to Gemini instead", async () => {
    process.env.GEMINI_API_KEY = "g-key";
    process.env.GROQ_TPD = "100";
    assert.equal(await complete({ ...base, task: "paper" }), "from gemini");
    assert.equal(groqCalls().length, 0);
  });
});

describe("Groq requests stay under 8K tokens (prompt + max output)", () => {
  it("planGroqRequest keeps small requests as they are", async () => {
    const { planGroqRequest } = await import("@/lib/llm");
    const plan = planGroqRequest({ system: "s", prompt: "short", maxTokens: 1200 }, "openai/gpt-oss-120b", 7600);
    assert.equal(plan.trimmed, "none");
    assert.equal(plan.maxCompletionTokens, 1200 + GROQ_REASONING_HEADROOM);
  });

  it("rebuilds an oversized prompt with fit(), keeping the full answer limit", async () => {
    const { planGroqRequest } = await import("@/lib/llm");
    const budgets: number[] = [];
    const fit = (max: number) => {
      budgets.push(max);
      return { system: "s", prompt: "y".repeat(Math.floor(max * 3)) };
    };
    const plan = planGroqRequest({ system: "s", prompt: "x".repeat(60_000), maxTokens: 2000, fit }, "openai/gpt-oss-120b", 7600);
    assert.equal(plan.trimmed, "fit");
    assert.deepEqual(budgets, [7600 - 2000 - GROQ_REASONING_HEADROOM]);
    assert.equal(plan.maxCompletionTokens, 2000 + GROQ_REASONING_HEADROOM);
    assert.ok(plan.totalTokens <= 7600, String(plan.totalTokens));
  });

  it("without fit(), cuts the prompt but keeps its closing instructions", async () => {
    const { planGroqRequest, GROQ_MIN_COMPLETION } = await import("@/lib/llm");
    const prompt = `${"x".repeat(60_000)}\nWrite the "Methods" section now.`;
    const plan = planGroqRequest({ system: "s", prompt, maxTokens: 6000 }, "openai/gpt-oss-120b", 7600);
    assert.equal(plan.trimmed, "cut");
    assert.ok(plan.totalTokens <= 7600, String(plan.totalTokens));
    assert.ok(plan.maxCompletionTokens >= GROQ_MIN_COMPLETION);
    assert.ok(plan.prompt.endsWith('Write the "Methods" section now.'));
    assert.match(plan.prompt, /shortened to fit/);
  });

  it("sends Groq a trimmed prompt and lowered max_completion_tokens; Gemini still gets the full prompt", async () => {
    const full = { system: "sys", prompt: "z".repeat(40_000) };
    const fit = (max: number) => ({ system: "sys", prompt: "z".repeat(Math.floor(max * 3)) });
    await complete({ ...base, task: "paper", ...full, fit, maxTokens: 8000 });
    const b = calls[0].body as { max_completion_tokens: number; messages: { content: string }[] };
    const promptTokens = Math.ceil((b.messages[0].content.length + b.messages[1].content.length) / 3.3);
    assert.ok(promptTokens + b.max_completion_tokens <= 8000, `${promptTokens} + ${b.max_completion_tokens}`);
    assert.ok(b.max_completion_tokens < 8000 + GROQ_REASONING_HEADROOM);

    process.env.GEMINI_API_KEY = "g-key";
    calls = [];
    await complete({ ...gem, task: "paper", ...full, fit, maxTokens: 8000 });
    const g = calls[0].body as { contents: { parts: { text: string }[] }[] };
    assert.equal(g.contents[0].parts[0].text.length, 40_000);
  });

  it("a 413 'request too large' is retried smaller", async () => {
    let n = 0;
    groqReply = () =>
      ++n === 1
        ? json({ error: { message: "Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Requested 9100, please reduce your message size and try again." } }, 413)
        : groqOk("smaller worked");
    assert.equal(await complete({ ...base, task: "paper", prompt: "q".repeat(30_000), maxTokens: 3000 }), "smaller worked");
    const [first, second] = groqCalls().map((c) => c.body.max_completion_tokens as number);
    assert.ok(second <= first);
    assert.ok(groqCalls()[1].body.messages && JSON.stringify(groqCalls()[1].body).length < JSON.stringify(groqCalls()[0].body).length);
  });
});

describe("Groq tokens-per-minute: wait for room instead of failing", () => {
  it("waits just long enough for the window to free up", async () => {
    groqReply = () => groqWithUsage("ok", 1000, 4000);
    const t0 = fakeNow;
    await complete({ ...base, task: "paper", maxTokens: 3000 }); // 5,000 tokens counted
    fakeNow += 15_000;
    await complete({ ...base, task: "paper", maxTokens: 3000 }); // needs ~4,000+ more: over 8,000
    assert.deepEqual(sleeps, [45_000], "waited until the first call left the 60 s window");
    assert.equal(fakeNow - t0, 60_000);
    assert.equal(groqCalls().length, 2);
  });

  it("a per-minute 429 waits the time Groq asks for (plus a margin) and retries", async () => {
    let n = 0;
    groqReply = () => (++n === 1 ? groq429(GROQ_TPM) : groqOk("after waiting"));
    assert.equal(await complete({ ...base, task: "paper" }), "after waiting");
    assert.deepEqual(sleeps, [7750]);
    assert.match(warnings[0], /Groq 429 \(per-minute limit\).*waiting 7\.5s, retry 1\/4/);
    assert.equal(errors.length, 0);
  });

  it("never runs two Groq calls at the same time", async () => {
    let inFlight = 0;
    let max = 0;
    groqReply = async () => {
      max = Math.max(max, ++inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return groqOk("one at a time");
    };
    process.env.MAX_CONCURRENT_LLM_CALLS = "4";
    process.env.GROQ_TPM = "1000000";
    await Promise.all([1, 2, 3].map(() => complete({ ...base, task: "paper" })));
    assert.equal(max, 1);
  });
});

describe("Gemini requests per minute and concurrency", () => {
  beforeEach(() => {
    process.env.GEMINI_API_KEY = "g-key";
  });

  it("holds the 16th request of a minute until the first one is a minute old", async () => {
    const t0 = fakeNow;
    for (let i = 0; i < 15; i++) await complete({ ...gem, task: "paper" });
    assert.equal(sleeps.length, 0);
    await complete({ ...gem, task: "paper" });
    assert.deepEqual(sleeps, [60_000]);
    assert.equal(fakeNow - t0, 60_000);
  });

  it("runs up to MAX_CONCURRENT_LLM_CALLS (default 2) Gemini calls at once", async () => {
    let inFlight = 0;
    let max = 0;
    geminiReply = async () => {
      max = Math.max(max, ++inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return geminiOk([{ text: "ok" }]);
    };
    await Promise.all([1, 2, 3, 4].map(() => complete({ ...gem, task: "paper" })));
    assert.equal(max, 2);
  });

  it("section waves: 2 at once on Gemini, 1 when the calls go to Groq", async () => {
    const { parallelCallsFor } = await import("@/lib/llm");
    assert.equal(parallelCallsFor("gemini", "paper"), 2);
    assert.equal(parallelCallsFor("groq", "paper"), 1);
    process.env.MAX_CONCURRENT_LLM_CALLS = "3";
    assert.equal(parallelCallsFor("groq", "paper"), 1, "Groq stays at 1 whatever the setting");
    geminiReply = () => geminiDaily();
    await complete({ ...gem, task: "paper" });
    assert.equal(parallelCallsFor("gemini", "paper"), 1, "Gemini is out for the day, so the calls go to Groq");
  });
});

describe("token accounting", () => {
  it("records each call's input and output tokens under its span's stage, by provider", async () => {
    const { Recorder, summarizeTokens, timed, withRecorder } = await import("@/lib/perf/timing");
    process.env.GEMINI_API_KEY = "g-key";
    geminiReply = () =>
      json({ candidates: [{ content: { parts: [{ text: "body" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 800, thoughtsTokenCount: 150 } });
    groqReply = () => groqWithUsage("abstract", 900, 300);
    const rec = new Recorder();
    await withRecorder(rec, async () => {
      await timed("section", "Intro", () => complete({ ...gem, task: "paper" }));
      await timed("section", "Methods", () => complete({ ...gem, task: "paper" }));
      await timed("abstract", "abstract", () => complete({ ...base, task: "paper" }));
    });
    const t = summarizeTokens(rec.entries);
    assert.deepEqual(
      t.rows.map((r) => [r.provider, r.stage, r.calls, r.input, r.output]),
      [
        ["gemini", "section", 2, 2400, 1900],
        ["groq", "abstract", 1, 900, 300],
      ],
    );
    assert.deepEqual([t.total.calls, t.total.input, t.total.output], [3, 3300, 2200]);
    assert.match(t.table, /Σ gemini/);
    assert.match(t.table, /TOTAL\s+\| all\s+\|\s+3 \|\s+3,300 \|\s+2,200/);
  });

  it("a fallback call is charged to the provider that answered", async () => {
    const { Recorder, summarizeTokens, timed, withRecorder } = await import("@/lib/perf/timing");
    process.env.GEMINI_API_KEY = "g-key";
    geminiReply = () => geminiDaily();
    groqReply = () => groqWithUsage("ok", 500, 200);
    const rec = new Recorder();
    await withRecorder(rec, () => timed("outline", "outline", () => complete({ ...gem, task: "paper" })));
    assert.deepEqual(summarizeTokens(rec.entries).rows.map((r) => [r.provider, r.stage, r.calls]), [["groq", "outline", 1]]);
  });
});
