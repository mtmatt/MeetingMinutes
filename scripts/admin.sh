#!/usr/bin/env bash
# The administrative command line (backend/src/cli.ts), from any shell:
#
#   scripts/admin.sh media-check [meeting id …]
#   scripts/admin.sh reset-password <username>
#   scripts/admin.sh                         # lists the commands
#
# Finds Bun where scripts/install.sh put it (~/.bun/bin), which a non-login or
# `su -c` shell may not have on its PATH. Run by root on a project that belongs
# to another user (scripts/setup-user.sh), it runs as that user, so the
# database and any file it writes stay theirs.
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OWNER=$(awk -F= '/^User=/{print $2; exit}' /etc/systemd/system/meetingminutes-web.service 2>/dev/null || true)
if [ -z "$OWNER" ] || [ "$OWNER" = root ]; then
  if [ -d "$PROJECT_DIR/data" ]; then
    DATA_OWNER=$(stat -c %U "$PROJECT_DIR/data" 2>/dev/null || echo root)
    [ "$DATA_OWNER" != root ] && [ "$DATA_OWNER" != UNKNOWN ] && OWNER="$DATA_OWNER"
  fi
fi
[ -z "$OWNER" ] && OWNER=$(stat -c %U "$PROJECT_DIR" 2>/dev/null || echo root)
if [ "$(id -u)" = 0 ] && [ "$OWNER" != root ] && [ "$OWNER" != UNKNOWN ] && id -u "$OWNER" >/dev/null 2>&1; then
  # A terminal stays attached (reset-password asks for the new password).
  # By its full path, from the project: root's own directory may be closed to that user.
  cd "$PROJECT_DIR"
  exec runuser -u "$OWNER" -- env HOME="$(getent passwd "$OWNER" | cut -d: -f6)" "$PROJECT_DIR/scripts/admin.sh" "$@"
fi
export PATH="$HOME/.bun/bin:$PATH"
command -v bun >/dev/null || { echo "Bun is not installed for $(id -un) (~/.bun/bin/bun): run scripts/install.sh as $(id -un)." >&2; exit 1; }
cd "$PROJECT_DIR/backend"
exec bun src/cli.ts "$@"
