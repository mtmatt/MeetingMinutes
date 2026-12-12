import { Hono } from "hono";
import { z } from "zod";
import { requireUser } from "../auth/middleware";
import { config } from "../config";
import { httpError } from "../lib/util";
import { getUserMcpUsageToday } from "../services/mcpRateLimit";
import { mcpSettings } from "../services/mcpSettings";
import { MAX_MCP_TOKENS_PER_USER, createMcpToken, listMcpTokens, revokeMcpToken } from "../services/mcpTokens";
import type { AppEnv } from "../types";
import { SMALL_JSON_LIMIT_BYTES, body } from "./validate";

export const mcpTokenRoutes = new Hono<AppEnv>();
mcpTokenRoutes.use(requireUser);

mcpTokenRoutes.get("/", (c) => {
  const user = c.get("user");
  const base = config.publicUrl || new URL(c.req.url).origin;
  const limits = mcpSettings();
  return c.json({
    enabled: limits.enabled,
    endpoint: `${base}/mcp`,
    tokens: listMcpTokens(user.id),
    limits,
    usageToday: getUserMcpUsageToday(user.id),
    maxTokens: MAX_MCP_TOKENS_PER_USER,
  });
});

mcpTokenRoutes.post("/", async (c) => {
  const user = c.get("user");
  const input = await body(
    c,
    z.object({
      name: z.string().trim().min(1, "Enter a token name.").max(80),
      scope: z.enum(["read", "read_write"]).default("read"),
      expiresInDays: z.number().int().min(1).max(365).nullable().default(90),
    }),
    SMALL_JSON_LIMIT_BYTES,
  );
  const created = createMcpToken(user.id, input);
  return c.json(created, 201);
});

mcpTokenRoutes.delete("/:id", (c) => {
  const ok = revokeMcpToken(c.get("user").id, c.req.param("id"));
  if (!ok) httpError(404, "Token not found.", "not_found");
  return c.json({ ok: true });
});
