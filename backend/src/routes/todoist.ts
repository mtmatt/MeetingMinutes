import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/middleware";
import { RateLimiter } from "../auth/ratelimit";
import { httpError } from "../lib/util";
import {
  TodoistError,
  disconnectTodoist,
  getTodoistProjectsAndPlan,
  saveTodoistProject,
  saveTodoistToken,
} from "../services/todoist";
import type { AppEnv } from "../types";
import { SMALL_JSON_LIMIT_BYTES, body } from "./validate";

export const todoistRoutes = new Hono<AppEnv>();
todoistRoutes.use(requireUser);

const todoistTokenLimiter = new RateLimiter(10, 15 * 60_000);
const todoistProjectsLimiter = new RateLimiter(30, 15 * 60_000);

function checkLimit(limiter: RateLimiter, key: string, message: string) {
  const retry = limiter.check(key);
  if (retry > 0) httpError(429, message, "rate_limited", { retryAfter: retry });
  limiter.hit(key);
}

todoistRoutes.get("/status", (c) => {
  const user = c.get("user");
  return c.json({
    connected: !!user.todoist_token_enc,
    projectId: user.todoist_project_id ?? null,
  });
});

todoistRoutes.put("/token", async (c) => {
  const user = c.get("user");
  checkLimit(todoistTokenLimiter, user.id, "Too many Todoist connection attempts. Try again later.");
  const input = await body(
    c,
    z.object({
      token: z.string().trim().min(10, "Enter a valid Todoist API token.").max(256),
      projectId: z.string().trim().max(64).nullable().optional(),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  try {
    const res = await saveTodoistToken(user.id, input.token, input.projectId);
    return c.json({ connected: true, projectId: res.projectId, projects: res.projects, isPremium: res.isPremium });
  } catch (e) {
    if (e instanceof TodoistError) httpError(e.status, e.message, e.code);
    throw e;
  }
});

todoistRoutes.patch("/settings", async (c) => {
  const user = c.get("user");
  const input = await body(
    c,
    z.object({
      projectId: z.string().trim().max(64).nullable(),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  saveTodoistProject(user.id, input.projectId);
  return c.json({ ok: true, projectId: input.projectId?.trim() || null });
});

todoistRoutes.delete("/token", (c) => {
  disconnectTodoist(c.get("user").id);
  return c.json({ ok: true, connected: false });
});

todoistRoutes.get("/projects", async (c) => {
  const user = c.get("user");
  checkLimit(todoistProjectsLimiter, user.id, "Too many Todoist project lookups. Try again shortly.");
  try {
    const { projects, isPremium } = await getTodoistProjectsAndPlan(user);
    return c.json({ projects, isPremium });
  } catch (e) {
    if (e instanceof TodoistError) httpError(e.status, e.message, e.code);
    throw e;
  }
});
