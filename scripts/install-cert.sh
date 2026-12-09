#!/usr/bin/env bash
# Install a publicly trusted certificate issued by acme.sh (e.g. Let's Encrypt)
# for the built-in HTTPS server, and have every renewal restart the web server.
#
#   scripts/install-cert.sh minutes.example.com
#
# Issue the certificate first, with a DNS challenge (no root, no port 80), e.g.
# for a domain on Cloudflare:
#   export CF_Token=...            # an API token allowed to edit that zone's DNS
#   ~/.acme.sh/acme.sh --issue --dns dns_cf -d minutes.example.com
# (other DNS providers: https://github.com/acmesh-official/acme.sh/wiki/dnsapi)
#
# Then run this script once. acme.sh remembers the paths and the restart
# command, and its daily cron job renews the certificate before it expires.
#
# Run as root for a project that belongs to another user (scripts/setup-user.sh),
# root's acme.sh keeps the certificate (and the DNS token stays out of that
# user's reach): each renewal gives the two files to the project's owner, then
# restarts the web server (scripts/restart.sh does that correctly as root).
# Run it again after moving the project: acme.sh keeps the old paths otherwise.
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
domain="${1:-}"
if [ -z "$domain" ]; then
  echo "usage: scripts/install-cert.sh <domain>" >&2
  exit 2
fi
if [[ ! "$domain" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "invalid domain name: $domain" >&2
  exit 2
fi

acme="$(command -v acme.sh || true)"
[ -z "$acme" ] && [ -x "$HOME/.acme.sh/acme.sh" ] && acme="$HOME/.acme.sh/acme.sh"
[ -n "$acme" ] || { echo "acme.sh not found. Install it: curl https://get.acme.sh | sh" >&2; exit 1; }

dir="$PROJECT_DIR/data/tls"
mkdir -p "$dir"
umask 077

owner=$(awk -F= '/^User=/{print $2; exit}' /etc/systemd/system/meetingminutes-web.service 2>/dev/null || true)
if [ -z "$owner" ] || [ "$owner" = root ]; then
  if [ -d "$PROJECT_DIR/data" ]; then
    data_owner=$(stat -c %U "$PROJECT_DIR/data" 2>/dev/null || echo root)
    [ "$data_owner" != root ] && [ "$data_owner" != UNKNOWN ] && owner="$data_owner"
  fi
fi
[ -z "$owner" ] && owner=$(stat -c %U "$PROJECT_DIR" 2>/dev/null || echo root)
if [ "$(id -u)" = 0 ] && [ "$owner" != root ] && [ "$owner" != UNKNOWN ] && id -u "$owner" >/dev/null 2>&1; then
  group=$(id -gn "$owner")
  # Keep data/tls owned by root:$group (0750) so the service user can read the
  # certificate and key (0640) but can never replace them with symlinks. Stage
  # acme.sh's writes in root's own directory, then install atomically on reload.
  chown root:"$group" "$dir"
  chmod 750 "$dir"
  stage="$HOME/.acme.sh/meetingminutes-tls/$domain"
  mkdir -p "$stage"
  chmod 700 "$stage"
  key_dest="$stage/server.key"
  crt_dest="$stage/server.crt"
  q_stage=$(printf '%q' "$stage")
  q_dir=$(printf '%q' "$dir")
  q_group=$(printf '%q' "$group")
  q_owner=$(printf '%q' "$owner")
  q_restart=$(printf '%q' "$PROJECT_DIR/scripts/restart.sh")
  # Use absolute paths (`type -P` ignores shell functions): acme.sh runs --reloadcmd
  # via `eval` in its own shell, where its `install()` function shadows `/usr/bin/install`.
  install_bin=$(type -P install)
  mv_bin=$(type -P mv)
  deploy_cmd="$install_bin -o root -g $q_group -m 640 $q_stage/server.key $q_dir/.server.key.tmp && $mv_bin -f $q_dir/.server.key.tmp $q_dir/server.key && $install_bin -o root -g $q_group -m 640 $q_stage/server.crt $q_dir/.server.crt.tmp && $mv_bin -f $q_dir/.server.crt.tmp $q_dir/server.crt"
  # Never execute a script writable by $owner as root: restart systemd directly,
  # or drop privileges to $owner first for tmux mode.
  if [ -f /etc/systemd/system/meetingminutes-web.service ] && systemctl_bin=$(type -P systemctl); then
    reload="$deploy_cmd && $systemctl_bin restart meetingminutes-web.service"
  else
    reload="$deploy_cmd && $(type -P runuser) -l $q_owner -c $(printf '%q' "$q_restart web")"
  fi
else
  chmod 700 "$dir"
  key_dest="$dir/server.key"
  crt_dest="$dir/server.crt"
  reload="$(printf '%q' "$PROJECT_DIR/scripts/restart.sh") web"
fi

"$acme" --install-cert -d "$domain" \
  --key-file "$key_dest" \
  --fullchain-file "$crt_dest" \
  --reloadcmd "$reload"

cat <<EON

Certificate installed in $dir. Make sure .env has:

  HOST=0.0.0.0
  PORT=8443
  TLS_CERT_FILE=data/tls/server.crt
  TLS_KEY_FILE=data/tls/server.key
  PUBLIC_URL=https://$domain:8443

Or on the standard port, with the old address sending people over (see docs/deploy.md,
"On the standard port 443"):

  PORT=443
  PUBLIC_URL=https://$domain
  REDIRECT_PORTS=8443
  HTTP_REDIRECT_PORT=80

acme.sh restarts the web server (scripts/restart.sh web) after each renewal.
EON
