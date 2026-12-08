# Minutes

A self-hosted meeting-minutes service. Upload a recording (audio or video). It is transcribed **locally on your own GPUs** (or, if an administrator chooses, through a **transcription API** such as OpenRouter), with speaker separation and Taiwan Traditional Chinese output, and then summarised with a prompt you choose: by default by a **local model on your GPU** (Qwen3.8 27B through Ollama), so nothing leaves the server, or by a **hosted model** (Anthropic Claude, OpenAI, OpenRouter or Google Gemini) with your API key. Administrators choose which on the admin page.

Planned changes, including where transcription will run, are in [docs/ROADMAP.md](docs/ROADMAP.md).

- **Backend**: TypeScript on Bun, with Hono and SQLite (`bun:sqlite`).
- **Frontend**: React and Vite with a custom design system, in English and 繁體中文, with light and dark themes.
- **GPU worker**: Python, running Qwen3-ASR-1.7B for recognition and pyannote community-1 for speaker diarization. Recognition can instead go to a transcription API (OpenRouter, or any OpenAI-compatible server).
- **Summary model**: Ollama with Qwen3.8 27B (3-bit) by default, any OpenAI-compatible server (vLLM, llama.cpp, LM Studio), or a hosted API: Anthropic (Claude), OpenAI, OpenRouter or Google Gemini.
- **No root required** anywhere: install, run, and update all happen as a normal user.

```
 browser ──HTTPS──▶ Caddy/nginx ──▶ backend (Bun, :8787) ──── SQLite + media files (data/)
                                     │         ▲        │
               summaries (one of):   │         │ pull   │
                                     ▼         │ jobs   ▼
     Ollama on 127.0.0.1:11434 (Qwen3.8 27B)   GPU worker supervisor (no CUDA while idle)
     or a hosted API (Anthropic, OpenAI, …)            │ spawns on demand
                                                        ▼
                                                  GPU session: Qwen3-ASR + pyannote → exits, VRAM freed
                                                  (or pyannote only, with speech segments sent to
                                                   OpenRouter / an OpenAI-compatible API for recognition)
```

## Features

- **Upload** audio or video up to 4 GB. Uploads are chunked and resumable, so they survive flaky connections and proxy body limits.
- **Record in the browser**:
  - **Online meeting** (Google Meet, Teams and other meetings in a browser tab): captures the meeting tab's audio and your microphone, mixed into one track. The tab alone would miss your own voice, because a meeting tab never plays it back.
  - **Microphone**: for in-room meetings.
  - The recording is saved to the browser's IndexedDB every 5 seconds, so a closed tab or crash loses at most a few seconds; interrupted recordings can be restored and uploaded later.
- **Transcription options**: language (auto-detect handles Mandarin–English code-switching), speaker count (auto, exact, or range), a vocabulary list fed to the recogniser as context, and Chinese script (Taiwan Traditional via OpenCC `s2twp`, Simplified, or as recognised).
- **Summaries**: pick a template, edit the prompt for this upload, and choose the output language. Summaries can run automatically when the transcript is ready, and you can re-run them any time with a different prompt; every run is kept as a version. Summaries in Chinese come out in Taiwan Traditional Chinese, even when the model slips into Simplified (see [Choosing the summary model](docs/models.md#choosing-the-summary-model)).
- **Meeting view**:
  - a waveform with one lane per speaker;
  - a transcript that highlights and follows playback;
  - click any line or any `[hh:mm:ss]` in a summary to jump there;
  - rename speakers, reassign paragraphs, edit text;
  - **listen to a speaker** before naming them: their turns play one short clip at a time, starting with the first one long enough to recognise the voice, with what is said in it;
  - speakers you have named before are **recognised by voice** in new recordings (and, on request, in older ones);
  - talk-time per speaker;
  - search inside the transcript;
  - optional video pane.
- **Exports**: TXT, Markdown, SRT, WebVTT, JSON, the original media, and summaries as `.md` or straight into **Google Docs** (see [Exporting to Google Docs](docs/features.md#exporting-to-google-docs)). Whether exported files say who spoke is a setting of each recording: **Name the speakers in exports** (匯出時標示發言者) under the transcription settings when adding it, kept in presets, and changeable afterwards with the switch at the top of the Export menu. The account remembers the person's last choice, so the next recording they add, on any device, starts with it. Turned off, it leaves out who spoke: the transcript in every format keeps its times only, and the meeting details at the head of a summary file do not list the speakers. A summary's own text is the model's and is not rewritten. The transcript files (`/api/meetings/:id/export`) follow the meeting's setting; `?speakers=0` or `1` asks for one or the other, and any other value is refused.
- **Templates**: six built-ins (minutes, action items, executive brief, detailed notes, decision log, lecture notes) plus your own.
- **Accounts**:
  - first-run admin setup protected by a one-time token;
  - invitation links, each for a set number of people (1 to 100, until it expires), with a record of who joined through each; an invitation for an administrator is always single-use;
  - password reset links;
  - roles, disabling users, and a per-user session list with remote sign-out.
- **Admin system page**: GPU workers (model state, VRAM), queue, the summary model, and disk usage.
- **Admin transcription page**: transcribe on the worker's GPU, or through a transcription API (OpenRouter first; any OpenAI-compatible server too), with the model, and which workers have an API key.
- **Admin summary model page**: choose the local model or a hosted API, the model server and model, its context window and thinking; see whether the server is up and the model downloaded, and download it from there.
- **Live updates** over Server-Sent Events: progress, stages, and summaries appear without reloading.

## Requirements

- Linux x86-64. Speech recognition and speaker separation run by default on a T4 GPU on [Modal](docs/deploy.md#a-cloud-gpu-started-on-demand-modal), started when there is work and stopped when idle. To use a GPU of your own instead: an NVIDIA driver recent enough for CUDA 12.8 PyTorch wheels (R570 or newer is safest). No CUDA toolkit is needed; PyTorch wheels bundle the runtime.
- Around 15 GB of disk for Python packages and models, plus space for recordings.
- Outbound HTTPS for installation, model downloads (Hugging Face), and a hosted API if you use one.
- For summaries, either about 13 GB of disk and a GPU with room for the local model (see [Choosing the summary model](docs/models.md#choosing-the-summary-model)), or an API key from a hosted provider (Anthropic, OpenAI, OpenRouter or Google Gemini).
- A Hugging Face account, for diarization. Accept the conditions of [pyannote/speaker-diarization-community-1](https://huggingface.co/pyannote/speaker-diarization-community-1) and create a read token. Without it, transcripts are produced without speaker labels.

Nothing needs root. The installer puts Bun in `~/.bun` and uv in `~/.local/bin`. ffmpeg comes from the `imageio-ffmpeg` wheel, and Python comes from uv.

## Installation

```bash
git clone <this repo> ~/MeetingMinutes && cd ~/MeetingMinutes
scripts/install.sh              # add --vllm for the faster ASR backend, --no-gpu on a web-only host
$EDITOR .env                    # PUBLIC_URL, TRUST_PROXY, HF_TOKEN
scripts/llm.sh pull             # download the summary model (Qwen3.8 27B, about 13 GB)
# or, for a hosted model instead: put its key in .env (e.g. ANTHROPIC_API_KEY) and choose it in Admin → Summary model
scripts/worker.sh check         # optional: download both speech models now and confirm the GPU works
```

Run it:

```bash
scripts/llm.sh serve            # the summary model
scripts/start.sh                # web server; prints the one-time setup token on first start
scripts/worker.sh               # a worker for every GPU (or WORKER_GPUS=0,1)
```

Open the site, enter the setup token (also saved in `data/setup.token`), and create the administrator. Invite everyone else from **Admin → Invitations**. You can also create an admin from the shell with `bun run admin create-admin <username>` (or `scripts/admin.sh create-admin <username>`, which finds Bun itself and, run by root, runs as the project's owner).

## Documentation

- [Choosing and running the models](docs/models.md): the speech model, transcription through an API, speaker separation, and the summary model.
- [Deploying](docs/deploy.md): systemd, HTTPS on a public address, a dedicated user, workers on other machines and on Modal, and every setting in `.env`.
- [Features in detail](docs/features.md): term lists, presets, the help page, announcements, performance, usage, sign-up and plans, recording in the browser, slides, and exporting to Google Docs.
- [Security model](docs/security.md) and the security monitor.
- [Operations](docs/operations.md): updating, backups, disk space, and what to do when something goes wrong.
- [Development](docs/development.md): running it locally, tests, and the project layout.
- [Roadmap](docs/ROADMAP.md): planned changes.

## License

Minutes is free software under the [GNU Affero General Public License v3.0](LICENSE) or any later version. You may use, change and share it; copies you share, changed or not, must come with their source code under the same licence. If you run a changed copy as a service that other people use over a network, you must offer them its source code, as section 13 of the licence says.

The models and services it uses come under their own terms, which this licence does not change: the speech and speaker models it downloads from Hugging Face (accept pyannote's conditions there, as [Requirements](#requirements) says), the summary model you run, and any hosted API you choose.
