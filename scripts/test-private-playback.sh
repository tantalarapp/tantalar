#!/usr/bin/env bash
# Start the packaged companions with no external network, no host ports and no app.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$(mktemp -d)
cat > "$scratch/isolated.yml" <<'YAML'
services:
  tantalar-tailscale:
    dns: 127.0.0.1
    restart: "no"
  tantalar-playback-proxy:
    restart: "no"
networks:
  tantalar-tailscale-egress:
    internal: true
YAML
export TANTALAR_PLAYBACK_SUBNET=172.31.240.0/24 TANTALAR_CONTROL_BIND=127.0.0.1
export TANTALAR_PLAYBACK_PROXY_IP=172.31.240.2 TANTALAR_PLAYBACK_APP_IP=172.31.240.10
export TANTALAR_PLAYBACK_HOST=media.example.test
unset TANTALAR_TAILSCALE_IMAGE TANTALAR_CADDY_IMAGE
nonce=${scratch##*.}
compose=(docker compose --env-file /dev/null -p "playback-test-${nonce,,}"
  -f docker/compose.sqlite.yml -f docker/compose.tailscale.yml -f "$scratch/isolated.yml" --profile private-playback)
cleanup() {
  "${compose[@]}" down -v --timeout 5
  rm -f "$scratch/isolated.yml"
  rmdir "$scratch"
}
trap cleanup EXIT
proxy=tantalar-playback-proxy
"${compose[@]}" up -d --no-build tantalar-tailscale "$proxy"
for attempt in {1..15}; do
  if "${compose[@]}" exec -T tantalar-tailscale tailscale version >/dev/null 2>&1 &&
    "${compose[@]}" exec -T "$proxy" sh -ec 'test -w /config && test -w /data &&
      wget -T 2 -S -O- http://127.0.0.1:18096/ 2>&1 | grep -q "421 Misdirected"'; then
    echo "Private playback companions started and refused the wrong host"
    exit 0
  fi
  sleep 1
done
"${compose[@]}" logs "$proxy" >&2
exit 1
