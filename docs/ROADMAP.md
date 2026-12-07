# Roadmap

Plans that are decided but not built yet. For what the service does today, see the [README](../README.md).

## Where transcription runs

Decided 2026-11-03.

1. **Now: an RTX 4090 at school**, a Linux machine with an NVIDIA GPU. This is the setup the worker already supports, so nothing needs to be built. Running on a Mac was considered and dropped.
2. **Later, as an option: in the cloud on [Modal](https://modal.com/pricing), billed per second.** We will not rent a GPU machine that runs around the clock.

Built since:

- **2026-11-22 / 2026-11-23**: speech recognition can go to a transcription API (OpenRouter, or any OpenAI-compatible server), and speaker separation can run on the worker's CPU (sherpa-onnx) or through pyannoteAI, chosen in Admin → Transcription; see [docs/models.md](models.md), "Transcribing through an API" and "Speaker separation on the CPU".
- **2026-11-27**: on-demand cloud GPU workers on Modal are now built ([`deploy/modal/app.py`](../deploy/modal/app.py) and per-job wake-up from the backend, with HMAC-signed wake requests, fallback ordering, and idle auto-exit); see [docs/deploy.md](deploy.md), "A cloud GPU started on demand (Modal)".

### When to move to Modal

Move (or keep Modal configured as a fallback worker) when either of these holds:

- the school 4090 is no longer available to us;
- or results are needed while it is off, busy, or unreachable.

Volume alone is unlikely to force the move: one 4090 processes a recording much faster than real time. Measure this pipeline's speed on it before setting a volume threshold.

A rough cost, from two inputs:

- **Price**: [Modal's pricing page](https://modal.com/pricing) listed an L4 GPU at US$0.000222 per second, about US$0.80 per hour, on 2026-11-03. Research on 2026-11-02 had about US$1.2 per hour; check the page before relying on either.
- **Speed**: an unverified estimate from that research, with no recorded benchmark source: faster-whisper running **Whisper large-v3** at about 15.5× real time on an L4, taken as about 6 minutes of GPU per hour of recording (speed alone gives 3.9 minutes; 6 leaves room for overhead). This project runs Qwen3-ASR-1.7B and pyannote instead, so treat it only as an order of magnitude.

So the GPU cost is about 6 minutes × US$0.80 per hour, or US$0.08 per hour of recording:

| Recordings per month | GPU cost per month |
| -------------------- | ------------------ |
| 10 hours             | about US$0.80      |
| 50 hours             | about US$4         |
| 200 hours            | about US$16        |

This counts GPU time only. It leaves out Modal's CPU, memory and storage charges, and the time containers spend starting: Modal containers start cold, which adds a delay before the first job of a busy period.

### Remaining work before relying on Modal for pricing

- ~~A way to start a worker per job (for example, the backend calls a Modal function).~~ Built (2026-11-27): HMAC-signed wake-up endpoint (`workerWake.ts`) plus `mm_worker run --exit-when-idle`.
- ~~Deployment code for Modal: image with GPU dependencies, model caching, and secrets.~~ Built (2026-11-27): [`deploy/modal/app.py`](../deploy/modal/app.py) with `meetingminutes-worker-data` volume and `meetingminutes-worker` secret.
- **Benchmarking (still open)**: measure real Qwen3-ASR-1.7B and pyannote speed and cold-start time on Modal (T4 / L4) on an hour-long meeting, then revisit the cost figures above before basing paid-tier pricing on them.
