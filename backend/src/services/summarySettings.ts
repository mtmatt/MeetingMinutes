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

/** Strip IPv6 brackets and trailing dot, lower-case, and unwrap IPv4-mapped IPv6 (dotted or WHATWG hex form). */
function normalizeIp(raw: string): string {
  const host = raw.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const dotted = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (dotted && isIP(dotted[1]!) === 4) return dotted[1]!;
  // WHATWG URL normalizes "[::ffff:127.0.0.1]" to "::ffff:7f00:1".
  const hex = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hex) {
    const hi = Number.parseInt(hex[1]!, 16);
    const lo = Number.parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return host;
}

/** True for cloud metadata, link-local, and unspecified ("any") IP addresses. */
export function isForbiddenIp(raw: string): boolean {
  const host = normalizeIp(raw);
  return (
    /^169\.254\./.test(host) ||
    /^0+(?:\.\d{1,3}){0,3}$/.test(host) ||
    host === "::" ||
    /^(?:0{1,4}:){7}0{1,4}$/.test(host) ||
    /^fe[89ab][0-9a-f]?:/.test(host) ||
    host === "fd00:ec2::254"
  );
}

/** True for IPv4/IPv6 loopback addresses (including IPv4-mapped IPv6). */
export function isLoopbackIp(raw: string): boolean {
  const host = normalizeIp(raw);
  return host === "::1" || /^(?:0{1,4}:){7}0{0,3}1$/.test(host) || /^127(?:\.\d{1,3}){3}$/.test(host);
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

/**
 * Verify a URL and the IP addresses its hostname resolves to before making an
 * outbound request, blocking DNS names that point to cloud metadata, link-local,
 * or (when disallowed) loopback addresses.
 */
export async function assertSafeHost(
  url: string,
  opts: { allowLoopback?: boolean; resolve?: (host: string) => Promise<string[]> } = {},
): Promise<void> {
  if (isForbiddenHost(url)) throw new Error("Refused: forbidden target address.");
  if (!opts.allowLoopback && isLoopbackUrl(url)) throw new Error("Refused: target address points to this machine.");
  const host = normalizeIp(new URL(url).hostname);
  if (isIP(host)) return;
  let addrs: string[];
  try {
    addrs = opts.resolve ? await opts.resolve(host) : (await lookup(host, { all: true })).map((a) => a.address);
  } catch {
    // Let the caller's fetch report an unreachable/unresolvable host normally.
    return;
  }
  for (const addr of addrs) {
    if (isForbiddenIp(addr)) throw new Error("Refused: host resolves to a forbidden network address.");
    if (!opts.allowLoopback && isLoopbackIp(addr)) throw new Error("Refused: host resolves to this machine.");
  }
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
