export type Role = "admin" | "member";

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  disabled: number;
  locale: string | null;
  /** "system", "light" or "dark"; null until chosen. */
  theme: string | null;
  /** 1: the person uses the new interface (a preview). */
  new_ui: number;
  /** Days to keep recordings (7 or 30); null: as long as the site keeps them. */
  media_retention_days: number | null;
  /** The first-use guide, as JSON: {"done": boolean, "seen": [step ids]}; null: not begun. */
  guide: string | null;
  /** Their last choice of whether exports say who spoke: what the next recording they add starts with. */
  export_speakers: number;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
  /** Recognise speakers by voice and remember the voices this user names. */
  voice_recognition: number;
  email: string | null;
  email_verified_at: number | null;
  /** "exempt": never charged (invited accounts, and all from before billing); "prepaid": pays with points. */
  billing: "exempt" | "prepaid";
  /** Prepaid points left, in thousandths of a point. */
  credits: number;
  /** The name(s) this person goes by in meetings (comma-separated aliases), for matching action items. */
  meeting_name: string | null;
  /** Encrypted Todoist API token (AES-256-GCM); null when disconnected. */
  todoist_token_enc: string | null;
  /** Default Todoist project ID for imported action items; null = Inbox. */
  todoist_project_id: string | null;
}

export interface SessionRow {
  id: string;
  token_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  last_seen_at: number;
  ip: string | null;
  user_agent: string | null;
}

export type MeetingStatus = "uploading" | "queued" | "processing" | "ready" | "failed";

export interface TranscribeOptions {
  /** "auto" or a Qwen3-ASR language name such as "Chinese" / "English". */
  language: string;
  diarize: boolean;
  numSpeakers: number | null;
  minSpeakers: number | null;
  maxSpeakers: number | null;
  /** Names, jargon and acronyms fed to the ASR model as context. */
  vocabulary: string;
  /** Chinese script normalisation applied after ASR. */
  script: "zh-TW" | "zh-CN" | "none";
  /** Correct the transcript with a hosted model from the meeting's topic once it is transcribed. */
  refine: boolean;
  /**
   * Files exported from the meeting say who spoke. Chosen when the recording is added and
   * changeable afterwards (the Export menu); nothing to do with transcribing, but it is one
   * of a recording's settings, so presets carry it too. Absent: not said (a preset or a
   * request from before the setting); a meeting without it names its speakers.
   */
  exportSpeakers?: boolean;
  /** Optional per-meeting override for the owner's speaker name when filtering action items. */
  mySpeakerName?: string | null;
}

export type OutputLanguage = "zh-TW" | "en" | "auto";

export interface SummaryRequest {
  templateId: string | null;
  prompt: string;
  outputLanguage: OutputLanguage;
  /** Show the model the meeting's slides too (when it has any and the model can read pictures). Absent: yes. */
  slides?: boolean;
}

export interface SlideRow {
  id: string;
  meeting_id: string;
  /** The browser's own id for it, so an upload sent twice is stored once. */
  client_key: string;
  /** Recording time it first appeared at. */
  at_sec: number;
  width: number;
  height: number;
  bytes: number;
  ocr_terms?: string | null;
  ocr_text?: string | null;
  created_at: number;
}

export interface MeetingRow {
  id: string;
  /** The length the browser read from the file when it was added (seconds), if it could. */
  declared_sec: number | null;
  owner_id: string;
  title: string;
  occurred_at: number | null;
  status: MeetingStatus;
  stage: string | null;
  progress: number;
  error: string | null;
  media_name: string;
  media_mime: string;
  media_size: number;
  media_received: number;
  media_ext: string;
  has_video: number;
  has_playback: number;
  has_peaks: number;
  duration_sec: number | null;
  language: string | null;
  options: string;
  auto_summary: string | null;
  created_at: number;
  updated_at: number;
  transcribed_at: number | null;
  /** JSON DiarizationOutcome of the latest transcription; null before this was recorded. */
  diarization: string | null;
  /** When the original was replaced by a compact audio-only copy (Opus); null while it is as uploaded. */
  compacted_at: number | null;
  /** Size of the original as uploaded, once it has been compacted. */
  original_size: number | null;
  /** When the recording was deleted under the retention period (the transcript stays). */
  media_deleted_at: number | null;
  /** Optional series this meeting belongs to. */
  series_id?: string | null;
  /** On-screen active speaker name hints captured during online meeting recording (JSON). */
  speaker_hints?: string | null;
  /** Vocabulary automatically extracted from captured slides before ASR (JSON string[]). */
  slide_vocabulary?: string | null;
  /** Post-meeting automation pipeline config (JSON PipelineConfig). */
  pipeline?: string | null;
}

export interface SeriesRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  default_preset_id: string | null;
  glossary_id: string | null;
  state_json: string | null;
  created_at: number;
  updated_at: number;
}

export type CommitmentStatus = "open" | "done" | "slipped" | "dismissed";

export interface SeriesCommitmentRow {
  id: string;
  series_id: string;
  owner_id: string;
  source_meeting_id: string | null;
  source_summary_id: string | null;
  item_hash: string;
  assignee: string | null;
  task: string;
  due: string | null;
  notes: string | null;
  timestamp_sec: number | null;
  status: CommitmentStatus;
  resolved_meeting_id: string | null;
  resolved_timestamp_sec: number | null;
  resolved_evidence: string | null;
  todoist_task_id: string | null;
  created_at: number;
  updated_at: number;
}

export type DecisionStatus = "active" | "superseded" | "reverted";

export interface SeriesDecisionRow {
  id: string;
  series_id: string;
  meeting_id: string | null;
  summary_id: string | null;
  title: string;
  detail: string;
  timestamp_sec: number | null;
  status: DecisionStatus;
  superseded_by_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface SeriesBriefingRow {
  id: string;
  series_id: string;
  content: string;
  model: string | null;
  created_at: number;
}

export interface SpeakerHint {
  at: number;
  name: string;
  confidence?: number;
}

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

export interface HighlightReelRow {
  id: string;
  meeting_id: string;
  created_by: string | null;
  status: SummaryStatus;
  target_sec: number;
  title: string | null;
  clips_json: string | null;
  model: string | null;
  usage: string | null;
  error: string | null;
  hold: number | null;
  charged: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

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

export interface StudyGuideData {
  overview: string;
  slides: StudySlideNote[];
  flashcards: StudyFlashcard[];
}

export interface StudyGuideRow {
  id: string;
  meeting_id: string;
  created_by: string | null;
  status: SummaryStatus;
  guide_json: string | null;
  model: string | null;
  usage: string | null;
  error: string | null;
  hold: number | null;
  charged: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export type WebhookKind = "generic" | "slack" | "discord" | "line";

export interface PipelineConfig {
  autoTodoist?: {
    enabled: boolean;
    onlyMine?: boolean;
    projectId?: string | null;
    labels?: string[];
    dueField?: "auto" | "date" | "deadline" | "both";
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
    /** Encrypted secret/bearer token stored on server; raw token accepted on write, masked on read. */
    secretEnc?: string | null;
    /** For LINE Messaging API push: target userId/groupId. */
    lineTargetId?: string | null;
  };
}

export interface PipelineStepResult {
  step: string;
  status: "done" | "skipped" | "failed";
  detail?: string;
  ranAt: number;
}

export interface PipelineRunRow {
  id: string;
  meeting_id: string;
  owner_id: string;
  trigger: "auto" | "manual";
  status: "running" | "done" | "partial" | "failed";
  steps_json: string;
  created_at: number;
  finished_at: number | null;
}

export type VoiceStatus = "confirmed" | "auto" | "suggested" | "rejected" | "ignored";

export interface SpeakerRow {
  meeting_id: string;
  key: string;
  name: string;
  color: number;
  /** Voice fingerprint: unit-length Float32 speaker embedding. */
  voice: Uint8Array | null;
  voice_model: string | null;
  speech_sec: number | null;
  profile_id: string | null;
  voice_status: VoiceStatus | null;
  voice_score: number | null;
  /** The name before recognition renamed this speaker; restored if the user rejects it. */
  name_before: string | null;
}

export interface VoiceProfileRow {
  id: string;
  owner_id: string;
  name: string;
  created_at: number;
  updated_at: number;
}

export interface VoiceSampleRow {
  id: number;
  profile_id: string;
  meeting_id: string | null;
  speaker_key: string | null;
  model: string;
  embedding: Uint8Array;
  speech_sec: number;
  created_at: number;
}

export interface SegmentRow {
  id: number;
  meeting_id: string;
  idx: number;
  start_sec: number;
  end_sec: number;
  speaker: string | null;
  text: string;
  edited: number;
  /** The text before the transcript was corrected with a hosted model (null: not corrected). */
  original_text: string | null;
}

export interface RefinementRow {
  id: string;
  meeting_id: string;
  created_by: string | null;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  error: string | null;
  model: string | null;
  usage: string | null;
  topic: string | null;
  changed: number | null;
  hold: number | null;
  charged: number | null;
  /** The automatic summary to write once the transcript is corrected (JSON SummaryRequest). */
  then_summary: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export type SummaryProvider = "local" | "api";

export type SummaryStatus = "queued" | "running" | "done" | "failed" | "canceled";

export interface SummaryRow {
  id: string;
  /** Prepaid: points (thousandths) set aside while queued or running, and charged when done. */
  hold: number | null;
  charged: number | null;
  meeting_id: string;
  created_by: string | null;
  template_id: string | null;
  template_name: string | null;
  prompt: string;
  output_language: OutputLanguage;
  status: SummaryStatus;
  content: string | null;
  error: string | null;
  model: string | null;
  usage: string | null;
  /** JSON: speaker key → the name this summary uses; null until written. */
  speaker_names: string | null;
  /** Which kind of model wrote it (set when it starts); null while queued. "codex": written before Codex was removed. */
  provider: SummaryProvider | "codex" | null;
  /** 1: the slides were asked for. */
  with_slides: number;
  /** How many slides the model was shown (null: none were, or written before slides existed). */
  slides_sent: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

/** A named list of terms that help speech recognition (names, products, acronyms). */
export interface GlossaryRow {
  id: string;
  owner_id: string;
  name: string;
  /** Terms separated by commas or new lines, as typed. */
  terms: string;
  created_at: number;
  updated_at: number;
}

export interface TemplateRow {
  id: string;
  owner_id: string | null;
  builtin: number;
  name: string;
  description: string;
  body: string;
  sort: number;
  created_at: number;
  updated_at: number;
}

export type JobKind = "transcribe" | "voiceprint" | "compact";

export interface JobRow {
  id: string;
  meeting_id: string;
  kind: JobKind;
  /** voiceprint jobs: also remember the speakers named before voice profiles existed. */
  learn: number;
  status: "queued" | "running" | "done" | "failed" | "canceled";
  worker_id: string | null;
  attempts: number;
  error: string | null;
  created_at: number;
  claimed_at: number | null;
  heartbeat_at: number | null;
  finished_at: number | null;
  /** Prepaid transcriptions: points (thousandths) set aside while the job is queued or running, and charged. */
  hold: number | null;
  charged: number | null;
  /** Prepaid transcriptions: the most audio (seconds) the worker was told it may transcribe; nothing longer is charged. */
  max_sec: number | null;
}

export type McpTokenScope = "read" | "read_write";

export interface McpTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_prefix: string;
  token_hash: string;
  scope: McpTokenScope;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  last_ip: string | null;
  revoked_at: number | null;
}

export type AppEnv = {
  Variables: {
    user: UserRow;
    session: SessionRow;
    clientIp: string;
    /** The error code an answer carried (set by app.onError), for the security monitor. */
    errorCode: string | undefined;
    /** The username a sign-in tried, for the security monitor. */
    attemptedUser: string | undefined;
    /** On the worker API: a worker on this machine (shared token) or a remote one (its key). */
    worker: { local: boolean; keyId: string | null };
    /** On /mcp: token scope for the active request. */
    mcpScope: McpTokenScope | undefined;
    /** On /mcp: true when a 429 was triggered before token authentication (brute-force/IP flood). */
    mcpAuthBlocked: boolean | undefined;
  };
};
