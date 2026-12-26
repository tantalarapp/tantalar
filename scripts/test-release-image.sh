#!/usr/bin/env bash
# Run from the root of the source tree. Only test volumes are mounted, with no host ports.
# Only the check of the download tools uses the network.
set -euo pipefail
candidate=${1:?candidate image required}
revision=${2:?source revision required}
version=$(node scripts/version.mjs show version)
# Include prereleases. The GitHub "latest" endpoint excludes alpha releases.
repository=tantalarapp/tantalar
previous=$(gh api --paginate "repos/$repository/releases" |
  jq -ser --arg image "$candidate" --arg repo "ghcr.io/$repository" '
    add | map(select(.draft == false and .published_at)) |
    if any(.[]; ($repo + ":" + (.tag_name | ltrimstr("v"))) == $image)
    then error("This image already has a published release")
    else max_by(.published_at).tag_name end')
[[ "$previous" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]
# The image of the first alpha has another address. Read it from the source
# label of that release and pin the image by digest.
if [[ "$previous" == v0.0.1-alpha.1 ]]; then
  owner=$(gh api -H 'Accept: application/vnd.github.raw+json' \
    "repos/$repository/contents/Dockerfile?ref=d477aeb8a27e1692723573c8ca64f0326a6f1e98" |
    sed -nE 's#.*org\.opencontainers\.image\.source="https://github.com/([a-z0-9-]+)/tantalar".*#\1#p')
  [[ "$owner" =~ ^[a-z0-9-]+$ ]]
  baseline="ghcr.io/$owner/tantalar@sha256:6087871b70a81ffd9bff49a1985a47c5c3b06661688c44b1a222af4659cdfd2e"
else
  baseline="ghcr.io/tantalarapp/tantalar:${previous#v}"
fi
# Releases up to 0.0.1-alpha.1 have no image for ARM. There is no upgrade to test there.
upgrade=yes
if [[ "$previous" == v0.0.1-alpha.1 && "$(uname -m)" != x86_64 ]]; then upgrade=''; else docker pull --quiet "$baseline" >/dev/null; fi

name="tantalar-check-$(cat /proc/sys/kernel/random/uuid)"
volumes=()
cleanup() {
  result=$?
  if docker container inspect "$name" >/dev/null 2>&1; then
    docker logs --tail 40 "$name" >&2 || true
    docker rm -f "$name" >/dev/null || result=1
  fi
  for volume in "${volumes[@]}"; do
    docker volume rm "$volume" >/dev/null || result=1
  done
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' INT TERM
for purpose in fresh upgrade restored config fresh-config; do
  docker volume create "$name-$purpose" >/dev/null
  volumes+=("$name-$purpose")
done

check_install() {
  local image=$1 data=$2 phase=$3 expected=$4
  local config=config
  if [[ "$phase" == fresh ]]; then config=fresh-config; fi
  echo "Testing $phase ($expected)"
  docker run -d --name "$name" --network none --pull never \
    -v "$name-$data:/data" -v "$name-$config:/config" "$image" >/dev/null
  if [[ "$phase" == fresh ]]; then
    docker exec "$name" node scripts/version.mjs check
    docker cp tests/fixtures/usenet/. "$name:/tmp/"
  fi
  timeout 120 docker exec -i "$name" node --input-type=module - "$phase" "$expected" "$revision" < tests/release-image.mjs
  docker stop "$name" >/dev/null
  docker rm "$name" >/dev/null
}

echo "Testing the tools for downloads"
docker run --rm --name "$name" --entrypoint sh "$candidate" -c \
  'node packaging/tools.mjs /tmp/tools 7zip par2 && /tmp/tools/7zz i | grep -q Rar5 && /tmp/tools/par2 -V'
check_install "$candidate" fresh fresh "$version"
[[ -n "$upgrade" ]] || exit 0
check_install "$baseline" upgrade baseline "${previous#v}"
check_install "$candidate" upgrade upgrade "$version"
docker run --rm --name "$name" --network none -v "$name-upgrade:/data" \
  -v "$name-restored:/target" "$candidate" backup /target/check.db
docker run --rm --name "$name" --network none \
  -v "$name-restored:/data" "$candidate" restore /data/check.db
check_install "$candidate" restored restored "$version"
