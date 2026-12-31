#!/bin/sh
# Tantalar container entrypoint.
#   tantalar-entrypoint server  — run the server (default CMD)
#   tantalar-entrypoint backup [file] — snapshot the configured SQLite database
#                                       (default: <database folder>/backups)
#   tantalar-entrypoint restore <file> — restore a backup made with `backup`;
#                                       the replaced database is kept as
#                                       <name>.pre-restore-<stamp>
# Backup and restore read database.sqlite.path from the config file, the
# same way as the server (scripts/container-storage.mjs). They refuse
# PostgreSQL installs.
#
# Storage safety (scripts/container-storage.mjs server-check):
#   the server does not start when the config file cannot be read, when the
#   database folder does not exist, when it would create a new, empty database
#   while a database or an orphan WAL or journal file exists in
#   TANTALAR_DATA_DIR, /data or the database folder, or when PUID:PGID cannot
#   read and write the database and its folder.
#   TANTALAR_ALLOW_NEW_DATABASE=1 — start an empty database on purpose
#   TANTALAR_REQUIRE_MOUNTS=1     — a new database must be on a mounted volume
#                                   that is not in memory or an Unraid user share
#   TANTALAR_DOWNLOADS_DIR        — download folder for a new starter config;
#                                   never inside the database folder. The
#                                   entrypoint does not create it.
#   TANTALAR_DB_HOST_PATH         — host folder of the database volume; must be
#                                   absolute and not /mnt/user (Unraid)
#
# Optional identity (Unraid and similar hosts):
#   PUID / PGID — numeric user and group that own TANTALAR_DATA_DIR and the
#                 config folder and run the server. Unset PUID keeps the root behaviour.
#   UMASK       — octal file-creation mask, for example 002.
#
# Optional Jellyfin-compatible listener (written into a new starter config):
#   TANTALAR_JELLYFIN=1     — enable it
#   TANTALAR_JELLYFIN_PORT  — its port, default 8096
# Optional Emby-compatible listener (written into a new starter config):
#   TANTALAR_EMBY=1         — enable it
#   TANTALAR_EMBY_PORT      — its port, default 8097
set -eu

CONFIG="${TANTALAR_CONFIG_FILE:-/config/tantalar.yaml}"
PORT="${TANTALAR_PORT:-8790}"
JELLYFIN_PORT="${TANTALAR_JELLYFIN_PORT:-8096}"
EMBY_PORT="${TANTALAR_EMBY_PORT:-8097}"
DATA_DIR="${TANTALAR_DATA_DIR:-/data}"
CONFIG_DIR="$(dirname "$CONFIG")"

fail() {
  echo "tantalar-entrypoint: $*" >&2
  exit 1
}

# Read server.port from the active YAML config so the health check and port
# mismatch warning follow the port Tantalar actually listens on.
configured_port() {
  if [ -r "$CONFIG" ]; then
    cfg_port="$(awk '
      /^server:[[:space:]]*\{/ {
        if (match($0, /port[[:space:]]*:[[:space:]]*["'\'']?[0-9]+["'\'']?/)) {
          v = substr($0, RSTART, RLENGTH)
          sub(/^port[[:space:]]*:[[:space:]]*["'\'']?/, "", v)
          sub(/["'\'']?$/, "", v)
          print v
          exit
        }
      }
      /^server:[[:space:]]*(#.*)?$/ { in_server = 1; next }
      in_server && /^[^[:space:]#]/ { in_server = 0 }
      in_server && /^[[:space:]]+port:[[:space:]]*/ {
        v = $0
        sub(/^[[:space:]]+port:[[:space:]]*["'\'']?/, "", v)
        sub(/["'\'']?[[:space:]]*(#.*)?$/, "", v)
        if (v ~ /^[0-9]+$/) { print v; exit }
      }
    ' "$CONFIG")"
    case "$cfg_port" in
      ''|*[!0-9]*) ;;
      *)
        if [ "${#cfg_port}" -le 5 ] && [ "$cfg_port" -ge 1 ] && [ "$cfg_port" -le 65535 ]; then
          printf '%s\n' "$cfg_port"
          return 0
        fi
        ;;
    esac
  fi
  printf '%s\n' "$PORT"
}

# Fast path for container HEALTHCHECK: avoid touching data mounts or user checks.
if [ "${1:-server}" = "healthcheck" ]; then
  HEALTH_PORT="$(configured_port)"
  exec curl -fsS "http://127.0.0.1:${HEALTH_PORT}/healthz"
fi

# Validate identity settings before any change to the filesystem.
numeric_id() {
  case "$2" in
    ''|*[!0-9]*) fail "$1 must be a numeric ID, got '$2'." ;;
  esac
  [ "${#2}" -le 10 ] && [ "$2" -le 4294967294 ] || fail "$1 is out of range: '$2'."
}
if [ -n "${PUID:-}" ]; then
  numeric_id PUID "$PUID"
  [ -n "${PGID:-}" ] || fail "PGID is required when PUID is set."
  numeric_id PGID "$PGID"
  [ "$(id -u)" = "0" ] || fail "PUID/PGID need the container to start as root; remove the Docker 'user' setting."
  command -v setpriv >/dev/null 2>&1 || fail "setpriv (util-linux) is required for PUID/PGID."
elif [ -n "${PGID:-}" ]; then
  fail "PGID is set without PUID; set both or neither."
fi
port_number() {
  case "$2" in
    ''|*[!0-9]*) fail "$1 must be a port number, got '$2'." ;;
  esac
  [ "${#2}" -le 5 ] && [ "$2" -ge 1 ] && [ "$2" -le 65535 ] || fail "$1 is out of range: '$2'."
}
port_number TANTALAR_PORT "$PORT"
port_number TANTALAR_JELLYFIN_PORT "$JELLYFIN_PORT"
port_number TANTALAR_EMBY_PORT "$EMBY_PORT"
if [ -n "${UMASK:-}" ]; then
  case "$UMASK" in
    [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) umask "$UMASK" ;;
    *) fail "UMASK must be 3 or 4 octal digits, for example 002; got '$UMASK'." ;;
  esac
fi

mkdir -p "$DATA_DIR" "$CONFIG_DIR"

# A tree that ownership changes must never touch: /media and system paths.
protected_root() {
  case "$1" in
    /|/media|/media/*|/mnt|/mnt/*|/app|/app/*|/bin|/bin/*|/sbin|/sbin/*|/lib|/lib/*|/lib64|/usr|/usr/*|/etc|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/run|/root|/home|/var|/tmp|/opt) return 0 ;;
  esac
  return 1
}

# Give PUID:PGID ownership of a Tantalar-owned tree. Never touches /media or
# system paths, and never descends into other mounts (media bind mounts).
own_tree() {
  [ -n "${PUID:-}" ] || return 0
  root="$(realpath "$1")"
  if protected_root "$root"; then
    fail "refusing to change ownership of $root; use a dedicated directory for TANTALAR_DATA_DIR and TANTALAR_CONFIG_FILE."
  fi
  set --
  # One pattern per line; IFS is newline only and globbing is off, so
  # spaces and glob characters in mount points stay literal.
  saved_ifs="$IFS"
  IFS='
'
  set -f
  for pattern in $(mount_prune_patterns "$root" /proc/self/mountinfo); do
    set -- "$@" -path "$pattern" -prune -o
  done
  set +f
  IFS="$saved_ifs"
  find "$root" -xdev "$@" \( ! -user "$PUID" -o ! -group "$PGID" \) -exec chown -h "$PUID:$PGID" {} +
}

# Print a `find -path` pattern for each mount point below $1, read from the
# mountinfo file $2. Mountinfo escapes space, tab, newline and backslash as
# octal (\040, \011, \012, \134); they are decoded first. Then the glob
# characters [ ] * ? and \ are escaped so the pattern matches only that
# path. A newline in a mount point becomes `?`, which still matches it.
mount_prune_patterns() {
  [ -r "$2" ] || return 0
  MOUNT_ROOT="$1" awk '
    function decode(s,    out, i, code) {
      out = ""
      while ((i = index(s, "\\")) > 0) {
        code = substr(s, i + 1, 3)
        if (code == "040") { out = out substr(s, 1, i - 1) " "; s = substr(s, i + 4) }
        else if (code == "011") { out = out substr(s, 1, i - 1) "\t"; s = substr(s, i + 4) }
        else if (code == "012") { out = out substr(s, 1, i - 1) "\n"; s = substr(s, i + 4) }
        else if (code == "134") { out = out substr(s, 1, i - 1) "\\"; s = substr(s, i + 4) }
        else { out = out substr(s, 1, i); s = substr(s, i + 1) }
      }
      return out s
    }
    function glob_escape(s,    out, i, c) {
      out = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\n") out = out "?"
        else if (c == "[" || c == "]" || c == "*" || c == "?" || c == "\\") out = out "\\" c
        else out = out c
      }
      return out
    }
    {
      mount = decode($5)
      if (index(mount, ENVIRON["MOUNT_ROOT"] "/") == 1) print glob_escape(mount)
    }' "$2"
}

# A graphics card that the container gets (docker/compose.gpu.yml) belongs to a group of the host, for example
# "render". Without that group the application user cannot open the card. Never give the root group.
GROUPS_OPTION="--clear-groups"
if [ -c /dev/dri/renderD128 ]; then
  CARD_GID="$(stat -c %g /dev/dri/renderD128)"
  [ "$CARD_GID" = "0" ] || GROUPS_OPTION="--groups=$CARD_GID"
fi

# Run a command as PUID:PGID when set, otherwise as the current user.
as_app() {
  if [ -n "${PUID:-}" ]; then
    exec setpriv --reuid="$PUID" --regid="$PGID" "$GROUPS_OPTION" --no-new-privs ${APP_CAPS:-} "$@"
  fi
  exec "$@"
}
run_as_app() ( as_app "$@" )

# Single-quoted YAML scalar; refuses line breaks.
yaml_quote() {
  case "$1" in
    *'
'*) fail "path contains a line break: $1" ;;
  esac
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"
}

STORAGE="node scripts/container-storage.mjs"

# Durability decision: the host config layer is a STARTER file.
# It is written only when absent so operator edits survive container
# restarts. Set TANTALAR_RESET_CONFIG=1 to regenerate it deliberately.
write_config() {
  [ -f "$CONFIG" ] && [ "${TANTALAR_RESET_CONFIG:-0}" != "1" ] && return 0
  # Host config layer: bind all interfaces; dialect from TANTALAR_DB_DIALECT
  # ("sqlite" default | "postgres" with TANTALAR_SECRET_DATABASE_POSTGRES_URL).
  # Container installs start without the development fixture modules; real
  # indexers and download clients are configured in Acquisition setup.
  DIALECT="${TANTALAR_DB_DIALECT:-sqlite}"
  DOWNLOADS="${TANTALAR_DOWNLOADS_DIR:-}"
  case "$DOWNLOADS" in
    ''|/*) ;;
    *) fail "TANTALAR_DOWNLOADS_DIR must be an absolute container path, got '$DOWNLOADS'." ;;
  esac
  {
    echo "server:"
    echo "  host: 0.0.0.0"
    echo "  port: $PORT"
    echo "database:"
    echo "  dialect: $DIALECT"
    if [ "$DIALECT" = "sqlite" ]; then
      echo "  sqlite:"
      echo "    path: $(yaml_quote "$DATA_DIR/tantalar.db")"
    fi
    if [ "${TANTALAR_JELLYFIN:-0}" = "1" ]; then
      echo "jellyfin:"
      echo "  enabled: true"
      echo "  port: $JELLYFIN_PORT"
    fi
    if [ "${TANTALAR_EMBY:-0}" = "1" ]; then
      echo "emby:"
      echo "  enabled: true"
      echo "  port: $EMBY_PORT"
    fi
    echo "plugins:"
    echo "  set:"
    for fixture in fixture-indexer fixture-tracker fixture-download-client; do
      echo "    dev.tantalar.plugin.$fixture:"
      echo "      enabled: false"
    done
    if [ -n "$DOWNLOADS" ]; then
      # Downloads stay on the media share, away from the database folder.
      echo "    dev.tantalar.plugin.usenet-native:"
      echo "      config:"
      echo "        downloadRoots: [$(yaml_quote "$DOWNLOADS/usenet")]"
      echo "    dev.tantalar.plugin.torrent-native:"
      echo "      config:"
      echo "        downloadRoots: [$(yaml_quote "$DOWNLOADS/torrent")]"
    fi
    echo "  requiredCapabilities:"
    echo "    - dev.tantalar.capability.importer"
    echo "    - dev.tantalar.capability.metadata-provider"
  } > "$CONFIG"
}

start_server() {
  # External GPL tools are installed by the operator's runtime, not distributed in the core image (ADR-0016).
  if [ "${TANTALAR_INSTALL_VPN_TOOLS:-0}" = "1" ]; then
    if ! command -v wg >/dev/null 2>&1 || ! command -v ip >/dev/null 2>&1 || ! command -v nft >/dev/null 2>&1 || ! command -v setpriv >/dev/null 2>&1; then
      echo "Installing download-only VPN runtime tools..."
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends wireguard-tools iproute2 nftables util-linux
      rm -rf /var/lib/apt/lists/*
    fi
  fi
  write_config
  if [ -n "${TANTALAR_PORT:-}" ]; then
    ACTIVE_PORT="$(configured_port)"
    if [ "$ACTIVE_PORT" != "$PORT" ]; then
      echo "tantalar-entrypoint: WARNING: TANTALAR_PORT=$PORT is ignored because $CONFIG sets server.port=$ACTIVE_PORT. Edit server.port in $CONFIG (or set TANTALAR_RESET_CONFIG=1) to change the listen port." >&2
    fi
  fi
  # Refuse an unreadable config, an accidental empty database or an unsafe
  # database volume before any ownership change.
  # Runs as root so that it can see every existing database.
  $STORAGE server-check
  # Ownership changes only the data and config roots. A database folder
  # elsewhere must already be writable: the access check names the fix.
  own_tree "$DATA_DIR"
  own_tree "$CONFIG_DIR"
  run_as_app $STORAGE access-check
  if [ "${TANTALAR_INSTALL_USENET_TOOLS:-1}" = "1" ]; then
    # 7-Zip and PAR2, downloaded one time. A download with a wrong checksum stops
    # the start; a network failure does not. Tools that are already on PATH win.
    run_as_app node packaging/tools.mjs "$DATA_DIR/tools" 7zip par2
    export PATH="$PATH:$DATA_DIR/tools"
  fi
  if [ -n "${PUID:-}" ] && [ "${TANTALAR_INSTALL_VPN_TOOLS:-0}" = "1" ]; then
    # The VPN controller creates namespaces and their DNS files as PUID.
    # Its download children drop every capability (apps/server/src/download-vpn.ts).
    mkdir -p /run/netns /etc/netns
    chown "$PUID:$PGID" /run/netns /etc/netns
    chmod 0755 /run/netns /etc/netns
    # Keep only NET_ADMIN, SYS_ADMIN and SETPCAP (download children need SETPCAP
    # to clear their bounding set). Raise only those the container grants, so a
    # missing cap_add still starts the server and the VPN runtime check reports it.
    bounding="0x$(awk '/^CapBnd:/ { print $2 }' /proc/self/status)"
    caps=""
    for cap in net_admin:12 sys_admin:21 setpcap:8; do
      if [ $(( (bounding >> ${cap#*:}) & 1 )) -eq 1 ]; then caps="$caps,+${cap%:*}"; fi
    done
    [ -z "$caps" ] || APP_CAPS="--inh-caps=${caps#,} --ambient-caps=${caps#,}"
  fi
  as_app node apps/server/dist/main.js
}

case "${1:-server}" in
  server)
    start_server
    ;;
  backup)
    own_tree "$DATA_DIR"
    run_as_app $STORAGE backup "${2:-}"
    ;;
  restore)
    [ -n "${2:-}" ] || fail "usage: tantalar-entrypoint restore <backup-file>"
    own_tree "$DATA_DIR"
    run_as_app $STORAGE restore "$2"
    ;;
  *)
    start_server
    ;;
esac
