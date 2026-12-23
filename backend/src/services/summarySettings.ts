import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import { config } from "../config";
import { parseJson } from "../lib/util";
import type { SummaryProvider } from "../types";
import { API_PROVIDERS, PROVIDER_INFO, providerHost, type ApiProvider } from "./summaryApis";
import { deleteSetting, readSetting, settingMeta, writeSetting } from "./settingsStore";

/**
 * Which model writes summaries, as chosen by an administrator.
 *
 * The environment (.env) gives the defaults. Once an administrator saves the
 * settings on the admin page they are kept in the database and take
 * precedence, until they are reset. Secrets (LLM_API_KEY, ANTHROPIC_API_KEY and
 * the other providers' keys) are never part of these settings: they stay in the
 * environment and never reach the browser.
 */

/** Model names as providers and servers spell them: "batiai/qwen3.8-27b:q3", "Qwen/Qwen3-14B-AWQ", "claude-haiku-5-5", "anthropic/claude-haiku-4.5". */
export const MODEL_NAME = /^[\w][\w.:/@+-]{0,199}$/;

export const baseUrl = z
  .string()
  .trim()
  .max(300)
  // The address of the server, not of one endpoint: API docs often show the full
  // chat URL (…/v1/chat/completions, …/api/chat), which people paste as is.
  .transform((s) => s.replace(/\/+$/, "").replace(/\/(chat\/completions|completions|models|api\/chat|api\/generate)$/i, "").replace(/\/+$/, ""))
  .refine((s) => {
    try {
      const u = new URL(s);
      return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash && !isForbiddenHost(s);
    } catch {
      return false;
    }
  }, "Enter the server address as http://host:port (no user name, password or query).");

export const localSettingsSchema = z.object({
  api: z.enum(["ollama", "openai"]),
  baseUrl,
  model: z.string().trim().regex(MODEL_NAME, "Enter a model name such as batiai/qwen3.8-27b:q3."),
  contextTokens: z.number().int().min(4096).max(1_048_576),
  think: z.boolean(),
  keepAliveSec: z.number().int().min(0).max(86_400),
  /** The model reads pictures: summaries are shown the meeting's slides. Hosted models always can. */
  vision: z.boolean().default(false),
});

/** A hosted model: the provider (with its fixed address) and the model name. */
export const apiSettingsSchema = z.object({
  provider: z.enum(API_PROVIDERS),
  model: z.string().trim().regex(MODEL_NAME, "Enter a model name such as claude-haiku-5-5."),
  /** Largest context to use when the provider does not say (Anthropic does; most OpenAI-compatible APIs do not). */
  contextTokens: z.number().int().min(8192).max(2_000_000),
});

export const summarySettingsSchema = z.object({
  provider: z.enum(["local", "api"]),
  local: localSettingsSchema,
  api: apiSettingsSchema,
});

export type LocalModelSettings = z.infer<typeof localSettingsSchema>;
export type ApiModelSettings = z.infer<typeof apiSettingsSchema>;
export type SummarySettings = z.infer<typeof summarySettingsSchema>;

const KEY = "summarizer";

/** The settings .env describes; used until an administrator saves others. */
export function defaultSummarySettings(): SummarySettings {
  return {
    provider: config.summary.provider,
    local: {
      api: config.llm.api,
      baseUrl: config.llm.baseUrl,
      model: config.llm.model,
      contextTokens: config.llm.contextTokens,
      think: config.llm.think,
      keepAliveSec: config.llm.keepAliveSec,
      vision: config.llm.vision,
    },
    api: {
      provider: config.summary.apiProvider,
      model: config.summary.apiModel || PROVIDER_INFO[config.summary.apiProvider].defaultModel,
      contextTokens: config.summary.apiContextTokens,
    },
  };
}

/** Whether summaries written with these settings can be shown pictures (the meeting's slides). */
export function summaryVision(s: SummarySettings = summarySettings()): boolean {
  return s.provider === "api" || s.local.vision;
}

/**
 * The settings in force. Saved settings are merged over the defaults field by
 * field, so a setting added in a later version starts at its default.
 */
export function summarySettings(): SummarySettings {
  const defaults = defaultSummarySettings();
  const value = readSetting(KEY);
  if (value === null) return defaults;
  const saved = parseJson<Partial<SummarySettings> & { provider?: string }>(value, {});
  const merged = {
    // Codex was removed: settings saved with it fall back to the default.
    provider: saved.provider === "local" || saved.provider === "api" ? saved.provider : defaults.provider,
    local: { ...defaults.local, ...(saved.local ?? {}) },
    api: { ...defaults.api, ...(saved.api ?? {}) },
  };
  const parsed = summarySettingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : defaults;
}

export function summarySettingsMeta() {
  return settingMeta(KEY);
}

export function saveSummarySettings(settings: SummarySettings, userId: string): SummarySettings {
  writeSetting(KEY, summarySettingsSchema.parse(settings), userId);
  return summarySettings();
}

/** Forget what was saved: the .env defaults apply again. */
export function resetSummarySettings(): SummarySettings {
  deleteSetting(KEY);
  return summarySettings();
}

/** Expand an IPv6 address into 8 16-bit groups (or null if invalid). */
function expandIpv6(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1 or 64:ff9b::10.0.0.1) to two 16-bit hex groups.
  let s = ip.toLowerCase();
  const v4Tail = s.match(/:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Tail && isIP(v4Tail[1]!) === 4) {
    const oct = v4Tail[1]!.split(".").map(Number);
    const hi = ((oct[0]! << 8) | oct[1]!).toString(16);
    const lo = ((oct[2]! << 8) | oct[3]!).toString(16);
    s = s.slice(0, s.length - v4Tail[1]!.length) + `${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => Number.parseInt(g, 16));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? nums : null;
}

function ipv4FromGroups(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Strip IPv6 brackets and trailing dot, lower-case, and unwrap embedded IPv4 from
 * IPv4-mapped (::ffff:0:0/96), SIIT (::ffff:0:0:0/96), NAT64 (64:ff9b::/96, 64:ff9b:1::/48),
 * 6to4 (2002::/16), Teredo (2001:0000::/32), and deprecated IPv4-compatible (::/96) addresses.
 */
function normalizeIp(raw: string): string {
  const host = raw.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const g = expandIpv6(host);
  if (!g) return host;
  // ::ffff:a.b.c.d (IPv4-mapped)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return ipv4FromGroups(g[6]!, g[7]!);
  }
  // ::ffff:0:a.b.c.d (SIIT)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return ipv4FromGroups(g[6]!, g[7]!);
  }
  // 64:ff9b::/96 or 64:ff9b:1::/48 (NAT64 well-known / local-use)
  if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
    return ipv4FromGroups(g[6]!, g[7]!);
  }
  // 2002::/16 (6to4 embeds IPv4 in groups 1 and 2)
  if (g[0] === 0x2002) {
    return ipv4FromGroups(g[1]!, g[2]!);
  }
  // 2001:0000::/32 (Teredo embeds obfuscated IPv4 in groups 6 and 7, XOR 0xffff)
  if (g[0] === 0x2001 && g[1] === 0x0000) {
    return ipv4FromGroups(g[6]! ^ 0xffff, g[7]! ^ 0xffff);
  }
  // Deprecated IPv4-compatible ::a.b.c.d (exclude :: and ::1)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && (g[6]! !== 0 || g[7]! > 1)) {
    return ipv4FromGroups(g[6]!, g[7]!);
  }
  return host;
}

/** True for cloud metadata, link-local, multicast, reserved, and unspecified ("any") IP addresses. */
export function isForbiddenIp(raw: string): boolean {
  const host = normalizeIp(raw);
  if (isIP(host) === 4) {
    const [x, y] = host.split(".").map(Number) as [number, number];
    if (x === 0) return true; // 0.0.0.0/8
    if (x === 169 && y === 254) return true; // link-local / cloud metadata
    if (host === "100.100.100.200") return true; // Alibaba Cloud metadata
    if (x >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
    return false;
  }
  const g = expandIpv6(host);
  if (g) {
    // :: (unspecified)
    if (g.every((v) => v === 0)) return true;
    // fe80::/10 (link-local)
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((g[0]! & 0xff00) === 0xff00) return true;
    // 100::/64 (discard-only)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // fd00:ec2::254 (AWS IMDSv2 IPv6)
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 0x0254) return true;
    // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64 (defense-in-depth even if embedded IPv4 looked public)
    if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
    return false;
  }
  return /^0+(?:\.\d{1,3}){0,3}$/.test(host) || host === "::";
}

/** True for IPv4/IPv6 loopback addresses (including IPv4-mapped IPv6). */
export function isLoopbackIp(raw: string): boolean {
  const host = normalizeIp(raw);
  return host === "::1" || /^(?:0{1,4}:){7}0{0,3}1$/.test(host) || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** True for private/internal non-loopback addresses (RFC 1918, CGNAT 100.64/10, benchmark 198.18/15, IPv6 ULA fc00::/7). */
export function isPrivateIp(raw: string): boolean {
  const host = normalizeIp(raw);
  if (isIP(host) === 4) {
    const [x, y] = host.split(".").map(Number) as [number, number];
    return (
      x === 10 ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && y === 168) ||
      (x === 100 && y >= 64 && y <= 127) ||
      (x === 198 && (y === 18 || y === 19))
    );
  }
  const g = expandIpv6(host);
  if (g) return (g[0]! & 0xfe00) === 0xfc00;
  return false;
}

/**
 * Addresses no setting may point at: the cloud metadata service (169.254.169.254
 * and its names) and the rest of the link-local range, and "any address" (0.0.0.0).
 * On a cloud machine they hand out the machine's own credentials.
 */
export function isForbiddenHost(url: string): boolean {
  try {
    const host = normalizeIp(new URL(url).hostname);
    return (
      isForbiddenIp(host) ||
      host === "metadata" ||
      host === "instance-data" ||
      host === "metadata.goog" ||
      host.endsWith(".metadata.goog") ||
      host === "metadata.google.internal" ||
      host.endsWith(".metadata.google.internal")
    );
  } catch {
    return true;
  }
}

/** True when the address is this machine, so transcripts sent to it stay on the server. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = normalizeIp(new URL(url).hostname);
    return host === "localhost" || host.endsWith(".localhost") || isLoopbackIp(host);
  } catch {
    return false;
  }
}

/** True when the URL hostname is a literal private network IP address (RFC 1918 / CGNAT / ULA). */
export function isPrivateUrl(url: string): boolean {
  try {
    return isPrivateIp(new URL(url).hostname);
  } catch {
    return false;
  }
}

export interface SafeHostOptions {
  allowLoopback?: boolean;
  /** Default true (local model servers may live on a LAN box); false for public webhook targets like wake URLs. */
  allowPrivate?: boolean;
  resolve?: (host: string) => Promise<string[]>;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/**
 * Resolve and validate every IP address a URL's hostname maps to. Fails closed
 * on DNS errors and returns the validated addresses so callers can pin the
 * outbound socket to them (preventing DNS rebinding TOCTOU).
 */
export async function resolveSafeAddresses(url: string, opts: SafeHostOptions = {}): Promise<ResolvedAddress[]> {
  if (isForbiddenHost(url)) throw new Error("Refused: forbidden target address.");
  const allowLoopback = opts.allowLoopback ?? false;
  const allowPrivate = opts.allowPrivate ?? true;
  if (!allowLoopback && isLoopbackUrl(url)) throw new Error("Refused: target address points to this machine.");
  if (!allowPrivate && isPrivateUrl(url)) throw new Error("Refused: target address points to a private network.");
  const host = normalizeIp(new URL(url).hostname);
  const literalFamily = isIP(host);
  if (literalFamily) return [{ address: host, family: literalFamily === 6 ? 6 : 4 }];
  let raw: ResolvedAddress[];
  try {
    raw = opts.resolve
      ? (await opts.resolve(host)).map((a) => ({ address: a, family: isIP(normalizeIp(a)) === 6 ? 6 : 4 }))
      : (await lookup(host, { all: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
  } catch {
    throw new Error("Refused: could not resolve target host.");
  }
  if (!raw.length) throw new Error("Refused: could not resolve target host.");
  for (const { address } of raw) {
    if (isForbiddenIp(address)) throw new Error("Refused: host resolves to a forbidden network address.");
    if (!allowLoopback && isLoopbackIp(address)) throw new Error("Refused: host resolves to this machine.");
    if (!allowPrivate && !isLoopbackIp(address) && isPrivateIp(address)) throw new Error("Refused: host resolves to a private network address.");
  }
  return raw;
}

/**
 * Verify a URL and the IP addresses its hostname resolves to before making an
 * outbound request, blocking DNS names that point to cloud metadata, link-local,
 * or (when disallowed) loopback/private addresses.
 */
export async function assertSafeHost(url: string, opts: SafeHostOptions = {}): Promise<void> {
  await resolveSafeAddresses(url, opts);
}

/** What people starting a summary are told about where it is written. */
export function publicSummarizerInfo(s: SummarySettings = summarySettings()): {
  provider: SummaryProvider;
  /** The hosted provider ("anthropic"…), for provider "api". */
  vendor: ApiProvider | null;
  model: string | null;
  /** Local model on this machine: the transcript never leaves the server. */
  onServer: boolean;
  /** Host the transcript is sent to: a hosted provider's, or a model server's on another machine (null when on this server). */
  host: string | null;
  /** The model reads pictures, so a meeting's slides go into its summaries. */
  vision: boolean;
} {
  if (s.provider === "api") {
    return { provider: "api", vendor: s.api.provider, model: s.api.model, onServer: false, host: providerHost(s.api.provider), vision: true };
  }
  const onServer = isLoopbackUrl(s.local.baseUrl);
  return { provider: "local", vendor: null, model: s.local.model, onServer, host: onServer ? null : new URL(s.local.baseUrl).host, vision: s.local.vision };
}
