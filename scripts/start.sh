#!/usr/bin/env bash
# Run the web server (API + built frontend) in the foreground.
#
# After `git pull`, this brings JavaScript dependencies and the built web
# interface up to date before starting, so the browser never gets a stale UI.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "$(id -u)" = 0 ]; then
  echo "warning: the web server is running as root; a dedicated user is safer (docs/deploy.md, \"Running as a normal user\": scripts/setup-user.sh)" >&2
fi
# .env holds secrets (worker token, HF token): readable by this user only.
# When .env is owned by root (root:<service-group>, mode 640), leave its mode alone.
if [ -f .env ]; then
  env_uid=$(stat -c %u .env 2>/dev/null || stat -f %u .env 2>/dev/null || echo "")
  if [ "$env_uid" = "$(id -u)" ] && [ -n "$(find .env -perm /077 2>/dev/null)" ]; then
    chmod go-rwx .env && echo "==> Restricted .env to this user (it holds secrets)"
  elif [ -n "$(find .env -perm /007 2>/dev/null)" ]; then
    echo "warning: .env is world-readable; run chmod 640 .env (or 600) as its owner" >&2
  fi
fi
export PATH="$HOME/.bun/bin:$PATH"

# Dependencies: reinstall when the lockfile changed since the last install.
if [ ! -f node_modules/.mm-installed ] || [ bun.lock -nt node_modules/.mm-installed ]; then
  echo "==> Installing JavaScript dependencies (first start, or bun.lock changed)"
  bun install --frozen-lockfile
  touch node_modules/.mm-installed
fi

# Web interface: rebuild when any of its sources is newer than the last build.
if [ ! -f frontend/dist/index.html ] ||
  [ -n "$(find frontend/src frontend/public frontend/index.html frontend/package.json frontend/vite.config.ts frontend/tsconfig.json bun.lock \
    -newer frontend/dist/index.html -print -quit 2>/dev/null)" ]; then
  echo "==> Building the web interface (sources changed)"
  bun run build
fi

exec bun backend/src/index.ts
