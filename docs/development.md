# Development

```bash
bun install
bun run dev:backend             # API on :8787 (auto-reload)
bun run dev:frontend            # Vite on :5173, proxies /api
cd worker && uv sync            # the pipeline without GPU packages
ASR_BACKEND=fake uv run python -m mm_worker run   # stand-in models, no GPU or torch needed
```

Tests:

```bash
bun run test                    # backend: auth, CSRF, uploads, worker protocol, summaries (a stand-in Anthropic API and model servers)
bun run typecheck               # backend + frontend
cd worker && uv run pytest      # segmentation, text normalisation, ffmpeg, pipeline, voice fingerprints, GPU-session lifecycle
```

Project layout:

```
backend/   Bun + Hono API, SQLite schema/migrations, summary model clients (local and hosted), job queue, SSE
frontend/  React app: pages/, components/, i18n/ (en, zh-TW), styles/ (design tokens)
worker/    mm_worker: supervisor, GPU session, audio (ffmpeg), segmenter, ASR, diarization, voice fingerprints
scripts/   install.sh, start.sh, worker.sh, restart.sh, setup-user.sh, llm.sh (summary model)
deploy/    Caddyfile, nginx.conf, systemd user units
```
