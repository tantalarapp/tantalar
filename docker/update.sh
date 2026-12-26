#!/usr/bin/env bash
# Run in a trusted Compose directory. See docs/deploy.md.
set -euo pipefail
umask 077
# Compose can run arbitrary host commands. Refuse directories where another
# user could replace the project, an override or the status directory.
trusted() {
  local path owner mode
  path=$(realpath -e -- "$1")
  [[ ! -L $1 ]]
  while true; do
    owner=$(stat -c %u -- "$path")
    mode=$(stat -c %a -- "$path")
    [[ $owner == 0 || $owner == "$EUID" ]]
    if (( 8#$mode & 0022 )); then
      [[ -d $path && -k $path && $path != "$PWD" ]]
    fi
    [[ $path != / ]] || break
    path=$(dirname -- "$path")
  done
}
check_project() {
  trusted compose.yaml
  # The container sees the pipe through a bind mount. Other host users must
  # not be able to traverse the parent directory to write to it.
  [[ $(stat -c %a .) == 700 ]]
  if [[ -e .env || -L .env ]]; then trusted .env; fi
  for file in "$@"; do trusted "$file"; done
}
trap 'echo "Check the owner and permissions of the Compose project." >&2' EXIT
[[ $PWD == "$(pwd -P)" ]]
check_project "$@"
state=$PWD/update-service
mkdir -p "$state"
trusted "$state"
trap - EXIT
chmod 755 "$state"
exec 9>"$state/lock"
flock -n 9
[[ -p $state/request ]] || mkfifo "$state/request"
chmod 622 "$state/request"
exec 8<>"$state/request"
compose=(docker compose -f compose.yaml)
for override in "$@"; do compose+=(-f "$override"); done
status() {
  printf '{"state":"%s","version":"%s","at":"%s"}\n' "$1" "$2" "$(date -u +%FT%T.%3NZ)" > "$state/next"
  chmod 644 "$state/next"
  mv -f "$state/next" "$state/status.json"
}

# Read the signed feed again in a clean, unmounted copy of the running image.
# No address, image name or command comes from the running container.
update() {
  local id old digest image
  check_project "$@"
  id=$("${compose[@]}" ps -q tantalar)
  [[ $id =~ ^[0-9a-f]{64}$ ]]
  old=$(docker inspect -f '{{.Image}}' "$id")
  digest=$(docker run --rm --entrypoint node "$old" --input-type=module -e '
    import { fetchRelease, compareVersions } from "./apps/server/dist/update-feed.js";
    import { readFileSync } from "node:fs";
    const release = await fetchRelease();
    const current = JSON.parse(readFileSync("package.json")).version;
    if (release.version !== process.argv[1] || compareVersions(release.version, current) <= 0) process.exit(1);
    console.log(release.imageDigest);
  ' "$version")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]]
  image=ghcr.io/tantalarapp/tantalar@$digest
  timeout 15m docker pull "$image"
  [[ $(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$image") == "$version" ]]
  [[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/sqlite"}}{{.Source}}{{end}}{{end}}' "$id") == "$PWD/sqlite" ]]
  [[ -f sqlite/tantalar.db && ! -L sqlite && ! -L sqlite/tantalar.db ]]
  [[ $(grep -cE '^ +image:' compose.yaml) == 1 ]]
  [[ $(docker image inspect -f '{{.Id}}' "$(docker inspect -f '{{.Config.Image}}' "$id")") == "$old" ]]
  backup=$(mktemp -d "$PWD/backup.XXXXXXXX")
  trap 'rm -rf -- "${backup:?}"' EXIT
  cp -p compose.yaml "$backup/original"
  sed -E "s|^( +image:).*|\\1 $image|" compose.yaml > "$backup/new"
  # Check the effective image, including any override files, before stopping.
  local candidate=("${compose[@]}")
  candidate[3]="$backup/new"
  "${candidate[@]}" --project-directory "$PWD" config --format json | jq -e --arg image "$image" '.services.tantalar.image == $image' >/dev/null
  [[ $("${compose[@]}" ps -q tantalar) == "$id" ]]
  cmp compose.yaml "$backup/original"
  rollback() {
    trap - EXIT
    if [[ -f $backup/switched ]]; then
      if ! "${compose[@]}" stop -t 60 tantalar; then
        echo "Cannot stop the replacement safely. Inspect $backup before recovery." >&2
        exit 42
      fi
      mkdir "$backup/failed"
      for file in sqlite/tantalar.db{,-wal,-shm,-journal}; do
        if [[ -e $file || -L $file ]]; then mv "$file" "$backup/failed/"; fi
      done
      mv "$backup/sqlite"/tantalar.db* sqlite/
      mv "$backup/original" compose.yaml
    else
      rm -rf -- "${backup:?}"
    fi
    "${compose[@]}" up -d --no-deps --no-build --pull never tantalar
    exit 1
  }
  trap rollback EXIT
  docker stop -t 60 "$id"
  # Downloads and transcode segments can share the database directory.
  for file in sqlite/tantalar.db{,-wal,-shm,-journal}; do
    [[ ! -L $file ]]
    if [[ -e $file ]]; then
      [[ -f $file ]]
      cp -a --parents --reflink=auto "$file" "$backup/"
    fi
  done
  docker run --rm --network none --user "$(stat -c %u:%g "$backup/sqlite/tantalar.db")" \
    -v "$backup/sqlite:/check" --entrypoint node "$old" -e '
      const db = new (require("node:sqlite").DatabaseSync)("/check/tantalar.db", { readOnly: true });
      const rows = db.prepare("PRAGMA quick_check").all();
      if (rows.length !== 1 || rows[0].quick_check !== "ok") process.exit(1);
    '
  touch "$backup/switched"
  chmod --reference=compose.yaml "$backup/new"
  mv "$backup/new" compose.yaml
  "${compose[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 360 tantalar
  "${compose[@]}" exec -T tantalar sh -c 'curl -fsS --retry 5 --retry-connrefused --max-time 10 "http://127.0.0.1:${TANTALAR_PORT:-8790}/readyz"' |
    jq -e --arg version "$version" '.ok and .version.version == $version' >/dev/null
  trap - EXIT
}

status idle ""
while true; do
  touch "$state/status.json"
  IFS= read -r -t 5 -n 101 -u 8 version || continue
  [[ $version =~ ^[0-9][0-9a-zA-Z.+-]{0,99}$ ]] || continue
  status installing "$version"
  # Run with errexit in a separate process. A failed operation must stop the switch.
  set +e
  ( set -e; update "$@" ) 8>&- </dev/null
  result=$?
  set -e
  if (( result == 0 )); then
    status installed "$version"
  elif (( result == 42 )); then
    status recovery "$version"
    exit 42
  else
    status failed "$version"
  fi
done
