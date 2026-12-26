#!/bin/sh
# Install or update Tantalar on Linux and macOS.
#
#   curl -fsSL https://tantalar.app/install.sh | sh
#
# Linux: a normal user gets a private install in ~/.local/share/tantalar and
# needs no password. Root gets a system service with its own "tantalar" user in
# /opt/tantalar and /var/lib/tantalar. Both start with the computer.
# macOS: Tantalar.app in the Applications folder.
#
# Run the same command again to update. Other options:
#   curl -fsSL https://tantalar.app/install.sh | sh -s -- --uninstall
#   curl -fsSL https://tantalar.app/install.sh | sh -s -- --uninstall --delete-data
# The first one keeps your settings, database and downloads.
#
# The update button on Linux also uses this script, with "--from <folder>": the
# folder has the checked and unpacked new package in app/. An installed version
# starts the script of a newer one, so this option must stay as it is.
set -eu

say() { printf '%s\n' "$*"; }
fail() { printf '\nTantalar: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# The shell reads all functions before it runs main, so an interrupted
# download of this script does nothing.
main() {
  umask 022
  source="${TANTALAR_DOWNLOAD_URL:-https://github.com/tantalarapp/tantalar/releases/latest/download}"
  uninstall='' delete_data='' from='' stopped=''
  while [ "$#" -gt 0 ]; do
    option="$1"
    shift
    case "$option" in
      --uninstall) uninstall=yes ;;
      --delete-data) delete_data=yes ;;
      --from) from="${1:?--from needs a folder}"; shift ;;
      *) fail "unknown option $option. Use --uninstall, or --uninstall --delete-data." ;;
    esac
  done
  [ -z "$delete_data" ] || [ -n "$uninstall" ] || fail "--delete-data works only together with --uninstall."
  case "$(uname -s)" in
    Darwin) [ -z "$from" ] || fail "--from works only on Linux."; mac_data="$HOME/Library/Application Support/Tantalar"; if [ -n "$uninstall" ]; then uninstall_mac; else install_mac; fi ;;
    Linux) settle_linux; if [ -n "$uninstall" ]; then uninstall_linux; else install_linux; fi ;;
    *) fail "this script supports Linux and macOS. For other systems see https://tantalar.app/install/" ;;
  esac
}

# get <url> [file]
get() {
  if have curl; then
    if [ -z "${2:-}" ]; then curl -fsSL --max-time 5 "$1"
    elif [ -t 2 ]; then curl -fL --progress-bar --proto-redir =https --retry 3 -o "$2" "$1"
    else curl -fsSL --proto-redir =https --retry 3 -o "$2" "$1"; fi
  elif [ -z "${2:-}" ]; then wget -q -T 5 -O - "$1"
  else wget -q -O "$2" "$1"; fi
}

# fetch <asset>: download a release file into $work and check it.
fetch() {
  say "Downloading Tantalar"
  if ! get "$source/$1" "$work/$1" || ! get "$source/SHA256SUMS" "$work/SHA256SUMS"; then
    fail "the download failed. Check your internet connection and try again. Address: $source/$1"
  fi
  grep "[ *]$1\$" "$work/SHA256SUMS" > "$work/expected" || fail "the release has no checksum for $1."
  if have sha256sum; then (cd "$work" && sha256sum -c expected >/dev/null 2>&1)
  else (cd "$work" && shasum -a 256 -c expected >/dev/null 2>&1); fi \
    || fail "the download is damaged. Nothing was changed. Try again in a few minutes."
}

# work_in <folder>: a temporary folder on the same disk as the install.
work_in() {
  mkdir -p "$1" || fail "cannot write to $1."
  work="$(mktemp -d "$1/.tantalar-install.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM
}

# ---- Linux ----

# An error or a stop between the stop of the old version and the start of the
# new one must not leave a computer without Tantalar.
undo_linux() {
  # systemd sends its stop signal more than one time. This must still finish.
  trap '' HUP INT TERM
  [ -n "$stopped" ] || return 0
  [ -d "$app" ] || mv "$app.old" "$app"
  if have_services; then service start --no-block tantalar || true; fi
}

settle_linux() {
  if [ "$(id -u)" = 0 ]; then
    app=/opt/tantalar home=/var/lib/tantalar units=/etc/systemd/system
  else
    home="${XDG_DATA_HOME:-$HOME/.local/share}/tantalar" app="$home/app"
    units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    [ ! -f /etc/systemd/system/tantalar.service ] || fail "this computer already has Tantalar for all users. Run the command as root, for example with \"sudo sh\"."
    # A login with "su" or a script does not always set this.
    XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    export XDG_RUNTIME_DIR
  fi
  export TANTALAR_HOME="$home"
}

# The system service manager for root, and the user's own one for a normal user.
service() { if [ "$(id -u)" = 0 ]; then systemctl "$@"; else systemctl --user "$@"; fi; }
have_services() { [ -d /run/systemd/system ] && service show-environment >/dev/null 2>&1; }
as_tantalar() { if [ "$(id -u)" = 0 ]; then runuser -u tantalar -- "$@"; else "$@"; fi; }

install_linux() {
  case "$(uname -m)" in
    x86_64|amd64) asset=tantalar-linux-x64.tar.gz ;;
    aarch64|arm64) asset=tantalar-linux-arm64.tar.gz ;;
    *) fail "this computer has a $(uname -m) processor. Tantalar needs a 64-bit Intel, AMD or ARM processor." ;;
  esac
  [ "$(getconf LONG_BIT 2>/dev/null || echo 64)" = 64 ] || fail "this is a 32-bit Linux system. Tantalar needs a 64-bit one."
  libc="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)" # "glibc 2.36"
  libc="${libc#glibc 2.}"
  [ "${libc%%[!0-9]*}" -ge 34 ] 2>/dev/null || fail "Tantalar needs Ubuntu 22.04, Debian 12, Fedora 35, or a later version. On this Linux system, use Docker: https://tantalar.app/install/"
  have curl || have wget || fail "install curl first, then run this command again."
  have tar || fail "install tar first, then run this command again."
  need_xz
  # A person who runs this command replaces an update that the button started.
  if [ -z "$from" ]; then
    if have_services; then service stop tantalar-update.service 2>/dev/null || true; fi
    rm -rf "$(dirname "$app")/.tantalar-update"
  fi

  first_install=''
  if [ ! -d "$app" ]; then
    first_install=yes
    ! get "http://127.0.0.1:8790/healthz" >/dev/null 2>&1 || fail "Tantalar already runs on this computer, probably in Docker. Stop it first, or keep it and update it there."
  fi
  if [ -n "$from" ]; then
    work="$from"
  else
    work_in "$(dirname "$app")"
    fetch "$asset"
    mkdir "$work/app"
    tar -xzof "$work/$asset" -C "$work/app"
  fi
  trap 'undo_linux; rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM
  "$work/app/runtime/node" --version >/dev/null 2>&1 || fail "this computer cannot run the Tantalar package. Use Docker: https://tantalar.app/install/"

  if [ "$(id -u)" = 0 ]; then
    id tantalar >/dev/null 2>&1 || useradd --system --user-group --home-dir "$home" --shell /bin/false tantalar
    # Graphics cards convert video only for members of these groups.
    for group in video render; do
      if getent group "$group" >/dev/null; then usermod -aG "$group" tantalar; fi
    done
    mkdir -p "$home"
    chown tantalar: "$home"
    chmod 755 "$work"
  fi
  as_tantalar "$work/app/bin/tantalar" prepare
  # Another program of the user "tantalar" can change this text, and root uses
  # it below. So only addresses pass. A file, because that program could keep a
  # pipe open.
  as_tantalar "$work/app/bin/tantalar" address > "$work/addresses" || true
  addresses="$(grep -Ex 'http://[a-z0-9.]+:[0-9]+' "$work/addresses")" || fail "the settings file in $home/config has no usable port."
  port="${addresses##*:}"
  url="http://localhost:$port"
  if have_services; then
    # An update keeps the update button off when a person turned it off.
    button=yes
    if [ -f "$units/tantalar-update.path" ] && ! service is-enabled --quiet tantalar-update.path; then button=''; fi
    write_units
  fi

  if [ -z "$first_install" ]; then
    stopped=yes
    if have_services; then service stop tantalar 2>/dev/null || true; fi
    rm -rf "$app.old"
    mv "$app" "$app.old"
  fi
  mv "$work/app" "$app"
  if have restorecon; then restorecon -R "$app" 2>/dev/null || true; fi

  if ! have_services; then
    stopped=''
    rm -rf "$app.old"
    say ""
    say "Tantalar is installed, but this system cannot start it by itself. Start it with:"
    say "  TANTALAR_HOME=\"$home\" \"$app/bin/tantalar\""
    say "Then open $url"
    return
  fi
  service daemon-reload
  if [ -n "$button" ]; then
    { service enable --quiet tantalar-update.path && service restart tantalar-update.path; } || say "Note: the update button does not work here. This command still updates Tantalar."
  fi
  service enable --quiet tantalar
  service start tantalar
  stopped=''
  if [ "$(id -u)" != 0 ] && ! loginctl enable-linger 2>/dev/null; then
    say "Note: Tantalar stops when you log out. To keep it on: sudo loginctl enable-linger $(id -un)"
  fi
  say "Starting Tantalar"
  tries=0
  until get "$url/healthz" >/dev/null 2>&1; do
    tries=$((tries + 1))
    if [ "$tries" -ge 120 ] || [ "$(service show --property NRestarts --value tantalar 2>/dev/null || echo 0)" -ge 3 ]; then
      service status tantalar --no-pager --lines 15 >&2 || true
      [ ! -d "$app.old" ] || go_back
      fail "Tantalar did not start. Its log shows why. Your data is in $home."
    fi
    sleep 1
  done
  rm -rf "$app.old"

  say ""
  say "Tantalar is running. Open this address in your browser:"
  say "$addresses" | sed 's/^/  /'
  if [ "$(say "$addresses" | wc -l)" -eq 1 ]; then
    say ""
    say "Only this computer can open it. From another computer, connect first:"
    say "  ssh -L $port:localhost:$port $(id -un)@$(hostname)"
  fi
  if [ "$(id -u)" = 0 ]; then
    say ""
    say "Tantalar runs as the user \"tantalar\". That user must be able to read your media folders."
  elif [ -z "$from" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && have xdg-open; then
    xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

# The old version and its database are still there when the new one does not
# start. Root must not write in the folder of the user "tantalar", so that user
# copies the database.
go_back() {
  if [ "$(id -u)" = 0 ]; then ctl=systemctl shell='runuser -u tantalar -- sh'; else ctl='systemctl --user' shell=sh; fi
  old="$(sed -n 's/^ *"version": "\([^"]*\)".*/\1/p' "$app.old/package.json" | head -n 1)"
  cat >&2 <<TEXT

To go back to Tantalar $old:
  $ctl stop tantalar
  rm -rf "$app" && mv "$app.old" "$app"
If $home/before-update/version contains $old, the new version already used the
database. Then put back the copy:
  $shell -c 'cd "$home/data" && rm -f tantalar.db tantalar.db-* && cp ../before-update/tantalar.db* .'
Then start the old version:
  $ctl start tantalar
TEXT
}

# The media tools arrive as .tar.xz files. Most systems can open them already.
need_xz() {
  ! have xz || return 0
  if [ "$(id -u)" = 0 ]; then
    say "Installing xz"
    if have apt-get; then { apt-get install -y -q xz-utils || { apt-get update -q && apt-get install -y -q xz-utils; }; } >/dev/null 2>&1
    elif have dnf; then dnf install -y -q xz >/dev/null 2>&1
    elif have yum; then yum install -y -q xz >/dev/null 2>&1
    elif have zypper; then zypper -q install -y xz >/dev/null 2>&1
    elif have pacman; then pacman -Sy --noconfirm xz >/dev/null 2>&1
    fi || true
    ! have xz || return 0
  fi
  fail "install the xz package first (Debian and Ubuntu: xz-utils), then run this command again."
}

# write <file>: a full disk must not leave half a file.
write() { cat > "$1.new" && mv "$1.new" "$1"; }

write_units() {
  mkdir -p "$units"
  if [ "$(id -u)" = 0 ]; then
    who='User=tantalar' target=multi-user.target folders=''
    after='Wants=network-online.target
After=network-online.target'
  else
    who='' target=default.target after=''
    folders="Environment=\"XDG_DATA_HOME=$(dirname "$home")\" \"XDG_CONFIG_HOME=$(dirname "$(dirname "$units")")\""
  fi
  write "$units/tantalar.service" <<UNIT
# Written by https://tantalar.app/install.sh. An update replaces this file.
# To change something, use: systemctl edit tantalar
[Unit]
Description=Tantalar media server
$after

[Service]
$who
Environment="TANTALAR_HOME=$home"
Environment="TANTALAR_UPDATE_STATUS=%t/tantalar-update/status.json"
ExecStart="$app/bin/tantalar"
Restart=on-failure
RestartSec=5
TimeoutStopSec=60
NoNewPrivileges=true

[Install]
WantedBy=$target
UNIT
  # The update button. The server writes the request file, and this starts the
  # helper. For root, see the security rules at the top of packaging/update.mjs.
  write "$units/tantalar-update.path" <<UNIT
# Written by https://tantalar.app/install.sh. An update replaces this file.
# To turn the update button off: systemctl disable --now tantalar-update.path
[Unit]
Description=Tantalar update button

[Path]
PathChanged=$home/updates/request

[Install]
WantedBy=$target
UNIT
  write "$units/tantalar-update.service" <<UNIT
# Written by https://tantalar.app/install.sh. An update replaces this file.
[Unit]
Description=Tantalar update
StartLimitIntervalSec=0

[Service]
Type=oneshot
$folders
ExecStart="$app/runtime/node" "$app/packaging/update.mjs" "$home/updates/request"
RuntimeDirectory=tantalar-update
RuntimeDirectoryPreserve=yes
TimeoutStartSec=6h
NoNewPrivileges=true
UNIT
}

uninstall_linux() {
  if have_services; then
    # First the update button, so that no update installs Tantalar again.
    if [ -f "$units/tantalar-update.path" ]; then
      service disable --quiet --now tantalar-update.path || true
      service stop tantalar-update.service || true
    fi
    if [ -f "$units/tantalar.service" ]; then service disable --quiet --now tantalar || true; fi
  fi
  rm -f "$units/tantalar.service" "$units/tantalar-update.path" "$units/tantalar-update.service"
  if have_services; then service daemon-reload; fi
  rm -rf "$app" "$app.old" "$(dirname "$app")/.tantalar-update" "$home/tools"
  if [ "$(id -u)" = 0 ]; then rm -rf /run/tantalar-update; else rm -rf "$XDG_RUNTIME_DIR/tantalar-update"; fi
  if [ -n "$delete_data" ]; then
    rm -rf "$home"
    if [ "$(id -u)" = 0 ] && id tantalar >/dev/null 2>&1; then userdel tantalar; fi
    say "Tantalar and its data are removed. Your media folders are unchanged."
  else
    say "Tantalar is removed. Your settings, database and downloads are still in $home"
  fi
}

# ---- macOS ----

# The server stops by itself when the app is gone. Wait for it, because it
# finishes its database work first.
quit_mac() {
  pkill -x Tantalar 2>/dev/null || return 0
  tries=0
  while pgrep -f 'Tantalar.app/Contents/Resources/.*/launch.mjs' >/dev/null && [ "$tries" -lt 60 ]; do
    tries=$((tries + 1))
    sleep 1
  done
  pkill -9 -f 'Tantalar.app/Contents/Resources/.*/launch.mjs' || true
}

install_mac() {
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 11 ] || fail "Tantalar needs macOS 11 or later."
  folder=/Applications
  [ -w "$folder" ] || folder="$HOME/Applications"
  work_in "$folder"
  fetch Tantalar-mac.dmg
  mkdir "$work/disk"
  hdiutil attach -quiet -nobrowse -readonly -mountpoint "$work/disk" "$work/Tantalar-mac.dmg"
  trap 'hdiutil detach -quiet -force "$work/disk" 2>/dev/null || true; rm -rf "$work"' EXIT
  ditto "$work/disk/Tantalar.app" "$work/Tantalar.app"
  quit_mac
  rm -rf "$folder/Tantalar.app"
  mv "$work/Tantalar.app" "$folder/Tantalar.app"
  open "$folder/Tantalar.app"
  say ""
  say "Tantalar is installed in $folder and opens now. Look for its icon in the menu bar."
}

uninstall_mac() {
  quit_mac
  rm -rf /Applications/Tantalar.app "$HOME/Applications/Tantalar.app" /Applications/.tantalar-update "$HOME/Applications/.tantalar-update" "$HOME/Library/LaunchAgents/Tantalar.plist" "$mac_data/tools"
  if [ -n "$delete_data" ]; then
    rm -rf "$mac_data"
    say "Tantalar and its data are removed. Your media folders are unchanged."
  else
    say "Tantalar is removed. Your settings, database and downloads are still in $mac_data"
  fi
}

main "$@"
