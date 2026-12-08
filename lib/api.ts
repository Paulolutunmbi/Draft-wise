import "server-only";
import mongoose from "mongoose";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ConfigError, connectDb } from "@/lib/db";
import { CapacityError } from "@/lib/llm/limits";
import { Paper, type PaperRecord } from "@/lib/models/Paper";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function errorResponse(err: unknown): NextResponse {
  if (err instanceof ApiError) return NextResponse.json({ error: err.message }, { status: err.status });
  if (err instanceof ZodError) {
    return NextResponse.json({ error: "Invalid request", issues: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }, { status: 400 });
  }
  if (err instanceof ConfigError) return NextResponse.json({ error: err.message }, { status: 503 });
  if (err instanceof CapacityError) {
    const retryAfter = String(Math.max(60, Math.ceil((err.retryAt - Date.now()) / 1000)));
    return NextResponse.json({ error: err.message, retryAt: new Date(err.retryAt).toISOString() }, { status: 429, headers: { "Retry-After": retryAfter } });
  }
  console.error(err);
  return NextResponse.json({ error: (err as Error)?.message || "Unexpected server error" }, { status: 500 });
}

export async function loadPaper(id: string): Promise<PaperRecord> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, "Paper not found");
  await connectDb();
  // Timing spans are instrumentation, never shown: leave them in the database.
  const paper = await Paper.findById(id, { timings: 0 }).lean<PaperRecord>();
  if (!paper) throw new ApiError(404, "Paper not found");
  return paper;
}
