import { errorResponse, loadPaper } from "@/lib/api";
import { needsWorker, processJob } from "@/lib/paper/runner";
import { toPaperView } from "@/lib/paper/serialize";

export const maxDuration = 60;

const POLL_MS = 1200;
/** Close before the platform timeout; EventSource reconnects automatically. */
const STREAM_MS = 50_000;

/**
 * Server-Sent Events progress stream. While the connection is open this request also drives the
 * job (if no other worker holds the lease), so progress streams in as each step is persisted.
 */
export async function GET(req: Request, ctx: RouteContext<"/api/papers/[id]">) {
  let id: string;
  try {
    id = (await ctx.params).id;
    await loadPaper(id);
  } catch (err) {
    return errorResponse(err);
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {}
      };
      req.signal.addEventListener("abort", close);
      const send = (event: string, data: unknown) => {
        if (!closed) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      controller.enqueue(encoder.encode("retry: 2000\n\n"));

      const started = Date.now();
      let lastUpdated = "";
      let worker: Promise<void> | null = null;
      try {
        while (!closed && Date.now() - started < STREAM_MS) {
          const paper = await loadPaper(id);
          const updated = new Date(paper.updatedAt).toISOString();
          if (updated !== lastUpdated) {
            lastUpdated = updated;
            send("paper", toPaperView(paper));
          }
          if (paper.status === "done" || paper.status === "failed") {
            send("end", { status: paper.status });
            break;
          }
          if (!worker && needsWorker(paper)) {
            // Leave ~10s so the last step can finish before the stream (and function) ends.
            worker = processJob(id, Math.max(5_000, STREAM_MS - (Date.now() - started) - 10_000))
              .catch((e) => console.error(`[job ${id}]`, e))
              .finally(() => (worker = null));
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
      } catch (err) {
        // Not "error": that name collides with EventSource's built-in connection-error event.
        send("failure", { error: (err as Error).message });
      } finally {
        if (worker) await worker; // don't abandon a step mid-flight
        close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
