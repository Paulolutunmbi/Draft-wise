import "server-only";
import mongoose from "mongoose";
import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ConfigError, connectDb } from "@/lib/db";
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
  console.error(err);
  return NextResponse.json({ error: (err as Error)?.message || "Unexpected server error" }, { status: 500 });
}

export async function loadPaper(id: string): Promise<PaperRecord> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, "Paper not found");
  await connectDb();
  const paper = await Paper.findById(id).lean<PaperRecord>();
  if (!paper) throw new ApiError(404, "Paper not found");
  return paper;
}
