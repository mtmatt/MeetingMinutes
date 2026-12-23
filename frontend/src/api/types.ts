export type Role = "admin" | "member";
export type Locale = "en" | "zh-TW";

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  locale: Locale | null;
  /** Colour theme kept with the account; null until chosen. */
  theme: "system" | "light" | "dark" | null;
  /** The person uses the new interface (a preview turned on in Settings). */
  newUi?: boolean;
  /** How long they keep recordings after transcription (7 or 30 days); null: as long as the site does. */
  mediaRetentionDays?: 7 | 30 | null;
  /** The first-use guide: whether it is over, and the steps the person went past (absent from older servers). */
  guide?: GuideState;
  /** Their last choice of whether exports say who spoke; the next recording they add starts with it (absent from older servers: yes). */
  exportSpeakers?: boolean;
  email: string | null;
  emailVerified: boolean;
  /** "prepaid": transcription and summaries are paid for with points; "exempt": free. */
  billing: "exempt" | "prepaid";
  /** Prepaid points left, in thousandths of a point. */
  credits: number;
  /** Name(s) this person goes by in meetings (comma-separated aliases), for matching action items. */
  meetingName?: string | null;
  /** Whether a Todoist personal API token is stored on this account. */
  todoistConnected?: boolean;
  /** Default Todoist project ID for imported action items; null = Inbox. */
  todoistProjectId?: string | null;
  createdAt: number;
  lastLoginAt: number | null;
}

/** A step of the first-use guide (lib/guide.ts has their order). */
export type GuideStep = "plan" | "add" | "transcript" | "summary" | "export";
export interface GuideState {
  /** Finished or closed: it is not shown. */
  done: boolean;
  /** Steps the person went past themselves; the others are told from what the account holds. */
  seen: GuideStep[];
}

export type MeetingStatus = "uploading" | "queued" | "processing" | "ready" | "failed";
export type SummaryStatus = "queued" | "running" | "done" | "failed" | "canceled";
export type OutputLanguage = "zh-TW" | "en" | "auto";
export type Script = "zh-TW" | "zh-CN" | "none";

export interface TranscribeOptions {
  language: string;
  diarize: boolean;
  numSpeakers: number | null;
  minSpeakers: number | null;
  maxSpeakers: number | null;
  vocabulary: string;
  script: Script;
  /** Correct the transcript with a hosted model from the meeting's topic once it is transcribed. */
  refine?: boolean;
  /**
   * Files exported from the meeting say who spoke: chosen when the recording is added, changeable
   * from the Export menu. Absent (older servers and presets) means they do.
   */
  exportSpeakers?: boolean;
  /** Optional per-meeting override for the owner's speaker name when filtering action items. */
  mySpeakerName?: string | null;
}

/** Correcting transcripts with a hosted model: whether the site offers it, and where the transcript then goes. */
export interface RefineInfo {
  available: boolean;
  vendor: string;
  host: string;
}

/** A meeting's latest AI correction. */
export interface Refinement {
  id: string;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  error: string | null;
  /** Sentences it changed. */
  changed: number | null;
  /** Points (thousandths) a prepaid account paid for it; null when nothing was charged (absent from older servers). */
  charged?: number | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface RefineSettings {
  enabled: boolean;
  model: string;
}

export interface RefineState {
  settings: RefineSettings;
  defaults: RefineSettings;
  saved: boolean;
  updatedAt: number | null;
  updatedBy: string | null;
  /** The server has an Anthropic API key. */
  hasKey: boolean;
}

export interface SummaryRequest {
  templateId: string | null;
  prompt: string;
  outputLanguage: OutputLanguage;
  /** Show the model the meeting's slides too (absent: yes, when there are any and the model reads pictures). */
  slides?: boolean;
}

/** A picture of what was on screen, picked in the browser when the picture changed (a new slide). */
export interface Slide {
  id: string;
  /** Recording time it appeared at, in seconds. */
  at: number;
  width: number;
  height: number;
  ocrTerms?: string[];
  ocrText?: string | null;
}

/** Named settings for adding a recording, applied in one click; the default one by itself. */
export interface Preset {
  id: string;
  name: string;
  options: TranscribeOptions;
  /** The automatic summary; null for none. */
  summary: SummaryRequest | null;
  pipeline?: PipelineConfig | null;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export type PresetInput = Pick<Preset, "name" | "options" | "summary" | "isDefault"> & { pipeline?: PipelineConfigInput | null };

export interface MeetingSummary {
  id: string;
  title: string;
  occurredAt: number | null;
  status: MeetingStatus;
  stage: string | null;
  progress: number;
  error: string | null;
  media: {
    name: string;
    mime: string;
    size: number;
    received: number;
    hasVideo: boolean;
    hasPlayback: boolean;
    hasPeaks: boolean;
    /** The original was replaced by an audio-only Opus copy; any video is gone. */
    compacted?: boolean;
    /** The recording was deleted after its retention period (the transcript stays). */
    deletedAt?: number | null;
    /** When the recording will be deleted; null when it is kept. */
    deletesAt?: number | null;
  };
  durationSec: number | null;
  language: string | null;
  options: TranscribeOptions;
  speakerCount: number;
  preview: string | null;
  summaryExcerpt: string | null;
  /** Present on search results: where the query occurs in the transcript. */
  match?: { text: string; start: number } | null;
  latestSummary: { id: string; status: SummaryStatus; createdAt: number } | null;
  /** Whether speaker diarization ran in the latest transcription; null for transcripts made before this was recorded. */
  diarization: { status: "ok" | "off" | "unavailable" | "failed"; reason?: string | null; speakers?: number } | null;
  seriesId?: string | null;
  seriesName?: string | null;
  createdAt: number;
  updatedAt: number;
  transcribedAt: number | null;
}

/**
 * Voice recognition state of a meeting's speaker.
 * confirmed: named by the user; their voice is remembered under that name.
 * auto: named by recognition; the user has not confirmed it yet.
 * suggested: sounds like `profile`, name unchanged.
 * rejected: the user said a guess was wrong; not guessed again.
 * ignored: the user asked not to remember this voice.
 */
export type VoiceStatus = "confirmed" | "auto" | "suggested" | "rejected" | "ignored";

export interface SpeakerVoice {
  status: VoiceStatus | null;
  /** Still a default label ("Speaker 2"), which is never remembered as a voice. */
  defaultName: boolean;
  profile: { id: string; name: string } | null;
  /** Similarity to the profile's voice, for recognised and suggested speakers. */
  score: number | null;
  /** Whether the speaker has a usable voice fingerprint. */
  fingerprint: boolean;
  speechSec: number | null;
}

export interface Speaker {
  key: string;
  name: string;
  color: number;
  voice: SpeakerVoice | null;
}

/** What happened to a speaker's voice after naming or answering about it. */
export interface VoiceOutcome {
  remembered: "remembered" | "short" | "pending" | "off";
  profile: { id: string; name: string } | null;
}

export interface VoiceSample {
  id: number;
  meetingId: string | null;
  meetingTitle: string | null;
  speakerKey: string | null;
  speakerName: string | null;
  speechSec: number;
  createdAt: number;
}

export interface VoiceProfile {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  speechSec: number;
  /** False when its samples sound like different people. */
  consistent: boolean;
  /** Speakers named after it by recognition and not yet confirmed, and speakers it is suggested for. */
  recognised: number;
  suggested: number;
  /** Where recognition named a speaker after this person, waiting to be confirmed. */
  awaiting: { meetingId: string; meetingTitle: string; speakerKey: string; score: number | null }[];
  samples: VoiceSample[];
}

export interface VoicesState {
  enabled: boolean;
  minSpeechSec: number;
  profiles: VoiceProfile[];
  /** Recordings waiting for (or getting) voice fingerprints; failed: whose last attempt failed, with the latest error. */
  scan: { queued: number; running: number; failed: number; error: string | null };
}

export interface Segment {
  id: number;
  start: number;
  end: number;
  speaker: string | null;
  text: string;
  edited: boolean;
  /** The text before an AI correction (absent when not corrected). */
  original?: string;
}

export interface Summary {
  id: string;
  meetingId: string;
  templateId: string | null;
  templateName: string | null;
  prompt: string;
  outputLanguage: OutputLanguage;
  status: SummaryStatus;
  content: string | null;
  error: string | null;
  model: string | null;
  usage: Record<string, number> | null;
  /** Points (thousandths) a prepaid account paid for it; null when nothing was charged (absent from older servers). */
  charged?: number | null;
  /** Which kind of model wrote it; null while queued. */
  provider: SummaryProvider | null;
  /** Speaker key → the name this summary uses; null until it is written. */
  speakerNames: Record<string, string> | null;
  /** The slides were asked for (absent from older servers). */
  withSlides?: boolean;
  /** How many slides the model was shown; null when none were. */
  slidesSent?: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface MeetingDetail extends MeetingSummary {
  autoSummary: SummaryRequest | null;
  /** Whether the owner has voice recognition on. */
  voiceRecognition: boolean;
  speakers: Speaker[];
  segments: Segment[];
  summaries: Summary[];
  /** The latest AI correction of the transcript (absent from older servers). */
  refinement?: Refinement | null;
  /** What was on screen, in order (absent from older servers). */
  slides?: Slide[];
  /** Points (thousandths) paid for this meeting; null when nothing was charged (absent from older servers). */
  points?: { transcription: number; summaries: number; refinements: number; total: number } | null;
  slideVocabulary?: string[];
  speakerHints?: SpeakerHint[];
  pipeline?: PipelineConfig | null;
  pipelineRuns?: PipelineRun[];
  highlightReels?: HighlightReel[];
  studyGuide?: StudyGuide | null;
  seriesSuggestion?: { seriesId: string; seriesName: string; overlapSpeakers: string[]; score: number } | null;
}

/** A named list of terms (names, products, acronyms) that help speech recognition. */
export interface Glossary {
  id: string;
  name: string;
  terms: string[];
  createdAt: number;
  updatedAt: number;
}

export interface Template {
  id: string;
  builtin: boolean;
  name: string;
  description: string;
  body: string;
  updatedAt: number;
}

export interface SessionInfo {
  id: string;
  current: boolean;
  ip: string | null;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
}

export interface AdminUser extends User {
  meetings: number;
}

export interface Invite {
  id: string;
  role: Role;
  note: string | null;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  useCount: number;
  status: "active" | "used_up" | "revoked" | "expired";
  /** Usernames of the people who joined through it, oldest first. */
  usedBy: string[];
  /** When it was used up. */
  usedAt: number | null;
  revokedAt: number | null;
}

export interface WorkerInfo {
  id: string;
  name: string;
  info: {
    gpu?: string;
    vramTotalGb?: number;
    vramFreeGb?: number;
    /** A Mac: memory shared by the CPU and GPU (no free-memory figure; never checked before a job). */
    unifiedMemoryGb?: number | null;
    asrModel?: string;
    asrBackend?: string;
    /** Speaker diarization as found by the worker's last GPU session ("unknown" before any). Older workers sent a boolean. */
    diarization?: "unknown" | "ready" | "unavailable" | boolean;
    diarizationError?: string | null;
    state?: string;
    jobId?: string | null;
    cuda?: boolean | null;
    modelsLoaded?: boolean;
    version?: string;
    /** What the worker can run: without GPU packages, only the APIs. */
    capabilities?: { asr: string[]; diarization: string[] };
  };
  lastSeenAt: number;
  online: boolean;
}

export interface SystemInfo {
  workers: WorkerInfo[];
  /** Transcriptions; voiceprints are the background voice fingerprint jobs. */
  jobs: {
    queued: number;
    running: number;
    voiceprints?: { queued: number; running: number };
    compactions?: { queued: number; running: number };
  };
  summaries: { running: number; queued: number; concurrency: number; provider: SummaryProvider };
  transcriber?: TranscriberInfo;
  disk: { freeBytes: number; totalBytes: number } | null;
  stats: { users: number; meetings: number; audioHours: number };
}

export interface Peaks {
  version: number;
  duration: number;
  pointsPerSecond: number;
  peaks: number[];
}

export type SummaryProvider = "local" | "api";
/** Hosted providers that can write summaries (each with a fixed address). */
export type ApiProvider = "anthropic" | "openai" | "openrouter" | "gemini";

/** Where summaries are written, as shown to everyone who starts one. */
export interface SummarizerInfo {
  provider: SummaryProvider;
  /** The hosted provider, for provider "api". */
  vendor: ApiProvider | null;
  model: string | null;
  /** A local model on this machine: transcripts never leave the server. */
  onServer: boolean;
  /** Host the transcript is sent to: the provider's, or a model server's on another machine. */
  host: string | null;
  /** The model reads pictures, so a meeting's slides go into its summaries (absent from older servers). */
  vision?: boolean;
}

export type AsrEngine = "local" | "api";
export type AsrProvider = "openrouter" | "openai";
export type DiarizationEngine = "local" | "cpu" | "pyannoteai";
export type ApiKeyName = AsrProvider | "pyannoteai";

/** Where recordings are transcribed, as everyone signed in is told. */
export interface TranscriberInfo {
  engine: AsrEngine;
  /** Who separates speakers; with pyannoteAI the whole recording is uploaded there. Absent from older servers. */
  diarization?: DiarizationEngine;
  provider: AsrProvider | null;
  model: string | null;
  /** The recording stays on this machine (the local model, or an API server on this machine). */
  onServer: boolean;
  /** Host speech is sent to; null when it stays on this machine. */
  host: string | null;
  /** Some machines recognise speech locally and some through the API (each worker has its own settings). */
  mixed?: boolean;
  /** Some machines separate speakers with pyannoteAI and some do not. */
  diarizationMixed?: boolean;
}

export interface TranscriberSettings {
  engine: AsrEngine;
  diarization: DiarizationEngine;
  api: {
    provider: AsrProvider;
    /** OpenAI-compatible servers only; empty means api.openai.com. */
    baseUrl: string;
    model: string;
  };
}

export interface TranscriberState {
  settings: TranscriberSettings;
  /** What .env says; in force while nothing is saved. */
  defaults: TranscriberSettings;
  saved: boolean;
  updatedAt: number | null;
  updatedBy: string | null;
  /** Online workers and which providers each has a key for; null keys: a worker too old for API transcription. */
  workers: {
    id: string;
    name: string;
    /** openaiCustom: whether it has a key for an OpenAI-compatible address other than OpenAI's (absent from older workers). */
    keys: (Record<ApiKeyName, boolean> & { openaiCustom?: boolean }) | null;
    /** What the worker can run; null for one from before pyannoteAI (local models only, plus the transcription API). */
    capabilities: { asr: string[]; diarization: string[] } | null;
  }[];
  /** Environment variables a worker reads the key from, per provider. */
  keyVariables: Record<ApiKeyName | "openaiCustom", string[]>;
  addresses: Record<AsrProvider, string>;
}

/** A machine's own choices over the site-wide transcription settings; null follows them. */
/** A worker started on demand (Modal): where the server calls it, and how the last call went. */
export interface WorkerWake {
  url: string;
  at: number | null;
  ok: boolean | null;
  status: number | null;
  error: string | null;
  /** Called a moment ago and not up yet: a cold start. */
  starting?: boolean;
}

export interface WorkerProfile {
  engine: AsrEngine | null;
  diarization: DiarizationEngine | null;
  /** Takes a job only after it has waited this long while another worker is online; null: not a fallback. */
  fallbackSec: number | null;
}

/** A worker on another machine, as the admin page lists it (never its token). */
export interface WorkerKey {
  id: string;
  name: string;
  createdAt: number;
  createdBy: string | null;
  pending: boolean;
  enrollExpiresAt: number | null;
  enrolledAt: number | null;
  lastUsedAt: number | null;
  lastIp: string | null;
  revokedAt: number | null;
  online: boolean;
}

/** Whether originals are later kept as audio only. */
export interface MediaPolicy {
  compact: boolean;
  /** Days after transcription. */
  afterDays: number;
  /** A video is turned into audio once transcribed (its picture is not kept), whatever the policy. */
  videoAudioOnly?: boolean;
  /** Recordings are deleted this many days after transcription (0: kept). People may choose shorter. */
  retentionDays?: 0 | 7 | 30;
}

export interface MediaState {
  settings: MediaPolicy;
  defaults: MediaPolicy;
  saved: boolean;
  updatedAt: number | null;
  updatedBy: string | null;
  stats: {
    compacted: number;
    savedBytes: number;
    /** Not compacted yet, due or not, and what compacting them would save. */
    candidates: number;
    candidateSavingBytes: number;
    due: number;
    dueSavingBytes: number;
    failed: number;
    bitrateKbps: number;
  };
  retention?: {
    /** Recordings deleted so far. */
    deleted: number;
    /** Recordings that will be deleted within seven days, and their size. */
    dueWithinWeek: number;
    dueWithinWeekBytes: number;
  };
}

export type LocalModelApi = "ollama" | "openai";

export interface LocalModelSettings {
  api: LocalModelApi;
  baseUrl: string;
  model: string;
  contextTokens: number;
  think: boolean;
  keepAliveSec: number;
  /** The model reads pictures: summaries are shown the meeting's slides. */
  vision: boolean;
}

export interface ApiModelSettings {
  provider: ApiProvider;
  model: string;
  /** Context to use when the provider does not report the model's. */
  contextTokens: number;
}

export interface SummarySettings {
  provider: SummaryProvider;
  local: LocalModelSettings;
  api: ApiModelSettings;
}

export interface ApiProviderInfo {
  label: string;
  /** Environment variables that hold its key. */
  keyVariables: string[];
  host: string;
  defaultModel: string;
}

/** A hosted model checked before saving: its limits, or what is wrong. */
export interface ApiModelProbe {
  ok: boolean;
  keyConfigured: boolean;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  error?: string;
}

export interface SummarizerState {
  settings: SummarySettings;
  /** What .env says; in force while nothing is saved. */
  defaults: SummarySettings;
  saved: boolean;
  updatedAt: number | null;
  updatedBy: string | null;
  /** LLM_API_KEY is set in .env (the key itself never reaches the browser). */
  apiKeyConfigured: boolean;
  /** Which hosted providers have a key in .env (never the keys). */
  apiKeys: Record<ApiProvider, boolean>;
  apiProviders: Record<ApiProvider, ApiProviderInfo>;
}

export interface LocalModelStatus {
  reachable: boolean;
  server: string | null;
  models: { name: string; size: number | null; details: string | null }[];
  installed: boolean;
  loaded: { sizeBytes: number; vramBytes: number } | null;
  contextLength: number | null;
  thinking: boolean | null;
  error: string | null;
}

export interface ModelPull {
  model: string;
  baseUrl: string;
  status: string;
  completed: number | null;
  total: number | null;
  done: boolean;
  error: string | null;
  startedAt: number;
}

// ------------------------------------------------------------------ billing

export type PaymentMethod = "Credit" | "ATM" | "CVS";

/** Points per minute of recording, and per thousand tokens a summary model reads and writes. */
export interface Rates {
  perMinute: number;
  perKInput: number;
  perKOutput: number;
}

export interface CreditPackage {
  id: string;
  /** The allowance the plan includes. */
  points: number;
  /** NT$, tax included. */
  price: number;
  /** Days the plan lasts from payment (to the end of the last day, Taiwan time). */
  validDays: number;
  /** Shown to buyers; empty: named by its period. */
  name: string;
}

/** Who sells the plans (SELLER_* on the server); shown at the foot of public pages. */
export interface SellerInfo {
  name: string | null;
  email: string | null;
  phone: string | null;
}

/** A plan bought, with what it has left (thousandths) and when it ends (null: never). */
export interface PlanGrant {
  id: number;
  amount: number;
  remaining: number;
  packageId: string | null;
  name: string | null;
  /** What was bought; null for allowance given by an administrator or from before plans. */
  itemName: string | null;
  orderId: string | null;
  expiresAt: number | null;
  createdAt: number;
}

/** The public price list: what is sold and for how much, readable without an account. */
export interface PublicPricing {
  /** Packages can be bought now (otherwise they are shown as coming). */
  onSale: boolean;
  paidUsersFull?: boolean;
  currency: "TWD";
  packages: CreditPackage[];
  rates: Rates;
  methods: PaymentMethod[];
  termsUrl: string | null;
  /** How to reach the site's administrator. */
  contact: string | null;
  seller: SellerInfo | null;
}

export interface Order {
  id: string;
  packageId: string;
  points: number;
  /** The plan's period and name as sold (null: an order from before plans). */
  validDays: number | null;
  planName: string | null;
  amount: number;
  itemName: string;
  status: "pending" | "paid" | "failed";
  mode: "stage" | "production";
  /** ECPay's name for how it was paid, e.g. Credit_CreditCard, ATM_TAISHIN, CVS_CVS. */
  paymentType: string | null;
  /** ATM transfers and convenience-store codes: where to pay, until when. */
  paymentInfo: { paymentType: string | null; bankCode: string | null; account: string | null; paymentNo: string | null; expireDate: string | null } | null;
  error: string | null;
  createdAt: number;
  paidAt: number | null;
}

/** Amounts are thousandths of a point. */
export interface LedgerEntry {
  id: number;
  delta: number;
  balance: number;
  kind: "purchase" | "transcription" | "summary" | "adjust" | "expire";
  /** Null when there is no meeting, or it has been deleted (meetingDeleted). */
  meetingId: string | null;
  meetingDeleted: boolean;
  title: string | null;
  /** Transcription: {sec}; summary: {input, output} tokens. */
  quantity: { sec?: number; input?: number; output?: number } | null;
  orderId: string | null;
  note: string | null;
  createdAt: number;
}

export interface BillingInfo {
  billing: "exempt" | "prepaid";
  /** Allowance left in all plans, in thousandths. */
  balance: number;
  /** Each plan with something left, the one ending first first. */
  plans: PlanGrant[];
  held: number;
  available: number | null;
  rates: Rates;
  onSale: boolean;
  paidUsersFull?: boolean;
  /** ECPay's test system: nothing is really charged. */
  testMode: boolean;
  packages: CreditPackage[];
  methods: PaymentMethod[];
  termsUrl: string | null;
  orders: Order[];
  ledger: LedgerEntry[];
}

// ---------------------------------------------------------- announcements

export type AnnouncementLevel = "info" | "warning" | "critical";
export type AnnouncementAudience = "everyone" | "users" | "prepaid" | "exempt" | "admins";

export interface Announcement {
  id: string;
  title: string;
  /** Markdown. */
  body: string;
  level: AnnouncementLevel;
  startsAt: number | null;
  endsAt: number | null;
  dismissible: boolean;
  publishedAt: number;
  updatedAt: number;
  edited: boolean;
  /** Signed-in lists: closed (or read on the announcements page). */
  seen?: boolean;
}

export interface AnnouncementList {
  active: Announcement[];
  past: Announcement[];
  unseen: number;
}

export interface AdminAnnouncement extends Omit<Announcement, "seen"> {
  audience: AnnouncementAudience;
  createdAt: number;
  createdBy: string | null;
  status: "scheduled" | "active" | "ended";
  /** People who closed it (or read it on the announcements page). */
  seenBy: number;
  /** Active accounts it is for (all of them for "everyone"). */
  audienceSize: number;
}

export interface AnnouncementInput {
  title: string;
  body: string;
  level: AnnouncementLevel;
  audience: AnnouncementAudience;
  startsAt: number | null;
  endsAt: number | null;
  dismissible: boolean;
  notifyAgain?: boolean;
}

// ------------------------------------------------------------------ usage

export type UsageRange = "30d" | "90d" | "12m" | "all";

export interface UsageGroup {
  key: string;
  count: number;
  /** Seconds of recording. */
  sec: number;
  /** Thousandths of a point. */
  points: number;
}

export interface UsageTokenGroup extends UsageGroup {
  input: number;
  output: number;
}

export interface UsageReport {
  range: UsageRange;
  by: "day" | "month";
  from: number;
  to: number;
  showPoints: boolean;
  /** The account pays with points (what it shows was charged; otherwise counted at the rates). */
  prepaid?: boolean;
  /** The rates uncharged work is counted at. */
  rates?: { perMinute: number; perKInput: number; perKOutput: number };
  totals: {
    sec: number;
    transcriptions: number;
    meetings: number;
    summaries: number;
    inputTokens: number;
    outputTokens: number;
    unknownTokens: number;
    pointsTranscription: number;
    pointsSummary: number;
    /** AI corrections of transcripts (absent from older servers). */
    refinements?: number;
    pointsRefine?: number;
    failedTranscriptions: number;
    failedSummaries: number;
    /** Work that was not charged, counted at the current rates. */
    estimatedItems?: number;
  };
  series: { key: string; sec: number; transcriptions: number; summaries: number; points: number }[];
  languages: UsageGroup[];
  lengths: UsageGroup[];
  weekdays: UsageGroup[];
  templates: UsageTokenGroup[];
  models: UsageTokenGroup[];
  /** Another person's report (an administrator's view): no id or title. */
  top: { id: string | null; title: string | null; deleted: boolean; sec: number; transcriptions: number; summaries: number; points: number }[];
  library: { meetings: number; bytes: number; sec: number };
  byUser:
    | { id: string | null; username: string | null; displayName: string | null; billing: string | null; sec: number; transcriptions: number; summaries: number; points: number }[]
    | null;
}

export interface BillingSettings {
  registrationOpen: boolean;
  enabled: boolean;
  rates: Rates;
  packages: CreditPackage[];
  methods: PaymentMethod[];
  termsUrl: string;
  /** Maximum active paid users; null = unlimited. */
  maxPaidUsers: number | null;
}

export interface BillingAdminState {
  settings: BillingSettings;
  meta: { saved: boolean; updatedAt: number | null; updatedBy: string | null };
  mail: { configured: boolean; transport: "smtp" | "log"; server: string | null; from: string };
  ecpay: { mode: "stage" | "production"; merchantId: string; testShop: boolean; publicUrl: string | null };
  stats: { paid: { mode: string; orders: number; amount: number; points: number }[]; prepaidAccounts: number; activePaidUsers: number; outstanding: number };
}

export interface AdminOrder extends Order {
  user: { id: string; username: string | null; displayName: string | null } | null;
}

// ----------------------------------------------------------------- security

export type SecurityEventKind =
  | "login_failed"
  | "rate_limited"
  | "bad_token"
  | "csrf"
  | "probe"
  | "worker_auth"
  | "mcp_auth"
  | "mcp_rate_limited"
  | "payment_signature"
  | "wrong_host"
  | "blocked"
  | "account"
  | "admin_new_ip";

export interface SecuritySettings {
  autoBlock: boolean;
  blockMinutes: number;
  allowlist: string[];
  alerts: boolean;
  alertEmails: string[];
}

export interface IpBlock {
  ip: string;
  reason: string;
  auto: boolean;
  createdAt: number;
  /** null: until removed. */
  expiresAt: number | null;
  createdBy: string | null;
}

export interface SecurityState {
  last24h: Partial<Record<SecurityEventKind, { count: number; addresses: number }>>;
  daily: { date: number; total: number; kinds: Partial<Record<SecurityEventKind, number>> }[];
  topIps: { ip: string; count: number; kinds: SecurityEventKind[]; lastAt: number; usernames: string[]; blocked: boolean }[];
  blocks: IpBlock[];
  settings: SecuritySettings;
  defaults: SecuritySettings;
  meta: { saved: boolean; updatedAt: number | null; updatedBy: string | null };
  alerts: { mail: boolean; recipients: string[] };
  yourIp: string;
  trustProxy: boolean;
}

export interface SecurityEvent {
  id: number;
  kind: SecurityEventKind;
  severity: "info" | "warn" | "high";
  ip: string;
  username: string | null;
  detail: string | null;
  count: number;
  firstAt: number;
  lastAt: number;
}

/** Admin → Performance: how fast the site answers, and how long the work takes. */
export type PerfWindow = "1h" | "24h" | "7d" | "30d";
export interface PerfSummary {
  count: number;
  errors: number;
  clientErrors: number;
  meanMs: number | null;
  maxMs: number | null;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}
export interface PerfSpread {
  count: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}
export interface PerfReport {
  window: PerfWindow;
  stepMs: number;
  since: number;
  until: number;
  overall: PerfSummary;
  series: { at: number; count: number; errors: number; p50: number | null; p95: number | null }[];
  routes: (PerfSummary & { route: string })[];
  pipeline: {
    transcription: { done: number; failed: number; waitSec: PerfSpread; processSec: PerfSpread; realtimeFactor: PerfSpread };
    summary: { done: number; failed: number; waitSec: PerfSpread; writeSec: PerfSpread };
  };
}

// ------------------------------------------------------------------ Todoist

export interface ResolvedDue {
  date: string;
  time: string | null;
}

export type TodoistDueField = "auto" | "date" | "deadline" | "both";

export interface TodoistProject {
  id: string;
  name: string;
  inboxProject: boolean;
}

export interface ImportedTodoistInfo {
  taskId: string;
  url: string | null;
  importedAt: number;
}

export interface ActionItem {
  hash: string;
  owner: string | null;
  task: string;
  due: string | null;
  resolvedDue?: ResolvedDue | null;
  notes: string | null;
  timestampSec: number | null;
  completed: boolean;
  isEveryone: boolean;
  matchesUser: boolean;
  imported: ImportedTodoistInfo | null;
}

export interface ActionItemsResponse {
  items: ActionItem[];
  effectiveNames: string[];
  meetingName: string | null;
  mySpeakerName: string | null;
  todoistConnected: boolean;
  defaultProjectId: string | null;
}

export interface TodoistImportResult {
  created: { hash: string; taskId: string; url: string | null; content: string }[];
  failed: { hash: string; content: string; error: string }[];
  error?: string;
}

// ---------------------------------------------------------------------- MCP

export type McpTokenScope = "read" | "read_write";

export interface McpTokenInfo {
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

export interface McpLimits {
  enabled: boolean;
  requestsPerMinute: number;
  requestsPerHour: number;
  requestsPerDay: number;
  maxBytesPerDayMb: number;
  maxConcurrentPerUser: number;
  globalRequestsPerMinute: number;
  globalMaxConcurrent: number;
  ipRequestsPerMinute: number;
}

export interface McpUsageToday {
  day: string;
  requests: number;
  costUnits: number;
  bytesOut: number;
  rateLimited: number;
}

export interface McpTokensState {
  enabled: boolean;
  endpoint: string | null;
  tokens: McpTokenInfo[];
  limits: McpLimits;
  usageToday: McpUsageToday;
  maxTokens: number;
}

export interface AdminMcpState {
  settings: McpLimits;
  defaults: McpLimits;
  meta: { saved: boolean; updatedAt: number | null; updatedBy: string | null };
  stats: {
    day: string;
    requests: number;
    rateLimited: number;
    bytesOut: number;
    activeTokens: number;
    topUsers: {
      userId: string;
      username: string;
      displayName: string;
      requests: number;
      bytesOut: number;
      rateLimited: number;
    }[];
  };
}

// --------------------------------------------------- Series & Living Ledger

export type CommitmentStatus = "open" | "done" | "slipped" | "dismissed";
export type DecisionStatus = "active" | "superseded" | "reverted";

export interface SeriesSummary {
  id: string;
  name: string;
  description: string;
  defaultPresetId: string | null;
  glossaryId: string | null;
  meetingCount: number;
  openCommitments: number;
  slippedCommitments: number;
  activeDecisions: number;
  lastMeetingAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SeriesCommitment {
  id: string;
  seriesId: string;
  sourceMeetingId: string | null;
  sourceMeetingTitle: string | null;
  sourceSummaryId: string | null;
  itemHash: string;
  assignee: string | null;
  task: string;
  due: string | null;
  notes: string | null;
  timestampSec: number | null;
  status: CommitmentStatus;
  resolvedMeetingId: string | null;
  resolvedMeetingTitle: string | null;
  resolvedTimestampSec: number | null;
  resolvedEvidence: string | null;
  todoistTaskId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SeriesDecision {
  id: string;
  seriesId: string;
  meetingId: string | null;
  meetingTitle: string | null;
  summaryId: string | null;
  title: string;
  detail: string;
  timestampSec: number | null;
  status: DecisionStatus;
  supersededById: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SeriesBriefing {
  id: string;
  seriesId: string;
  content: string;
  model: string | null;
  createdAt: number;
}

export interface SeriesDetail extends SeriesSummary {
  meetings: MeetingSummary[];
  commitments: SeriesCommitment[];
  decisions: SeriesDecision[];
  latestBriefing: SeriesBriefing | null;
  suggestedMeetings: { meetingId: string; title: string; occurredAt: number | null; overlapSpeakers: string[]; reason: string }[];
}

// ------------------------------------------------ Multimodal Flywheel

export interface SpeakerHint {
  at: number;
  name: string;
  confidence?: number;
}

export interface GlossarySuggestion {
  term: string;
  count: number;
  sources: ("manual" | "refine" | "slide")[];
  examples: { wrong: string; right: string; meetingId: string | null }[];
}

// ------------------------------------------------ Verbatim Highlight Reels

export interface HighlightClip {
  idx: number;
  startSec: number;
  endSec: number;
  speaker: string | null;
  quote: string;
  label: string;
  reason: string;
  slideId: string | null;
}

export interface HighlightReel {
  id: string;
  meetingId: string;
  status: SummaryStatus;
  targetSec: number;
  title: string | null;
  clips: HighlightClip[];
  model: string | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

// ------------------------------------------------ Study Guide & Flashcards

export interface StudySlideNote {
  slideId: string | null;
  slideIndex: number;
  atSec: number;
  endSec: number;
  title: string;
  bullets: string[];
  formulas: string[];
  examTips: string[];
}

export interface StudyFlashcard {
  id: string;
  front: string;
  back: string;
  slideId: string | null;
  timestampSec: number | null;
  tags: string[];
}

export interface StudyGuide {
  id: string;
  meetingId: string;
  status: SummaryStatus;
  overview: string | null;
  slides: StudySlideNote[];
  flashcards: StudyFlashcard[];
  model: string | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

// ------------------------------------------------ Post-Meeting Pipelines

export type WebhookKind = "generic" | "slack" | "discord" | "line";

export interface PipelineConfig {
  autoTodoist?: {
    enabled: boolean;
    onlyMine?: boolean;
    projectId?: string | null;
    labels?: string[];
    dueField?: TodoistDueField;
  };
  autoHighlights?: {
    enabled: boolean;
    targetSec?: number;
  };
  autoSeriesSync?: {
    enabled: boolean;
  };
  notifyEmail?: {
    enabled: boolean;
    recipients: string[];
  };
  webhook?: {
    enabled: boolean;
    kind: WebhookKind;
    url: string;
    hasSecret?: boolean;
    lineTargetId?: string | null;
  };
}

export interface PipelineConfigInput extends Omit<PipelineConfig, "webhook"> {
  webhook?: {
    enabled: boolean;
    kind: WebhookKind;
    url: string;
    /** Leave undefined to keep existing stored secret; empty string clears it. */
    secret?: string;
    lineTargetId?: string | null;
  };
}

export interface PipelineStepResult {
  step: string;
  status: "done" | "skipped" | "failed";
  detail?: string;
  ranAt: number;
}

export interface PipelineRun {
  id: string;
  meetingId: string;
  trigger: "auto" | "manual";
  status: "running" | "done" | "partial" | "failed";
  steps: PipelineStepResult[];
  createdAt: number;
  finishedAt: number | null;
}
