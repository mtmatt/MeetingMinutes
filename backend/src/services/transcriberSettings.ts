import { z } from "zod";
import { config } from "../config";
import { db, now } from "../db";
import { parseJson } from "../lib/util";
import { deleteSetting, readSetting, settingMeta, writeSetting } from "./settingsStore";
import { isForbiddenHost, isLoopbackUrl, MODEL_NAME } from "./summarySettings";

/**
 * Where speech is recognised, as chosen by an administrator.
 *
 * - "local": Qwen3-ASR on the worker's GPU; the recording never leaves the server.
 * - "api": a hosted transcription API. Speaker diarization still runs on the
 *   worker, which sends each speech segment (at most MAX_SEGMENT_SEC long) to
 *   the API. OpenRouter comes first; any OpenAI-compatible server
 *   (`POST /audio/transcriptions`: OpenAI, Groq, a vLLM serving Qwen3-ASR) works too.
 *
 * The environment (.env) gives the defaults; saved settings take precedence
 * until they are reset. API keys are never part of these settings: each
 * worker reads its own from its environment, and reports only whether it has one.
 */

export const ASR_ENGINES = ["local", "api"] as const;
export const DIARIZATION_ENGINES = ["local", "cpu", "pyannoteai"] as const;
export type DiarizationEngine = (typeof DIARIZATION_ENGINES)[number];

/**
 * The voice fingerprint model a worker uses when speakers are separated on the
 * CPU or by pyannoteAI (sherpa-onnx; worker/mm_worker/onnx_voice.py). Known here
 * so "find voices in past recordings" can redo fingerprints made by another model.
 */
export const CLOUD_VOICE_MODEL = "sherpa-onnx/3dspeaker-eres2net-base-zh-cn";
export const ASR_PROVIDERS = ["openrouter", "openai"] as const;
export type AsrEngine = (typeof ASR_ENGINES)[number];
export type AsrProvider = (typeof ASR_PROVIDERS)[number];

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
export const OPENAI_BASE_URL = "https://api.openai.com/v1";

/**
 * Environment variables a worker reads the key from, in order, per provider (as the worker does).
 * OPENAI_API_KEY only for api.openai.com itself: another OpenAI-compatible address gets ASR_API_KEY.
 */
export const ASR_KEY_VARIABLES: Record<AsrProvider | "pyannoteai" | "openaiCustom", string[]> = {
  openrouter: ["OPENROUTER_API_KEY", "ASR_API_KEY"],
  openai: ["ASR_API_KEY", "OPENAI_API_KEY"],
  /** An OpenAI-compatible address other than OpenAI's own. */
  openaiCustom: ["ASR_API_KEY"],
  pyannoteai: ["PYANNOTEAI_API_KEY"],
};

/** Empty means the provider's default address. API docs show the full endpoint, which people paste as is. */
const apiBaseUrl = z
  .string()
  .trim()
  .max(300)
  .transform((s) => s.replace(/\/+$/, "").replace(/\/(audio\/transcriptions|models)$/i, "").replace(/\/+$/, ""))
  .refine((s) => {
    if (s === "") return true;
    try {
      const u = new URL(s);
      return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password && !u.search && !u.hash && !isForbiddenHost(s);
    } catch {
      return false;
    }
  }, "Enter the server address as https://host/v1 (no user name, password or query).");

export const transcriberSettingsSchema = z.object({
  engine: z.enum(ASR_ENGINES),
  /** Who separates speakers. */
  diarization: z.enum(DIARIZATION_ENGINES),
  api: z.object({
    provider: z.enum(ASR_PROVIDERS),
    /** OpenAI-compatible servers only; OpenRouter's address is fixed. */
    baseUrl: apiBaseUrl,
    model: z.string().trim().regex(MODEL_NAME, "Enter a model name such as qwen/qwen3-asr-1.7b."),
  }),
});

export type TranscriberSettings = z.infer<typeof transcriberSettingsSchema>;

const KEY = "transcriber";

export function defaultTranscriberSettings(): TranscriberSettings {
  const fallback: TranscriberSettings = {
    engine: config.asr.engine,
    diarization: config.asr.diarization,
    api: { provider: config.asr.apiProvider, baseUrl: config.asr.apiBaseUrl, model: config.asr.apiModel },
  };
  // A malformed .env value must not stop transcription: fall back to the built-in model name and address.
  const parsed = transcriberSettingsSchema.safeParse(fallback);
  return parsed.success
    ? parsed.data
    : {
        engine: config.asr.engine,
        diarization: config.asr.diarization,
        api: { provider: config.asr.apiProvider, baseUrl: "", model: "qwen/qwen3-asr-1.7b" },
      };
}

/** The settings in force: saved ones merged over the defaults field by field. */
export function transcriberSettings(): TranscriberSettings {
  const defaults = defaultTranscriberSettings();
  const value = readSetting(KEY);
  if (value === null) return defaults;
  const saved = parseJson<Partial<TranscriberSettings>>(value, {});
  const parsed = transcriberSettingsSchema.safeParse({
    engine: saved.engine ?? defaults.engine,
    diarization: saved.diarization ?? defaults.diarization,
    api: { ...defaults.api, ...(saved.api ?? {}) },
  });
  return parsed.success ? parsed.data : defaults;
}

export function transcriberSettingsMeta() {
  return settingMeta(KEY);
}

export function saveTranscriberSettings(settings: TranscriberSettings, userId: string): TranscriberSettings {
  writeSetting(KEY, transcriberSettingsSchema.parse(settings), userId);
  return transcriberSettings();
}

export function resetTranscriberSettings(): TranscriberSettings {
  deleteSetting(KEY);
  return transcriberSettings();
}

/** api.openai.com itself, the only address a worker sends OPENAI_API_KEY to. */
export function isOpenAiItself(address: string): boolean {
  try {
    const u = new URL(address);
    return u.protocol === "https:" && u.hostname.toLowerCase().replace(/\.$/, "") === "api.openai.com" && (u.port === "" || u.port === "443");
  } catch {
    return false;
  }
}

/** The address requests go to. */
export function apiAddress(api: TranscriberSettings["api"]): string {
  if (api.provider === "openrouter") return OPENROUTER_BASE_URL;
  return api.baseUrl || OPENAI_BASE_URL;
}

/** What a worker is told with each transcription job (no secrets: the worker has its own key). */
export type JobAsrSettings = { engine: "local" } | { engine: "api"; provider: AsrProvider; model: string; baseUrl: string };

export function jobAsrSettings(s: TranscriberSettings = transcriberSettings()): JobAsrSettings {
  if (s.engine === "local") return { engine: "local" };
  return { engine: "api", provider: s.api.provider, model: s.api.model, baseUrl: apiAddress(s.api) };
}

/** Who separates speakers for a job (and so which model makes voice fingerprints). */
export function jobDiarizationSettings(s: TranscriberSettings = transcriberSettings()): { engine: DiarizationEngine } {
  return { engine: s.diarization };
}

/** The voice model fingerprints are made with now, when the backend knows it (CPU or pyannoteAI: the CPU model). */
export function currentVoiceModel(s: TranscriberSettings = transcriberSettings()): string | null {
  return s.diarization === "local" ? null : CLOUD_VOICE_MODEL;
}

/** What a worker says it can run; workers from before this say nothing. */
export interface WorkerCapabilities {
  asr: string[];
  diarization: string[];
  /**
   * Which API keys the worker has; workers from before this do not say (assumed to have them).
   * openaiCustom: a key for an OpenAI-compatible server other than api.openai.com (ASR_API_KEY;
   * OPENAI_API_KEY is only ever sent to OpenAI). Not said by workers from before it.
   */
  keys?: Partial<Record<AsrProvider | "pyannoteai" | "openaiCustom", boolean>>;
}

const LEGACY_CAPABILITIES: WorkerCapabilities = { asr: ["local", "api"], diarization: ["local"] };

/** Whether a worker can take transcriptions, and voiceprints, under the current settings. */
export function canRun(caps: WorkerCapabilities | undefined, s: TranscriberSettings = transcriberSettings()) {
  const c = caps ?? LEGACY_CAPABILITIES;
  // Without the key it would only fail: a worker that says it has none is not handed the job.
  const hasKey = (name: AsrProvider | "pyannoteai" | "openaiCustom") => !c.keys || c.keys[name] === true;
  const diarize = c.diarization.includes(s.diarization) && (s.diarization !== "pyannoteai" || hasKey("pyannoteai"));
  // An OpenAI-compatible server other than OpenAI takes ASR_API_KEY only, when the worker says so.
  const apiKey = s.api.provider === "openai" && !isOpenAiItself(apiAddress(s.api)) && c.keys && "openaiCustom" in c.keys ? "openaiCustom" : s.api.provider;
  const asr = c.asr.includes(s.engine) && (s.engine !== "api" || hasKey(apiKey));
  return { transcribe: diarize && asr, voiceprint: diarize };
}

export type ApiKeyName = AsrProvider | "pyannoteai";

/**
 * Which APIs each online worker has a key for, and what it can run, as the
 * workers report it in their heartbeats. `keys` is null for a worker from
 * before API transcription; `capabilities` null for one from before
 * pyannoteAI (it runs the local models only, plus the transcription API).
 */
export function workerApiKeys(): {
  id: string;
  name: string;
  /** openaiCustom: present when the worker says (see WorkerCapabilities.keys). */
  keys: (Record<ApiKeyName, boolean> & { openaiCustom?: boolean }) | null;
  capabilities: WorkerCapabilities | null;
}[] {
  const rows = db
    .query<{ id: string; name: string; info: string }, { since: number }>(
      "SELECT id, name, info FROM workers WHERE last_seen_at > $since ORDER BY name",
    )
    .all({ since: now() - 60_000 });
  return rows.map((w) => {
    type Keys = Partial<Record<ApiKeyName | "openaiCustom", unknown>>;
    const info = parseJson<{ apiKeys?: Keys; asrApiKeys?: Keys; capabilities?: unknown }>(
      w.info,
      {},
    );
    const reported = info.apiKeys ?? info.asrApiKeys;
    const caps = info.capabilities as Partial<WorkerCapabilities> | undefined;
    const list = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);
    return {
      id: w.id,
      name: w.name,
      keys:
        reported && typeof reported === "object"
          ? {
              openrouter: reported.openrouter === true,
              openai: reported.openai === true,
              pyannoteai: reported.pyannoteai === true,
              ...(typeof reported.openaiCustom === "boolean" ? { openaiCustom: reported.openaiCustom } : {}),
            }
          : null,
      capabilities: caps && typeof caps === "object" ? { asr: list(caps.asr), diarization: list(caps.diarization) } : null,
    };
  });
}
