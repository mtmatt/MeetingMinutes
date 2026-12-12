import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { config } from "../config";
import {
  acquireConcurrency,
  checkDailyQuota,
  globalWindow,
  ipWindow,
  mcpAuthFailIpLimiter,
  recordMcpUsage,
  userHourWindow,
  userMinuteWindow,
} from "../services/mcpRateLimit";
import {
  DEFAULT_PROTOCOL_VERSION,
  MAX_MCP_REQUEST_BYTES,
  handleMcpRequest,
  negotiateProtocolVersion,
  operationCost,
  type JsonRpcRequest,
} from "../services/mcpServer";
import { mcpSettings } from "../services/mcpSettings";
import { resolveMcpToken } from "../services/mcpTokens";
import type { AppEnv, McpTokenRow, UserRow } from "../types";
import { readText } from "./validate";

export const mcpRoutes = new Hono<AppEnv>();

mcpRoutes.use(compress());
mcpRoutes.use(async (c, next) => {
  await next();
  if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
});

function isAllowedMcpOrigin(c: Context<AppEnv>, origin: string): boolean {
  if (config.publicUrl) {
    try {
      if (new URL(origin).origin === new URL(config.publicUrl).origin) return true;
    } catch {
      /* fall through */
    }
  }
  const host = c.req.header("host");
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status: 400 | 429 | 503,
  headers: Record<string, string> = {},
  data?: unknown,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    }),
    {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
    },
  );
}

function authenticateMcp(
  c: Context<AppEnv>,
  settings: ReturnType<typeof mcpSettings>,
): { token: McpTokenRow; user: UserRow } | Response {
  const origin = c.req.header("origin");
  if (origin && !isAllowedMcpOrigin(c, origin)) {
    c.set("errorCode", "csrf");
    return c.json({ error: "Cross-origin request rejected.", code: "csrf" }, 403);
  }
  if (!settings.enabled) {
    return jsonRpcError(null, -32000, "MCP access is disabled by the site administrator.", 503);
  }
  const ip = c.get("clientIp");
  const ipCheck = ipWindow.check(ip, 1, settings.ipRequestsPerMinute);
  if (!ipCheck.allowed) {
    c.set("mcpAuthBlocked", true);
    c.set("errorCode", "mcp_auth_rate_limited");
    return jsonRpcError(null, -32029, "Too many MCP requests from this IP address.", 429, {
      "Retry-After": String(ipCheck.retryAfterSec),
    });
  }
  ipWindow.hit(ip, 1);

  const authRetry = mcpAuthFailIpLimiter.check(ip);
  if (authRetry > 0) {
    c.set("mcpAuthBlocked", true);
    c.set("errorCode", "mcp_auth_rate_limited");
    return jsonRpcError(null, -32029, `Too many failed MCP authentication attempts. Try again in ${authRetry}s.`, 429, {
      "Retry-After": String(authRetry),
    });
  }

  const auth = c.req.header("authorization") ?? "";
  const rawToken = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const resolved = rawToken ? resolveMcpToken(rawToken, ip) : null;
  if (!resolved) {
    mcpAuthFailIpLimiter.hit(ip);
    c.set("errorCode", "unauthenticated");
    return c.json(
      { error: "Invalid or expired MCP token.", code: "unauthenticated" },
      401,
      { "WWW-Authenticate": 'Bearer realm="MeetingMinutes MCP"' },
    );
  }
  c.set("mcpScope", resolved.token.scope);
  return resolved;
}

mcpRoutes.get("/", (c) => {
  const settings = mcpSettings();
  const auth = authenticateMcp(c, settings);
  if (auth instanceof Response) return auth;
  return new Response("Method Not Allowed\n", {
    status: 405,
    headers: { Allow: "POST, DELETE", "Content-Type": "text/plain; charset=utf-8" },
  });
});

mcpRoutes.delete("/", (c) => {
  const settings = mcpSettings();
  const auth = authenticateMcp(c, settings);
  if (auth instanceof Response) return auth;
  return new Response(null, { status: 204 });
});

mcpRoutes.post("/", async (c) => {
  const settings = mcpSettings();
  const auth = authenticateMcp(c, settings);
  if (auth instanceof Response) return auth;
  const { user, token } = auth;

  const text = await readText(c, MAX_MCP_REQUEST_BYTES);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return jsonRpcError(null, -32700, "Parse error.", 400);
  }
  if (Array.isArray(raw)) {
    return jsonRpcError(null, -32600, "Batch requests are not supported.", 400);
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    (raw as Record<string, unknown>).jsonrpc !== "2.0" ||
    typeof (raw as Record<string, unknown>).method !== "string" ||
    !(raw as Record<string, unknown>).method
  ) {
    const reqId =
      raw && typeof raw === "object" && (typeof (raw as any).id === "string" || typeof (raw as any).id === "number")
        ? (raw as any).id
        : null;
    return jsonRpcError(reqId, -32600, "Invalid JSON-RPC 2.0 request.", 400);
  }

  const rpc = raw as JsonRpcRequest;
  const rpcId = rpc.id !== undefined ? rpc.id : null;
  const weight = operationCost(rpc.method, rpc.params?.name);

  const slot = acquireConcurrency(user.id, settings.maxConcurrentPerUser, settings.globalMaxConcurrent);
  if (!slot.ok) {
    recordMcpUsage(user.id, { requests: 0, costUnits: 0, bytesOut: 0, rateLimited: 1 });
    c.set("errorCode", "mcp_rate_limited");
    return jsonRpcError(
      rpcId,
      -32029,
      "Too many concurrent MCP requests. Wait for an in-flight request to complete.",
      429,
      {
        "Retry-After": String(slot.retryAfterSec),
        "X-RateLimit-Limit": String(settings.maxConcurrentPerUser),
        "X-RateLimit-Remaining": "0",
      },
      { retryAfterSec: slot.retryAfterSec, scope: slot.reason },
    );
  }

  try {
    const globalCheck = globalWindow.check("global", weight, settings.globalRequestsPerMinute);
    if (!globalCheck.allowed) {
      recordMcpUsage(user.id, { requests: 0, costUnits: 0, bytesOut: 0, rateLimited: 1 });
      c.set("errorCode", "mcp_rate_limited");
      return jsonRpcError(
        rpcId,
        -32029,
        `Server MCP traffic limit reached. Retry in ${globalCheck.retryAfterSec}s.`,
        429,
        {
          "Retry-After": String(globalCheck.retryAfterSec),
          "X-RateLimit-Limit": String(settings.globalRequestsPerMinute),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(globalCheck.resetAtSec),
        },
        { retryAfterSec: globalCheck.retryAfterSec, scope: "global_rpm" },
      );
    }

    const minCheck = userMinuteWindow.check(user.id, weight, settings.requestsPerMinute);
    if (!minCheck.allowed) {
      recordMcpUsage(user.id, { requests: 0, costUnits: 0, bytesOut: 0, rateLimited: 1 });
      c.set("errorCode", "mcp_rate_limited");
      return jsonRpcError(
        rpcId,
        -32029,
        `Per-minute MCP rate limit exceeded. Retry in ${minCheck.retryAfterSec}s.`,
        429,
        {
          "Retry-After": String(minCheck.retryAfterSec),
          "X-RateLimit-Limit": String(settings.requestsPerMinute),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(minCheck.resetAtSec),
        },
        { retryAfterSec: minCheck.retryAfterSec, scope: "user_rpm" },
      );
    }

    const hourCheck = userHourWindow.check(user.id, weight, settings.requestsPerHour);
    if (!hourCheck.allowed) {
      recordMcpUsage(user.id, { requests: 0, costUnits: 0, bytesOut: 0, rateLimited: 1 });
      c.set("errorCode", "mcp_rate_limited");
      return jsonRpcError(
        rpcId,
        -32029,
        `Hourly MCP rate limit exceeded. Retry in ${hourCheck.retryAfterSec}s.`,
        429,
        {
          "Retry-After": String(hourCheck.retryAfterSec),
          "X-RateLimit-Limit": String(settings.requestsPerHour),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(hourCheck.resetAtSec),
        },
        { retryAfterSec: hourCheck.retryAfterSec, scope: "user_rph" },
      );
    }

    const daily = checkDailyQuota(user.id, settings);
    if (!daily.allowed) {
      recordMcpUsage(user.id, { requests: 0, costUnits: 0, bytesOut: 0, rateLimited: 1 });
      c.set("errorCode", "mcp_rate_limited");
      const msg =
        daily.reason === "daily_bandwidth"
          ? `Daily MCP data transfer limit (${settings.maxBytesPerDayMb} MB) exceeded.`
          : `Daily MCP request quota (${settings.requestsPerDay}) exceeded.`;
      return jsonRpcError(
        rpcId,
        -32029,
        msg,
        429,
        {
          "Retry-After": String(daily.retryAfterSec),
          "X-RateLimit-Limit": String(settings.requestsPerDay),
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Reset": String(Math.floor(Date.now() / 1000) + daily.retryAfterSec),
        },
        { retryAfterSec: daily.retryAfterSec, scope: daily.reason },
      );
    }

    globalWindow.hit("global", weight);
    userMinuteWindow.hit(user.id, weight);
    userHourWindow.hit(user.id, weight);

    const remainingAfter = Math.max(0, minCheck.remaining - weight);
    const rateHeaders = {
      "X-RateLimit-Limit": String(settings.requestsPerMinute),
      "X-RateLimit-Remaining": String(remainingAfter),
      "X-RateLimit-Reset": String(minCheck.resetAtSec),
    };

    if (rpc.id === undefined) {
      recordMcpUsage(user.id, { requests: 1, costUnits: weight, bytesOut: 0, rateLimited: 0 });
      return new Response(null, {
        status: 202,
        headers: {
          ...rateHeaders,
          "MCP-Protocol-Version": negotiateProtocolVersion(c.req.header("mcp-protocol-version")),
        },
      });
    }

    const response = await handleMcpRequest(rpc, {
      user,
      token,
      origin: config.publicUrl || new URL(c.req.url).origin,
    });
    const json = JSON.stringify(response);
    const bytesOut = Buffer.byteLength(json, "utf8");
    recordMcpUsage(user.id, { requests: 1, costUnits: weight, bytesOut, rateLimited: 0 });

    const protoVersion =
      rpc.method === "initialize" && response.result && typeof response.result === "object"
        ? String((response.result as Record<string, unknown>).protocolVersion ?? DEFAULT_PROTOCOL_VERSION)
        : negotiateProtocolVersion(c.req.header("mcp-protocol-version"));

    return new Response(json, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "MCP-Protocol-Version": protoVersion,
        ...rateHeaders,
      },
    });
  } finally {
    slot.release();
  }
});
