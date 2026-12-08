import "server-only";
import { parseMaxConcurrent } from "@/lib/batch/concurrency";

export type LlmProvider = "groq" | "gemini";

// Groq retires models with little notice. List what your key can use with
// GET https://api.groq.com/openai/v1/models and override via GROQ_TOPIC_MODEL / GROQ_PAPER_MODEL.
const DEFAULT_GROQ_TOPIC_MODEL = "openai/gpt-oss-20b";
const DEFAULT_GROQ_PAPER_MODEL = "openai/gpt-oss-120b";
// Google retires Gemini models for new projects too. List what your key can use with
// GET https://generativelanguage.googleapis.com/v1beta/models and override via
// GEMINI_TOPIC_MODEL / GEMINI_PAPER_MODEL (text-generation models only). Both default to Flash-Lite:
// its free tier allows 15 requests/min and 500/day, while gemini-3.8-flash allows only 5/min and
// 20/day, too few for even one paper.
const DEFAULT_GEMINI_TOPIC_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_GEMINI_PAPER_MODEL = "gemini-3.5-flash-lite";

function str(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

function int(name: string, fallback: number): number {
  const v = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

function provider(name: string, fallback: LlmProvider): LlmProvider {
  const v = str(name)?.toLowerCase();
  return v === "groq" || v === "gemini" ? v : fallback;
}

/** All server-side configuration. Read lazily so tests/scripts can set env first. */
export const env = {
  get groqKey() {
    return str("GROQ_API_KEY");
  },
  get geminiKey() {
    return str("GEMINI_API_KEY");
  },
  /** Groq model for topic suggestions (a text-generation model your key can use). */
  get groqTopicModel() {
    return str("GROQ_TOPIC_MODEL") ?? DEFAULT_GROQ_TOPIC_MODEL;
  },
  /** Groq model for outlines, sections and abstracts. */
  get groqPaperModel() {
    return str("GROQ_PAPER_MODEL") ?? DEFAULT_GROQ_PAPER_MODEL;
  },
  /** Gemini model for topic suggestions (a text-generation model your key can use). */
  get geminiTopicModel() {
    return str("GEMINI_TOPIC_MODEL") ?? DEFAULT_GEMINI_TOPIC_MODEL;
  },
  /** Gemini model for outlines, sections and abstracts. */
  get geminiPaperModel() {
    return str("GEMINI_PAPER_MODEL") ?? DEFAULT_GEMINI_PAPER_MODEL;
  },
  get openAlexKey() {
    return str("OPENALEX_API_KEY");
  },
  get semanticScholarKey() {
    return str("SEMANTIC_SCHOLAR_API_KEY");
  },
  get crossrefMailto() {
    return str("CROSSREF_MAILTO");
  },
  get mongoUri() {
    return str("MONGODB_URI");
  },
  get topicProvider() {
    return provider("TOPIC_PROVIDER", "groq");
  },
  get paperProvider() {
    return provider("PAPER_PROVIDER", "gemini");
  },
  /** How long one worker invocation keeps starting new steps (ms). */
  get jobBudgetMs() {
    return int("JOB_STEP_BUDGET_MS", 30_000);
  },
  /** Timeout for a single LLM call (ms). */
  get llmTimeoutMs() {
    return int("LLM_TIMEOUT_MS", 50_000);
  },
  /**
   * Gemini calls in flight at once across the app, and the size of a section-writing wave (default 2,
   * max 8). Groq calls always run one at a time, whatever this says (see lib/llm).
   */
  get maxConcurrentLlmCalls() {
    return Math.min(8, int("MAX_CONCURRENT_LLM_CALLS", 2));
  },
  /** Gemini free-tier requests per minute per model (GEMINI_RPM, default 15). */
  get geminiRpm() {
    return int("GEMINI_RPM", 15);
  },
  /** Groq free-tier requests per minute per model (GROQ_RPM, default 30). */
  get groqRpm() {
    return int("GROQ_RPM", 30);
  },
  /** Groq free-tier tokens per minute per model, counting prompt plus max output (GROQ_TPM, default 8,000). */
  get groqTpm() {
    return int("GROQ_TPM", 8_000);
  },
  /** Groq free-tier tokens per day per model (GROQ_TPD, default 200,000). */
  get groqTpd() {
    return int("GROQ_TPD", 200_000);
  },
  /** Papers generated at the same time across the app (MAX_CONCURRENT_PAPERS, default 1, max 3). */
  get maxConcurrentPapers() {
    return parseMaxConcurrent(process.env.MAX_CONCURRENT_PAPERS);
  },
};
