#!/usr/bin/env bash
# Puts the gateway back after a workspace stop wiped the system disk. Safe to run again at any time.
#   bash /home/coder/control-usage-deploy/deploy/recover_workspace.sh
# /home/coder survives a stop and holds Docker's data; packages, services and timers do not survive.
# Never deletes data, never restarts a healthy tunnel or container.
set -euo pipefail
H=/home/coder; D=$H/control-usage-deploy; U=/etc/systemd/system; B=$H/recovery/bin
say() { printf '\n== %s\n' "$*"; }
put() { # put <mode> <destination>: install stdin only when it differs
  local t; t=$(mktemp); cat > "$t"
  sudo -n cmp -s "$t" "$2" || { sudo -n install -D -m "$1" "$t" "$2"; echo "installed $2"; }; rm -f "$t"; }

say "1. Docker, with its data on the disk that survives"
[ -d $H/docker-data ] || { echo "docker-data is missing: restore from backup instead (docs/operations.md)"; exit 1; }
missing=(); for p in rclone jq; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
# Some workspace images already ship Docker; installing a second build over it would break both.
command -v docker >/dev/null || missing+=(docker.io docker-compose-v2 docker-buildx)
if [ ${#missing[@]} -gt 0 ]; then
  sudo -n apt-get update -qq </dev/null
  sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" </dev/null >/dev/null
fi
# A fresh system disk comes back with the image's own settings, which point at storage that a stop wipes.
if [ "$(sudo -n jq -r '."data-root" // empty' /etc/docker/daemon.json 2>/dev/null)" != $H/docker-data ] || ! sudo -n grep -qs "^root = \"$H/containerd-data\"" /etc/containerd/config.toml; then
  sudo -n systemctl stop docker.socket docker containerd 2>/dev/null || true
  { sudo -n cat /etc/docker/daemon.json 2>/dev/null || echo '{}'; } | jq --arg d $H/docker-data '. + {"data-root":$d}' | put 0644 /etc/docker/daemon.json
  printf 'root = "%s/containerd-data"\ndisabled_plugins = ["cri"]\n' "$H" | put 0644 /etc/containerd/config.toml
  sudo -n systemctl start containerd
fi
sudo -n systemctl enable --now docker >/dev/null 2>&1
[ "$(sudo -n docker info --format '{{.DockerRootDir}}')" = $H/docker-data ] || { echo "Docker is not using $H/docker-data; stopping"; exit 1; }

say "2. Services and scheduled jobs"
mkdir -p "$B"
if command -v cloudflared >/dev/null; then cmp -s "$(command -v cloudflared)" "$B/cloudflared" || install -m 0755 "$(command -v cloudflared)" "$B/cloudflared"
else sudo -n install -m 0755 "$B/cloudflared" /usr/local/bin/cloudflared; fi
for f in "$D"/deploy/*.service "$D"/deploy/*.timer; do put 0644 "$U/$(basename "$f")" < "$f"; done
R=$D/deploy/control-usage-openai-refresh
for home in "$H"/control-usage-openai/codex-home-*; do
  [ -d "$home" ] || continue
  p=${home##*/codex-home-}; [[ $p =~ ^[a-z0-9]+$ ]] || continue
  # Each login has its own job and token folder; two jobs must never share one login.
  sed -e "s#codex-home\$#codex-home-$p#" -e "s#^Environment=CONTROL_USAGE_OPENAI_TOKEN_DIR=.*#Environment=CONTROL_USAGE_OPENAI_TOKEN_DIR=$D/secrets/extra-credentials/codex-$p#" "$R.service" | put 0644 "$U/control-usage-openai-refresh-$p.service"
  sed -e "s#^Unit=.*#Unit=control-usage-openai-refresh-$p.service#" "$R.timer" | put 0644 "$U/control-usage-openai-refresh-$p.timer"
  grep -q "/codex-home-$p\$" "$U/control-usage-openai-refresh-$p.service" && grep -q "/codex-$p\$" "$U/control-usage-openai-refresh-$p.service" || { echo "renewal job for $p is wrong; stopping"; exit 1; }
done
sudo -n systemctl daemon-reload
for t in "$U"/control-usage-*.timer; do sudo -n systemctl enable --now "$(basename "$t")" 2>/dev/null; done

say "3. Database, gateway and public address"
C=subscription-meter-timescaledb-1
for i in $(seq 60); do [ "$(sudo -n docker inspect --format '{{.State.Health.Status}}' $C 2>/dev/null)" = healthy ] && break
  [ "$i" = 1 ] && sudo -n docker start $C >/dev/null; sleep 2; done
q() { sudo -n docker exec $C psql -X -U meter -d meter -Atc "$1"; }
mkdir -p -m 700 $H/control-usage-wal/incoming
q "ALTER SYSTEM SET max_slot_wal_keep_size='20GB'" >/dev/null; q "ALTER SYSTEM SET archive_timeout='120s'" >/dev/null; q "SELECT pg_reload_conf()" >/dev/null
[ "$(q "SELECT count(*) FROM pg_replication_slots WHERE slot_name='control_usage_wal'")" = 1 ] || q "SELECT pg_create_physical_replication_slot('control_usage_wal', true)" >/dev/null
sudo -n systemctl enable --now control-usage-wal-receive.service subscription-meter-tunnel.service 2>/dev/null
active=$(jq -r .active "$D/deploy/state/release.json")
for c in audit-kafka-1 openai-broker-1 browser-relay-1 audit-worker-1 "app-$active-1" prometheus-1 public-edge-1; do
  n=subscription-meter-$c; [ "$(sudo -n docker inspect --format '{{.State.Running}}' "$n" 2>/dev/null)" = true ] || sudo -n docker start "$n"; done

say "4. Result"
for i in $(seq 45); do code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8182/ || true); [ "$code" = 200 ] && break; sleep 2; done
echo "gateway: HTTP $code"
url=$(sudo -n journalctl -u subscription-meter-tunnel --no-pager -o cat | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -1 || true)
echo "address: ${url:-not known yet}"
systemctl --failed --no-legend --plain | grep -E 'control-usage|subscription-meter' || echo "no failed services"
[ "$code" = 200 ]
