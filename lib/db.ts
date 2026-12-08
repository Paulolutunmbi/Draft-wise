import "server-only";
import mongoose from "mongoose";
import { env } from "@/lib/env";

type Cache = { conn: typeof mongoose | null; promise: Promise<typeof mongoose> | null };

// Reuse the connection across hot reloads and warm serverless invocations.
const g = globalThis as typeof globalThis & { __mongoose?: Cache };
const cache: Cache = (g.__mongoose ??= { conn: null, promise: null });

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function isDbConfigured(): boolean {
  return !!env.mongoUri;
}

export async function connectDb(): Promise<typeof mongoose> {
  const uri = env.mongoUri;
  if (!uri) throw new ConfigError("MONGODB_URI is not set. Add it to .env.local.");
  if (cache.conn) return cache.conn;
  cache.promise ??= mongoose.connect(uri, { bufferCommands: false, serverSelectionTimeoutMS: 10_000 }).catch((err) => {
    cache.promise = null;
    throw err;
  });
  cache.conn = await cache.promise;
  return cache.conn;
}
