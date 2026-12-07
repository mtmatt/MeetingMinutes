# Roadmap

Plans that are decided, and the decisions behind what is built. For what the service does today, see the [README](../README.md).

## Where transcription runs

Decided 2026-11-03; moved to Modal by 2026-12-07.

1. **Now: in the cloud on [Modal](https://modal.com/pricing), billed per second.** GPU work (speech recognition and speaker separation) runs on Modal workers that the backend starts for each job and that exit when idle. We do not rent a GPU machine that runs around the clock.
2. **Before: an RTX 4090 at school**, a Linux machine with an NVIDIA GPU. The worker still supports it, so a machine like it can be enrolled again, for example as a fallback. Running on a Mac was considered and dropped.

Built along the way:

- **2026-11-22 / 2026-11-23**: speech recognition can go to a transcription API (OpenRouter, or any OpenAI-compatible server), and speaker separation can run on the worker's CPU (sherpa-onnx) or through pyannoteAI, chosen in Admin → Transcription; see [docs/models.md](models.md), "Transcribing through an API" and "Speaker separation on the CPU".
- **2026-11-27**: on-demand cloud GPU workers on Modal ([`deploy/modal/app.py`](../deploy/modal/app.py) and per-job wake-up from the backend, with HMAC-signed wake requests, fallback ordering, and idle auto-exit); see [docs/deploy.md](deploy.md), "A cloud GPU started on demand (Modal)".

### What Modal costs

The estimate below was made before the move, and is not yet checked against Modal's bills.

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

### Remaining work

- ~~A way to start a worker per job (for example, the backend calls a Modal function).~~ Built (2026-11-27): HMAC-signed wake-up endpoint (`workerWake.ts`) plus `mm_worker run --exit-when-idle`.
- ~~Deployment code for Modal: image with GPU dependencies, model caching, and secrets.~~ Built (2026-11-27): [`deploy/modal/app.py`](../deploy/modal/app.py) with `meetingminutes-worker-data` volume and `meetingminutes-worker` secret.
- **Benchmarking (still open)**: measure real Qwen3-ASR-1.7B and pyannote speed and cold-start time on Modal (T4 / L4) on an hour-long meeting, then revisit the cost figures above (and compare them with the Modal bills) before basing paid-tier pricing on them.
