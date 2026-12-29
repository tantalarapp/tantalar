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
log_line() {
  local line
  line=$(printf '[%s] %s' "$(date -u +%H:%M:%S)" "$1")
  {
    printf '%s\n' "$line" >> "$state/log.txt"
    tail -n 40 "$state/log.txt" > "$state/log.next"
    mv -f "$state/log.next" "$state/log.txt"
  } 2>/dev/null || true
}

status() {
  local st=$1 ver=$2 stage=${3:-} pct=${4:-} detail=${5:-} started=${6:-}
  local log_json='[]'
  if [[ -f $state/log.txt ]]; then
    log_json=$(jq -Rs 'split("\n") | map(select(length > 0)) | .[-40:]' < "$state/log.txt")
  fi
  jq -nc \
    --arg state "$st" \
    --arg version "$ver" \
    --arg at "$(date -u +%FT%T.%3NZ)" \
    --arg stage "$stage" \
    --arg pct "$pct" \
    --arg detail "$detail" \
    --arg startedAt "$started" \
    --argjson log "$log_json" \
    '{state: $state, version: $version, at: $at}
     + (if $stage != "" then {stage: $stage} else {} end)
     + (if $pct != "" then {percent: ($pct | tonumber)} else {} end)
     + (if $detail != "" then {detail: $detail} else {} end)
     + (if $startedAt != "" then {startedAt: $startedAt} else {} end)
     + (if ($log | length) > 0 then {log: $log} else {} end)' > "$state/next"
  chmod 644 "$state/next"
  mv -f "$state/next" "$state/status.json"
}

pull_image() {
  local image=$1 started=$2
  log_line "Pulling signed container image"
  status installing "$version" downloading 0 "Downloading image layers" "$started"
  timeout 15m docker pull "$image" 2>&1 | {
    declare -A layer=()
    declare -A cached=()
    local last_pct=-1 last_done=-1 max_pct=0 active_total=0 done_count=0 cached_count=0 total_layers=0 sum=0 pct=0 id rest score line detail logged
    while IFS= read -r line; do
      line=${line%$'\r'}
      printf '%s\n' "$line"
      if [[ $line =~ ^Digest:\ (sha256:[0-9a-f]{64})$ ]]; then
        log_line "Digest: ${BASH_REMATCH[1]:0:19}..."
        status installing "$version" downloading "$max_pct" "${detail:-Downloading image layers}" "$started"
        continue
      fi
      if [[ $line =~ ^([0-9a-f]{6,64}):[[:space:]]+(.+)$ ]]; then
        id=${BASH_REMATCH[1]}
        rest=${BASH_REMATCH[2]}
        logged=0
        case "$rest" in
          "Already exists")
            if [[ -z ${cached[$id]+x} ]]; then
              cached[$id]=1
              log_line "$id: Already exists"
              logged=1
            fi
            ;;
          "Pull complete")
            score=100
            log_line "$id: Pull complete"
            logged=1
            ;;
          Extracting*) score=80 ;;
          "Download complete")
            score=60
            log_line "$id: Download complete"
            logged=1
            ;;
          "Verifying Checksum"*) score=50 ;;
          Downloading*) score=25 ;;
          "Pulling fs layer"*|Waiting*)
            if [[ -z ${layer[$id]+x} ]]; then
              log_line "$id: Pulling layer"
              logged=1
            fi
            score=${layer[$id]:-5}
            ;;
          *) continue ;;
        esac
        if [[ $rest != "Already exists" ]]; then
          if [[ -z ${layer[$id]+x} ]] || (( layer[$id] < score )); then
            layer[$id]=$score
          fi
        fi
        active_total=${#layer[@]}
        cached_count=${#cached[@]}
        total_layers=$(( active_total + cached_count ))
        done_count=0
        sum=0
        for id in "${!layer[@]}"; do
          sum=$(( sum + layer[$id] ))
          if (( layer[$id] == 100 )); then
            done_count=$(( done_count + 1 ))
          fi
        done
        if (( active_total > 0 )); then
          pct=$(( sum / active_total ))
          if (( pct < max_pct )); then
            pct=$max_pct
          else
            max_pct=$pct
          fi
          detail="$(( cached_count + done_count )) of $total_layers layers"
        else
          pct=$max_pct
          detail="$cached_count of $total_layers layers cached"
        fi
        if (( logged == 1 || pct != last_pct || (cached_count + done_count) != last_done )); then
          last_pct=$pct
          last_done=$(( cached_count + done_count ))
          status installing "$version" downloading "$pct" "$detail" "$started"
        fi
      fi
    done
  }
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
  log_line "Verified signed digest ${digest:0:19}..."
  image=ghcr.io/tantalarapp/tantalar@$digest
  pull_image "$image" "$started"
  log_line "Checking image version label and Compose configuration"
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
  log_line "Stopping Tantalar and backing up SQLite database"
  status installing "$version" backing_up 80 "Stopping Tantalar and backing up database" "$started"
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
  log_line "Database backup verified"
  log_line "Starting Tantalar $version"
  status installing "$version" restarting 90 "Starting new version" "$started"
  touch "$backup/switched"
  chmod --reference=compose.yaml "$backup/new"
  mv "$backup/new" compose.yaml
  "${compose[@]}" up -d --no-deps --no-build --pull never --wait --wait-timeout 360 tantalar
  "${compose[@]}" exec -T tantalar sh -c 'curl -fsS --retry 5 --retry-connrefused --max-time 10 "http://127.0.0.1:${TANTALAR_PORT:-8790}/readyz"' |
    jq -e --arg version "$version" '.ok and .version.version == $version' >/dev/null
  trap - EXIT
  log_line "Tantalar $version is ready"
}

rm -f "$state/log.txt" "$state/log.next"
status idle ""
while true; do
  touch "$state/status.json"
  IFS= read -r -t 5 -n 101 -u 8 version || continue
  [[ $version =~ ^[0-9][0-9a-zA-Z.+-]{0,99}$ ]] || continue
  started=$(date -u +%FT%T.%3NZ)
  : > "$state/log.txt"
  log_line "Starting update to $version"
  log_line "Verifying signed release"
  status installing "$version" verifying 5 "Verifying signed release" "$started"
  # Run with errexit in a separate process. A failed operation must stop the switch.
  set +e
  ( set -e; update "$@" ) 8>&- </dev/null
  result=$?
  set -e
  if (( result == 0 )); then
    status installed "$version"
  elif (( result == 42 )); then
    log_line "Update stopped during recovery; check host service log"
    status recovery "$version"
    exit 42
  else
    log_line "Update failed; check host service log"
    status failed "$version"
  fi
done
