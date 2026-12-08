"use client";

import { useEffect, useState } from "react";
import type { PaperView } from "@/lib/paper/view";

const isFinal = (p: PaperView | null) => p?.status === "done" || p?.status === "failed";

/**
 * Live paper status. Prefers the SSE progress stream (which also drives the job); falls back to
 * polling the status endpoint if EventSource is unavailable or keeps failing.
 */
export function usePaper(id: string) {
  const [paper, setPaper] = useState<PaperView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [transport, setTransport] = useState<"stream" | "poll">("stream");

  useEffect(() => {
    let cancelled = false;
    let es: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;

    const poll = async () => {
      try {
        const res = await fetch(`/api/papers/${id}`, { cache: "no-store" });
        const body = await res.json();
        if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
        if (cancelled) return;
        setPaper(body);
        setError(null);
        if (isFinal(body)) return;
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      }
      if (!cancelled) timer = setTimeout(poll, 2500);
    };

    const startPolling = () => {
      setTransport("poll");
      void poll();
    };

    if (typeof EventSource === "undefined") {
      startPolling();
    } else {
      es = new EventSource(`/api/papers/${id}/stream`);
      es.addEventListener("paper", (e) => {
        failures = 0;
        setPaper(JSON.parse((e as MessageEvent).data));
        setError(null);
      });
      es.addEventListener("end", () => es?.close());
      es.addEventListener("failure", (e) => setError(JSON.parse((e as MessageEvent).data).error));
      // The server closes the stream every ~50s and EventSource reconnects; only give up on repeated failures.
      es.onerror = () => {
        failures++;
        if (failures >= 3 && es) {
          es.close();
          startPolling();
        }
      };
    }

    return () => {
      cancelled = true;
      es?.close();
      clearTimeout(timer);
    };
  }, [id]);

  return { paper, error, transport };
}
