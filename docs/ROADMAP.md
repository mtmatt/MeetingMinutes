# Roadmap

Plans that are decided, and the decisions behind what is built. For what the service does today, see the [README](../README.md).

## Where transcription runs

Decided 2026-11-03; moved to Modal by 2026-12-07.

1. **Now: in the cloud on [Modal](https://modal.com/pricing), billed per second.** GPU work (speech recognition and speaker separation) runs on Modal workers that the backend starts when there is work and that exit when idle. We do not rent a GPU machine that runs around the clock.
2. **Before: an RTX 4090 at school**, a Linux machine with an NVIDIA GPU. The worker still supports it, so a machine like it can be enrolled again, for example as a fallback. Running on a Mac was considered and dropped.

Built along the way:

- **2026-11-22 / 2026-11-23**: speech recognition can go to a transcription API (OpenRouter, or any OpenAI-compatible server), and speaker separation can run on the worker's CPU (sherpa-onnx) or through pyannoteAI, chosen in Admin → Transcription; see [docs/models.md](models.md), "Transcribing through an API" and "Speaker separation on the CPU".
- **2026-11-27**: on-demand cloud GPU workers on Modal ([`deploy/modal/app.py`](../deploy/modal/app.py) and per-job wake-up from the backend, with HMAC-signed wake requests, fallback ordering, and idle auto-exit); see [docs/deploy.md](deploy.md), "A cloud GPU started on demand (Modal)".

### What Modal costs

Measured on Modal on 2026-12-08, with prices from [Modal's pricing page](https://modal.com/pricing) that day: the T4 at US$0.000150 per second (about US$0.54 per hour) and the L4 at US$0.000206. Not yet checked against Modal's bills.

The recording was a public 40-minute Mandarin meeting with 5 speakers ([AISHELL-4](https://www.openslr.org/111/) test `S_R003S04C01`, channel 0, CC BY-SA 4.0), run with `mm_worker transcribe` in the production image. Times are from the start of the worker to the end of the transcript, including loading the models from the volume:

| GPU, ASR precision                | Models | Playback copy | Speakers (pyannote) | Recognition (Qwen3-ASR) | Total | Cost per hour of recording |
| --------------------------------- | ------ | ------------- | ------------------- | ----------------------- | ----- | -------------------------- |
| T4, bfloat16 (before 2026-12-08)  | 26 s   | 23 s          | 93 s                | 454 s                   | 600 s | about US$0.135             |
| **T4, float16 (the default now)** | 31 s   | 24 s          | 109 s               | 158 s                   | 328 s | **about US$0.074**         |
| L4, bfloat16                      | 34 s   | 23 s          | 68 s                | 140 s                   | 269 s | about US$0.083             |

Recent PyTorch reports bfloat16 as supported on a T4, which only emulates it, so the worker used to load the ASR model in bfloat16 there, and recognition took almost three times as long. It now chooses by the GPU's generation (float16 before Ampere). With that, the T4 is the cheaper GPU; the L4 finishes about a fifth sooner for about 12% more.

So the GPU cost is about 8 minutes of T4 per hour of recording, or about US$0.074:

| Recordings per month | GPU cost per month |
| -------------------- | ------------------ |
| 10 hours             | about US$0.74      |
| 50 hours             | about US$3.70      |
| 200 hours            | about US$15        |

This counts the work only. Each wake-up adds the container's cold start, and about 75 seconds of waiting for more work before it exits; Modal also charges for CPU, memory and storage. One recording measured is not a benchmark suite: speed depends on how much is spoken and by how many people.

### Remaining work

- ~~A way to start a worker per job (for example, the backend calls a Modal function).~~ Built (2026-11-27): HMAC-signed wake-up endpoint (`workerWake.ts`) plus `mm_worker run --exit-when-idle`.
- ~~Deployment code for Modal: image with GPU dependencies, model caching, and secrets.~~ Built (2026-11-27): [`deploy/modal/app.py`](../deploy/modal/app.py) with `meetingminutes-worker-data` volume and `meetingminutes-worker` secret.
- **Benchmarking**: speed on a T4 and an L4 measured on 2026-12-08 (above). Still open: cold-start time, more recordings, and a comparison with the Modal bills before basing paid-tier pricing on these figures.
