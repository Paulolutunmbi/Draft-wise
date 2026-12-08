/**
 * LLM client: Groq model selection per task, reasoning-model request shape, JSON parsing with
 * reasoning output, the 404 model_not_found → Gemini fallback, Gemini model selection and thinking
 * limits, the Gemini 404 / 429 / free-tier-quota → Groq fallback, and 500/503 retries with backoff
 * before the Groq fallback. HTTP is mocked at fetch.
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
  stripThinking,
} from "@/lib/llm";

type Call = { url: string; body: Record<string, unknown> };
let calls: Call[] = [];
let groqReply: (body: Record<string, unknown>) => Response;
let geminiReply: (url: string, body: Record<string, unknown>) => Response;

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

const ENV_KEYS = ["GROQ_API_KEY", "GEMINI_API_KEY", "GROQ_TOPIC_MODEL", "GROQ_PAPER_MODEL", "GEMINI_TOPIC_MODEL", "GEMINI_PAPER_MODEL"];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realConsoleError = console.error;
const realConsoleWarn = console.warn;
let warnings: string[] = [];
// No real waiting between retries in tests.
Object.assign(geminiRetryPolicy, { baseDelayMs: 1, maxDelayMs: 4 });
let errors: string[] = [];

beforeEach(() => {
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

  it("defaults to gemini-3.5-flash-lite for topics and gemini-3.8-flash for papers", async () => {
    await complete({ ...gem, task: "topic" });
    await complete({ ...gem, task: "paper" });
    assert.match(calls[0].url, /\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
    assert.match(calls[1].url, /\/v1beta\/models\/gemini-3\.8-flash:generateContent$/);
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
    assert.equal(geminiCalls().length, 6); // first attempt + 5 retries
    assert.equal(errors.length, 1);
    assert.match(errors[0], /rate limit or quota exceeded for model "gemini-busy-d" \(429\)/);
    assert.match(errors[0], /Falling back to Groq/);

    // A rate limit is transient, so the model is tried again next time.
    calls = [];
    await complete({ ...gem, task: "paper" });
    assert.equal(geminiCalls().length, 6);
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
    geminiReply = () => (++n <= 3 ? overloaded(503) : geminiOk([{ text: "from gemini" }]));
    assert.equal(await complete({ ...gem, task: "paper" }), "from gemini");
    assert.equal(geminiCalls().length, 4);
    assert.equal(groqCalls().length, 0);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 3);
    assert.match(warnings[0], /Gemini 503 .*retry 1\/5/);
  });

  for (const status of [503, 500]) {
    it(`${status}: retries 5 times, then falls back to Groq once with a clear log line`, async () => {
      process.env.GEMINI_PAPER_MODEL = "gemini-busy-g";
      process.env.GROQ_PAPER_MODEL = "openai/gpt-oss-120b";
      geminiReply = () => overloaded(status);

      assert.equal(await complete({ ...gem, task: "paper" }), "hello");
      assert.equal(geminiCalls().length, 6, "first attempt + 5 retries");
      assert.equal(groqCalls().length, 1);
      assert.equal(groqCalls()[0].body.model, "openai/gpt-oss-120b");
      assert.equal(warnings.length, 5);
      assert.equal(errors.length, 1);
      assert.ok(errors[0].includes(`Gemini is overloaded for model "gemini-busy-g" (${status} "high demand"), still failing after 5 retries`), errors[0]);
      assert.match(errors[0], /Falling back to Groq \(GROQ_PAPER_MODEL=openai\/gpt-oss-120b\)/);

      // Overload is transient: the next call tries Gemini again.
      calls = [];
      await complete({ ...gem, task: "paper" });
      assert.equal(geminiCalls().length, 6);
    });
  }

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
    assert.equal(geminiCalls().length, 6);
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
