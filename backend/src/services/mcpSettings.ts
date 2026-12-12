import { z } from "zod";
import { config } from "../config";
import { parseJson } from "../lib/util";
import { deleteSetting, readSetting, settingMeta, writeSetting } from "./settingsStore";

const KEY = "mcp";

export const mcpSettingsSchema = z.object({
  enabled: z.boolean(),
  requestsPerMinute: z.number().int().min(1).max(600),
  requestsPerHour: z.number().int().min(1).max(10000),
  requestsPerDay: z.number().int().min(1).max(50000),
  maxBytesPerDayMb: z.number().min(1).max(1000),
  maxConcurrentPerUser: z.number().int().min(1).max(20),
  globalRequestsPerMinute: z.number().int().min(1).max(5000),
  globalMaxConcurrent: z.number().int().min(1).max(100),
  ipRequestsPerMinute: z.number().int().min(1).max(1000),
});

export type McpSettings = z.infer<typeof mcpSettingsSchema>;

export function defaultMcpSettings(): McpSettings {
  return {
    enabled: config.mcp.enabled,
    requestsPerMinute: config.mcp.requestsPerMinute,
    requestsPerHour: config.mcp.requestsPerHour,
    requestsPerDay: config.mcp.requestsPerDay,
    maxBytesPerDayMb: config.mcp.maxBytesPerDayMb,
    maxConcurrentPerUser: config.mcp.maxConcurrentPerUser,
    globalRequestsPerMinute: config.mcp.globalRequestsPerMinute,
    globalMaxConcurrent: config.mcp.globalMaxConcurrent,
    ipRequestsPerMinute: config.mcp.ipRequestsPerMinute,
  };
}

let cache: McpSettings | null = null;

export function mcpSettings(): McpSettings {
  if (cache) return cache;
  const defaults = defaultMcpSettings();
  const saved = parseJson<Partial<McpSettings> | null>(readSetting(KEY), null);
  if (!saved) {
    cache = defaults;
    return cache;
  }
  const parsed = mcpSettingsSchema.safeParse({ ...defaults, ...saved });
  cache = parsed.success ? parsed.data : defaults;
  return cache;
}

export function saveMcpSettings(settings: McpSettings, userId: string): McpSettings {
  const validated = mcpSettingsSchema.parse(settings);
  writeSetting(KEY, validated, userId);
  cache = null;
  return mcpSettings();
}

export function resetMcpSettings(): McpSettings {
  deleteSetting(KEY);
  cache = null;
  return mcpSettings();
}

export function mcpSettingsMeta() {
  return settingMeta(KEY);
}

/** Clear cached settings (for tests). */
export function clearMcpSettingsCache() {
  cache = null;
}
