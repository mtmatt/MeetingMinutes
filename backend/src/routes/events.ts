import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { getCookie } from "hono/cookie";
import { requireUser } from "../auth/middleware";
import { SESSION_COOKIE, resolveSession } from "../auth/service";
import { httpError } from "../lib/util";
import { MAX_SSE_PER_USER, subscribe, userListenerCount, type AppEvent } from "../services/events";
import type { AppEnv } from "../types";

export const eventRoutes = new Hono<AppEnv>();
eventRoutes.use(requireUser);

/** Server-sent events stream of changes to the signed-in user's meetings. */
eventRoutes.get("/", (c) => {
  const userId = c.get("user").id;
  if (userListenerCount(userId) >= MAX_SSE_PER_USER) {
    httpError(429, "Too many open event streams for this account.", "rate_limited");
  }
  const token = getCookie(c, SESSION_COOKIE) ?? "";
  /** Signed out, session revoked or account disabled: the stream ends too. */
  const stillValid = () => resolveSession(token)?.user.id === userId;
  c.header("X-Accel-Buffering", "no");
  c.header("Cache-Control", "no-cache, no-transform");
  return streamSSE(c, async (stream) => {
    const queue: AppEvent[] = [];
    let wake: (() => void) | null = null;
    const unsubscribe = subscribe(userId, (e) => {
      queue.push(e);
      wake?.();
    });
    stream.onAbort(() => {
      unsubscribe();
      wake?.();
    });
    try {
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted && !stream.closed) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(done, 20_000);
            wake = done;
          });
          wake = null;
        }
        if (stream.aborted || stream.closed) break;
        if (!stillValid()) break;
        if (queue.length === 0) {
          await stream.write(": ping\n\n");
          continue;
        }
        // Coalesce bursts (progress updates) into one message per meeting.
        const batch = queue.splice(0, queue.length);
        const seen = new Set<string>();
        const unique: AppEvent[] = [];
        for (let i = batch.length - 1; i >= 0; i--) {
          const key = JSON.stringify(batch[i]);
          if (seen.has(key)) continue;
          seen.add(key);
          unique.push(batch[i]!);
        }
        for (const e of unique.reverse()) await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
      }
    } finally {
      unsubscribe();
    }
  });
});
