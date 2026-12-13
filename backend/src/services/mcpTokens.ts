import { awaitingVerification } from "../auth/accounts";
import { findUserById } from "../auth/service";
import { db, now } from "../db";
import { httpError, newId, sha256 } from "../lib/util";
import type { McpTokenRow, McpTokenScope, UserRow } from "../types";

export const MAX_MCP_TOKENS_PER_USER = 10;
const TOUCH_EVERY_MS = 60_000;

export interface McpTokenPublic {
  id: string;
  name: string;
  tokenPrefix: string;
  scope: McpTokenScope;
  createdAt: number;
  expiresAt: number | null;
  expired: boolean;
  lastUsedAt: number | null;
  lastIp: string | null;
}

export function publicMcpToken(row: McpTokenRow, t = now()): McpTokenPublic {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scope: row.scope,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    expired: row.expires_at != null && row.expires_at <= t,
    lastUsedAt: row.last_used_at,
    lastIp: row.last_ip,
  };
}

/**
 * Create a personal access token for the MCP endpoint (`mmm_…`).
 * The plaintext token is returned once; only its SHA-256 hash and prefix are persisted.
 */
export function createMcpToken(
  userId: string,
  input: { name: string; scope: McpTokenScope; expiresInDays: number | null },
): { token: string; info: McpTokenPublic } {
  const t = now();
  const activeCount =
    db
      .query<{ n: number }, { u: string; t: number }>(
        "SELECT COUNT(*) AS n FROM mcp_tokens WHERE user_id = $u AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $t)",
      )
      .get({ u: userId, t })?.n ?? 0;
  if (activeCount >= MAX_MCP_TOKENS_PER_USER) {
    httpError(
      409,
      `You can have at most ${MAX_MCP_TOKENS_PER_USER} active MCP tokens. Revoke an existing token first.`,
      "too_many_tokens",
    );
  }
  const id = newId(12);
  const token = `mmm_${newId(32)}`;
  const prefix = token.slice(0, 10);
  const expiresAt = input.expiresInDays != null ? t + input.expiresInDays * 24 * 3600_000 : null;
  db.query(
    `INSERT INTO mcp_tokens (id, user_id, name, token_prefix, token_hash, scope, created_at, expires_at)
     VALUES ($id, $u, $name, $prefix, $hash, $scope, $t, $exp)`,
  ).run({
    id,
    u: userId,
    name: input.name.trim(),
    prefix,
    hash: sha256(token),
    scope: input.scope,
    t,
    exp: expiresAt,
  });
  const row = db.query<McpTokenRow, { id: string }>("SELECT * FROM mcp_tokens WHERE id = $id").get({ id })!;
  return { token, info: publicMcpToken(row, t) };
}

export function listMcpTokens(userId: string): McpTokenPublic[] {
  const t = now();
  const rows = db
    .query<McpTokenRow, { u: string }>(
      "SELECT * FROM mcp_tokens WHERE user_id = $u AND revoked_at IS NULL ORDER BY created_at DESC",
    )
    .all({ u: userId });
  return rows.map((r) => publicMcpToken(r, t));
}

export function revokeMcpToken(userId: string, tokenId: string): boolean {
  const res = db
    .query("UPDATE mcp_tokens SET revoked_at = $t WHERE id = $id AND user_id = $u AND revoked_at IS NULL")
    .run({ id: tokenId, u: userId, t: now() });
  return res.changes > 0;
}

/** Revoke every active MCP token owned by `userId` (used on password reset/change and account disable). */
export function revokeAllUserMcpTokens(userId: string): number {
  const res = db
    .query("UPDATE mcp_tokens SET revoked_at = $t WHERE user_id = $u AND revoked_at IS NULL")
    .run({ u: userId, t: now() });
  return res.changes;
}

/**
 * Resolve a Bearer token sent to `/mcp`. Returns null if invalid, expired, revoked,
 * awaiting verification, or belonging to a disabled account.
 */
export function resolveMcpToken(token: string, ip: string): { token: McpTokenRow; user: UserRow } | null {
  if (!token.startsWith("mmm_") || token.length < 20) return null;
  const row = db
    .query<McpTokenRow, { h: string }>("SELECT * FROM mcp_tokens WHERE token_hash = $h AND revoked_at IS NULL")
    .get({ h: sha256(token) });
  if (!row) return null;
  const t = now();
  if (row.expires_at != null && row.expires_at <= t) return null;
  const user = findUserById(row.user_id);
  if (!user || user.disabled || awaitingVerification(user)) return null;
  if (!row.last_used_at || t - row.last_used_at > TOUCH_EVERY_MS || row.last_ip !== ip) {
    db.query("UPDATE mcp_tokens SET last_used_at = $t, last_ip = $ip WHERE id = $id").run({
      id: row.id,
      t,
      ip,
    });
  }
  return { token: row, user };
}
