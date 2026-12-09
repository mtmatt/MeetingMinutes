import { isIP } from "node:net";
import Anthropic from "@anthropic-ai/sdk";

/**
 * Hosted models that can write summaries, besides a model on this machine.
 *
 * Each has a fixed address from the server's configuration (never chosen on
 * the admin page), so a saved setting can never send a transcript (or the key)
 * anywhere else. Keys are read from the server's environment, never stored in
 * the database and never sent to the browser; the admin page only learns
 * whether one is set.
 */

export const API_PROVIDERS = ["anthropic", "openai", "openrouter", "gemini"] as const;
export type ApiProvider = (typeof API_PROVIDERS)[number];

interface ProviderInfo {
  label: string;
  /** Environment variables holding the key, in order of preference. */
  keyVariables: string[];
  /** OpenAI-compatible address (Chat Completions); Anthropic uses its own SDK. */
  baseUrl: string;
  /** Where transcripts go, for the people writing summaries. */
  host: string;
  /** Suggested model; others are typed on the admin page. */
  defaultModel: string;
  /** OpenAI's own API takes max_completion_tokens (newer models refuse max_tokens). */
  tokenParam: "max_tokens" | "max_completion_tokens";
}

export const PROVIDER_INFO: Record<ApiProvider, ProviderInfo> = {
  anthropic: {
    label: "Anthropic",
    keyVariables: ["ANTHROPIC_API_KEY"],
    baseUrl: "https://api.anthropic.com",
    host: "api.anthropic.com",
    defaultModel: "claude-haiku-5-5",
    tokenParam: "max_tokens",
  },
  openai: {
    label: "OpenAI",
    keyVariables: ["OPENAI_API_KEY"],
    baseUrl: "https://api.openai.com/v1",
    host: "api.openai.com",
    defaultModel: "gpt-5-mini",
    tokenParam: "max_completion_tokens",
  },
  openrouter: {
    label: "OpenRouter",
    keyVariables: ["OPENROUTER_API_KEY"],
    baseUrl: "https://openrouter.ai/api/v1",
    host: "openrouter.ai",
    defaultModel: "anthropic/claude-haiku-4.5",
    tokenParam: "max_tokens",
  },
  gemini: {
    label: "Google Gemini",
    keyVariables: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    host: "generativelanguage.googleapis.com",
    defaultModel: "gemini-2.5-flash",
    tokenParam: "max_tokens",
  },
};

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

function isMetadataOrLinkLocalHost(hostname: string): boolean {
  const h = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (h === "metadata" || h === "instance-data" || h === "metadata.goog" || h.endsWith(".metadata.goog") || h === "metadata.google.internal" || h.endsWith(".metadata.google.internal")) {
    return true;
  }
  const v4Mapped = /^(?:::ffff:|(?:0{1,4}:){5}ffff:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(h);
  const ip = v4Mapped && isIP(v4Mapped[1]!) === 4 ? v4Mapped[1]! : h;
  return /^169\.254\./.test(ip) || ip === "100.100.100.200" || /^0+(?:\.\d{1,3}){0,3}$/.test(ip) || ip === "::" || /^fe[89ab][0-9a-f]?:/.test(ip) || ip === "fd00:ec2::254";
}

/**
 * Normalize a custom GEMINI_BASE_URL (e.g. a Cloudflare Workers reverse proxy
 * when Google's GeoIP blocks the server's IP) to the OpenAI-compatible base
 * ending in /v1beta/openai.
 */
export function normalizeGeminiBaseUrl(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(chat\/completions|completions|models)$/i, "")
    .replace(/\/+$/, "");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`GEMINI_BASE_URL must be an https:// URL (or http:// on localhost), got "${raw}".`);
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.search || u.hash) {
    throw new Error(`GEMINI_BASE_URL must be a plain https:// URL without credentials or query, got "${raw}".`);
  }
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) {
    throw new Error(`GEMINI_BASE_URL must use https:// for remote hosts (got "${raw}").`);
  }
  if (isMetadataOrLinkLocalHost(u.hostname)) {
    throw new Error(`GEMINI_BASE_URL cannot point to a forbidden metadata or link-local address (got "${raw}").`);
  }
  if (/\/v1beta\/openai$/i.test(trimmed)) return trimmed.replace(/\/v1beta\/openai$/i, "/v1beta/openai");
  if (/\/v1beta$/i.test(trimmed)) return `${trimmed.replace(/\/v1beta$/i, "/v1beta")}/openai`;
  return `${trimmed}/v1beta/openai`;
}

/** The provider's effective API base URL (honoring GEMINI_BASE_URL from .env when set). */
export function providerBaseUrl(provider: ApiProvider): string {
  if (provider === "gemini") {
    const custom = process.env.GEMINI_BASE_URL?.trim();
    if (custom) return normalizeGeminiBaseUrl(custom);
  }
  return PROVIDER_INFO[provider].baseUrl;
}

/** The host transcripts are sent to for this provider (shown in privacy notes and admin UI). */
export function providerHost(provider: ApiProvider): string {
  if (provider === "gemini" && process.env.GEMINI_BASE_URL?.trim()) {
    return new URL(providerBaseUrl("gemini")).host;
  }
  return PROVIDER_INFO[provider].host;
}

/** The provider's key from the environment, or null. */
export function providerKey(provider: ApiProvider): string | null {
  for (const name of PROVIDER_INFO[provider].keyVariables) {
    const v = process.env[name]?.trim();
    if (v) return v;
  }
  return null;
}

/** Which providers have a key (never the keys themselves). */
export function providerKeys(): Record<ApiProvider, boolean> {
  return Object.fromEntries(API_PROVIDERS.map((p) => [p, providerKey(p) !== null])) as Record<ApiProvider, boolean>;
}

/** Every key a provider might use, for the check that a summary never repeats a server secret. */
export function providerKeyValues(): string[] {
  return API_PROVIDERS.flatMap((p) => PROVIDER_INFO[p].keyVariables.map((n) => process.env[n]?.trim() ?? "")).filter((v) => v.length >= 16);
}

const clients = new Map<string, Anthropic>();

/**
 * One client per key. The SDK retries rate limits, overload and connection
 * errors itself (with backoff); a summary's own deadline is passed per call.
 */
export function anthropicClient(apiKey: string): Anthropic {
  let client = clients.get(apiKey);
  if (!client) {
    client = new Anthropic({ apiKey, maxRetries: 4 });
    clients.set(apiKey, client);
  }
  return client;
}
