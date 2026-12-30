#!/bin/sh
# Install, update and remove Tantalar on this computer with the one-line
# installer. It changes the computer, so run it only on a throwaway machine.
#
#   packaging/test-install.sh <folder with the release files and SHA256SUMS>
set -eu
[ "${CI:-}" = true ] || { echo "Set CI=true to confirm that this is a throwaway machine." >&2; exit 2; }
files="$(cd "$1" && pwd)"
here="$(cd "$(dirname "$0")" && pwd)"
url=http://localhost:8790
if [ "$(uname -s)" = Darwin ]; then home="$HOME/Library/Application Support/Tantalar"
elif [ "$(id -u)" = 0 ]; then home=/var/lib/tantalar
else home="$HOME/.local/share/tantalar"; fi

if command -v python3 >/dev/null; then python3 -m http.server --bind 127.0.0.1 --directory "$files" 8799 >/dev/null 2>&1 &
else "${NODE:-node}" -e 'require("http").createServer((q,r)=>require("fs").createReadStream(process.argv[1]+q.url).on("error",()=>r.writeHead(404).end()).pipe(r)).listen(8799,"127.0.0.1")' "$files" & fi
server=$!
trap 'kill $server' EXIT
sleep 2
from=http://127.0.0.1:8799
run() { TANTALAR_DOWNLOAD_URL="$from" sh -s -- "$@" < "$here/install.sh"; }
ready() { for _ in $(seq 90); do curl -fsS "$url/readyz" >/dev/null 2>&1 && return 0; sleep 1; done; echo "Tantalar is not ready" >&2; return 1; }
gone() { for _ in $(seq 60); do curl -fsS "$url/healthz" >/dev/null 2>&1 || return 0; sleep 1; done; echo "Tantalar still runs" >&2; return 1; }

echo "== first install"
run
ready
curl -fsS "$url" | grep -q "<title>Tantalar"
curl -fsS -H 'content-type: application/json' -d '{"username":"test-admin","password":"install-test-only"}' "$url/api/v1/bootstrap/admin" >/dev/null

echo "== damaged download changes nothing"
mkdir "$files/damaged"
for name in "$files"/tantalar-linux-*.tar.gz "$files"/Tantalar-mac.dmg; do [ ! -f "$name" ] || echo damaged > "$files/damaged/$(basename "$name")"; done
cp "$files/SHA256SUMS" "$files/damaged/"
if (from=http://127.0.0.1:8799/damaged; run); then echo "A damaged download was accepted" >&2; exit 1; fi
rm -r "$files/damaged"
ready

echo "== update"
echo 0.0.0 > "$home/installed-version"
run
ready
[ "$(cat "$home/before-update/version")" = 0.0.0 ]
curl -fsS "$url/api/v1/bootstrap/status" | grep -q '"required":false'

echo "== remove, keep the data"
run --uninstall
gone
[ -f "$home/data/tantalar.db" ]

echo "== install again with the kept data"
run
ready
curl -fsS "$url/api/v1/bootstrap/status" | grep -q '"required":false'

echo "== update button"
# Two test packages that trust a test key: this version, and a newer one.
test="$(mktemp -d "$files/button.XXXXXX")"
mkdir "$test/old" "$test/new"
new_version=999.0.0
if [ "$(uname -s)" = Darwin ]; then
  asset=Tantalar-mac.dmg server_folder=Tantalar.app/Contents/Resources/server
  NODE="${NODE:-node}"
  for one in old new; do
    mkdir "$test/disk" "$test/$one/app"
    hdiutil attach -quiet -nobrowse -readonly -mountpoint "$test/disk" "$files/$asset"
    ditto "$test/disk/Tantalar.app" "$test/$one/app/Tantalar.app"
    hdiutil detach -quiet "$test/disk"
    rmdir "$test/disk"
  done
else
  case "$(uname -m)" in x86_64) asset=tantalar-linux-x64.tar.gz ;; *) asset=tantalar-linux-arm64.tar.gz ;; esac
  server_folder=.
  for one in old new; do mkdir "$test/$one/app"; tar -xzof "$files/$asset" -C "$test/$one/app"; done
  NODE="$test/old/app/runtime/node"
fi
old_version="$("$NODE" -p 'JSON.parse(fs.readFileSync(process.argv[1])).version' "$test/old/app/$server_folder/package.json")"
"$NODE" "$here/test-release.mjs" patch "$test/old/app/$server_folder" "$test/key"
"$NODE" "$here/test-release.mjs" patch "$test/new/app/$server_folder" "$test/key" "$new_version"
for one in old new; do
  if [ "$(uname -s)" = Darwin ]; then
    codesign --force --deep --sign - "$test/$one/app/Tantalar.app"
    # Throwaway test images skip the slow compression of the release DMG (ULMO).
    hdiutil create -quiet -volname Tantalar -srcfolder "$test/$one/app" -format UDRO "$test/$one/$asset"
    (cd "$test/$one" && shasum -a 256 "$asset" > SHA256SUMS)
  else
    tar -czf "$test/$one/$asset" -C "$test/$one/app" .
    (cd "$test/$one" && sha256sum "$asset" > SHA256SUMS)
  fi
done
mkdir "$test/damaged" "$test/wrong-key" "$test/older"
"$NODE" "$here/test-release.mjs" sign "$test/new" "$test/key" "$new_version"
cp "$test/new/$asset" "$test/new/update.json" "$test/damaged/"
printf x | dd of="$test/damaged/$asset" bs=1 seek=5000 conv=notrunc 2>/dev/null
cp "$test/new/$asset" "$test/wrong-key/"
"$NODE" "$here/test-release.mjs" sign "$test/wrong-key" "$test/other-key" "$new_version"
cp "$test/new/$asset" "$test/older/"
"$NODE" "$here/test-release.mjs" sign "$test/older" "$test/key" 0.0.0
rm -r "$test/old/app" "$test/new/app"

button() { curl -sS "$@" http://127.0.0.1:8798/; }
serve() { rm -f "$files/feed"; ln -s "$test/$1" "$files/feed"; }
expect() { # expect <text> <what>
  for _ in $(seq 180); do answer="$(button 2>/dev/null || true)"; case "$answer" in *"$1"*) return 0 ;; esac; sleep 1; done
  echo "$2: expected $1, got: $answer" >&2
  return 1
}
if [ "$(uname -s)" != Darwin ]; then
  if [ "$(id -u)" = 0 ]; then units=/etc/systemd/system ctl=systemctl; else units="$HOME/.config/systemd/user" ctl='systemctl --user'; export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi
  for unit in tantalar tantalar-update; do
    mkdir -p "$units/$unit.service.d"
    printf '[Service]\nEnvironment=TANTALAR_DOWNLOAD_URL=http://127.0.0.1:8799/feed\n' > "$units/$unit.service.d/test.conf"
  done
else
  launchctl setenv TANTALAR_DOWNLOAD_URL http://127.0.0.1:8799/feed
fi
# On a Mac, `open` gives the app the environment of the installer. So the installer must use the
# address that later serves the updates too.
serve old
from=http://127.0.0.1:8799/feed run
expect '"blocked":null' "The button does not work"
version_is() { expect "\"version\":\"$1\",\"blocked\"" "The wrong version runs"; }

echo "-- a damaged download, a wrong key and an older version change nothing"
serve damaged
button -X POST # The log shows why an update did not start.
echo
expect '"installed":false,"error":"The download is damaged' "A damaged download"
serve wrong-key
button -X POST | grep -q "does not come from Tantalar"
serve older
button -X POST | grep -q "is not newer"
if [ "$(uname -s)" != Darwin ]; then
  # The helper does not trust the server: ask it directly.
  refused() {
    serve "$1"
    touch "$home/updates/request"
    for _ in $(seq 30); do ! grep -q "$2" "$XDG_RUNTIME_DIR/tantalar-update/status.json" || return 0; sleep 1; done
    echo "The helper did not refuse: $1" >&2
    return 1
  }
  [ "$(id -u)" != 0 ] || XDG_RUNTIME_DIR=/run
  refused wrong-key "does not come from Tantalar"
  refused older "is the newest version"
  # For example "chown -R" on the data folder. systemd starts the helper then, and that is not a click.
  serve new
  touch -d 2020-01-01 "$home/updates/request"
  sleep 2
  for _ in $(seq 60); do [ "$($ctl show -p SubState --value tantalar-update.service)" != dead ] || break; sleep 1; done
fi
version_is "$old_version"

echo "-- a real update"
serve new
button -X POST | grep -q '"progress":{'
version_is "$new_version"
expect '"installed":true,"error":null' "The result"
ready
[ "$(cat "$home/before-update/version")" = "$old_version" ]
curl -fsS "$url/api/v1/bootstrap/status" | grep -q '"required":false'
if [ "$(uname -s)" = Darwin ]; then launchctl unsetenv TANTALAR_DOWNLOAD_URL
else
  for _ in $(seq 60); do $ctl is-active --quiet tantalar-update.service || break; sleep 1; done
  $ctl is-active --quiet tantalar-update.path
  rm -r "$units/tantalar.service.d" "$units/tantalar-update.service.d"
fi
rm -r "$files/feed" "$test"

echo "== remove everything"
run --uninstall --delete-data
gone
[ ! -e "$home" ]
echo "Install, update and removal work"
