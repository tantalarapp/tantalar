# Deploying Tantalar

Current release: **0.1.0 Alpha** (`0.1.0-alpha.20261231.1562`).

There are four ways to install. All of them run the same server and keep their data between updates.

## macOS and Windows

Download the app for [macOS](https://tantalar.app/download/mac) (macOS 11 or later, Apple and Intel) or [Windows](https://tantalar.app/download/windows) (64-bit). Or use one command:

```sh
curl -fsSL https://tantalar.app/install.sh | sh     # macOS
irm https://tantalar.app/install.ps1 | iex          # Windows PowerShell
```

Tantalar runs behind an icon in the menu bar or next to the clock. It opens in your browser at <http://localhost:8790>. The menu has **Open Tantalar**, **Start when I sign in**, **Open log** and **Quit Tantalar**. Neither install needs administrator rights.

## Linux

```sh
curl -fsSL https://tantalar.app/install.sh | sh
```

| | Normal user | Root (`curl … \| sudo sh`) |
|---|---|---|
| Program | `~/.local/share/tantalar/app` | `/opt/tantalar` |
| Settings and data | `~/.local/share/tantalar` | `/var/lib/tantalar` |
| Runs as | You | The user `tantalar`, which must be able to read your media folders |
| Service | `systemctl --user status tantalar` | `systemctl status tantalar` |

The package needs a 64-bit system with glibc 2.34 or later: Ubuntu 22.04, Debian 12, Fedora 35, or a later version. For an older system, or for Alpine and other musl systems, use Docker.

A computer with a public address accepts connections only from itself, because the first visitor creates the administrator account. Use `ssh -L 8790:localhost:8790 user@server`, create the account, then change `server.host` in the settings file if you want. Some cloud servers show only a private address to the system. There, keep port 8790 closed in the cloud firewall until you have the account.

## Files, updates and removal without Docker

| System | Folder |
|---|---|
| macOS | `~/Library/Application Support/Tantalar` |
| Windows | `%LOCALAPPDATA%\Tantalar Server` |
| Linux | See the table above |

`config/tantalar.yaml` has the settings and `data/` has the database.

### Update

Open **Control → System → Updates** as an administrator and press **Update now**. Tantalar downloads the new version, checks its signature, stops, replaces itself and starts again. Nothing installs without this click. You can also run the install command again, or install the new download by hand.

Before the first start of a new version, Tantalar copies the database to `before-update/`. It keeps one copy. **Update now** needs free disk space for the download, the new version and this copy. If something fails before the new version is in place, the old version continues and the page shows the reason.

The button does not work with PostgreSQL, because Tantalar does not copy that database. Make a backup, then use the install command. It also does not work on a Linux system without systemd, or when your user cannot change the folder of the app.

On Linux, the install command adds two systemd units:

| Unit | What it does |
|---|---|
| `tantalar-update.path` | Waits until the server asks for an update |
| `tantalar-update.service` | Reads the newest release, checks its signature, downloads it and starts its install script |

For an install as root, `tantalar-update.service` runs as root, and the server is only the user `tantalar`. The server can ask for an update, but it cannot choose what is installed: only a newer release with the signature of Tantalar installs. To see what an update did, use `journalctl -u tantalar-update`, with `--user` after `journalctl` for an install as a normal user. To turn the button off:

```sh
systemctl disable --now tantalar-update.path            # installed as root
systemctl --user disable --now tantalar-update.path     # installed as a normal user
```

It stays off after an update with the install command. To turn it on again, use `enable` in place of `disable`.

### Go back to the version before

A new version can change the database, and an older version cannot read it then. So go back with both: the old program and the copy of the database. You lose what changed after the update.

1. Stop Tantalar: **Quit Tantalar** in its menu, or `systemctl stop tantalar` on Linux, with `--user` for an install as a normal user.
2. Look in `before-update/version` in the folder from the table above. It must contain the version that you want. If it contains another one, the new version did not touch your database: skip step 3.
3. In the `data/` folder, delete `tantalar.db` and each file whose name starts with `tantalar.db-`. Copy all `tantalar.db` files from `before-update/` to `data/`. For an install as root, do this as the user `tantalar`: `sudo -u tantalar sh`.
4. Install the old version. Its downloads are on the [releases page](https://github.com/tantalarapp/tantalar/releases). On macOS and Windows, open the old download. On Linux, use the address of that release, with its version in place of `OLD-VERSION`. For an install as root, write `sudo` before `TANTALAR_DOWNLOAD_URL`.

   ```sh
   curl -fsSL https://tantalar.app/install.sh | TANTALAR_DOWNLOAD_URL=https://github.com/tantalarapp/tantalar/releases/download/vOLD-VERSION sh
   ```

   When a new version does not start on Linux, the old program is still there, and `journalctl -u tantalar-update` or the output of the install command shows shorter steps.
5. Start Tantalar, if it does not run yet.

### Remove

To remove Tantalar and keep the data, use **Settings > Apps** on Windows, or on macOS and Linux:

```sh
curl -fsSL https://tantalar.app/install.sh | sh -s -- --uninstall
```

Add `--delete-data` to delete the settings, the database and the downloads too. On Windows, delete the folder `%LOCALAPPDATA%\Tantalar Server` yourself: the uninstaller keeps it.

## Docker

```sh
docker run -d --name tantalar --restart unless-stopped -p 8790:8790 \
  -v tantalar-data:/data -v tantalar-config:/config -v "$HOME/Media:/media" \
  ghcr.io/tantalarapp/tantalar
```

Or save [`docker/compose.yml`](../docker/compose.yml) in a new folder and run `docker compose up -d`. The image is for 64-bit AMD, Intel and ARM processors, and needs Docker 23 or later. An older version, such as the `docker.io` package of Debian 12, stops the download with `invalid tar header`. The database and its backups are in the `tantalar-data` volume at `/data`. On a server with a public address, use `-p 127.0.0.1:8790:8790` until you have created the administrator account.

To update, make a backup (see below), then pull the image and create the container again. The volumes keep the settings and the database. Keep their names: with other names, Tantalar starts empty.

```sh
docker compose pull && docker compose up -d      # with compose.yml
```

```sh
docker pull ghcr.io/tantalarapp/tantalar && docker rm -f tantalar      # then run the same "docker run" command again
```

### One-click updates on a Linux Compose host

The optional [host service](../docker/update.sh) lets an administrator select **System → Updates → Update now**. The host checks the signed image digest independently. Never mount the Docker socket in Tantalar.

Use a private Compose project directory (mode 0700) owned by the account running the service. Protect the parent directories and Compose files from writes by other users. Use Bash, GNU coreutils, flock, jq and Docker Compose with support for `--wait`. The project needs one service named `tantalar`, one literal `image:` line in `compose.yaml`, persistent configuration and a dedicated local SQLite directory. Keep the current image available locally for recovery.

For a new installation, add these entries to the existing service. Keep the other mounts. For an existing installation, first check that the database is already at `./sqlite/tantalar.db`. **Do not point an existing installation at an empty directory.** Other layouts and PostgreSQL use the manual instructions above.

```yaml
    environment:
      TANTALAR_DATA_DIR: /sqlite
      TANTALAR_DOCKER_UPDATE: /run/tantalar-update
    volumes:
      - ./sqlite:/sqlite
      - ./update-service:/run/tantalar-update:ro
```

Save the script as `update.sh` in the project directory. Run `bash update.sh` there under a service supervisor with Docker access. Pass each additional Compose file in order as an argument. Use the same project name and environment as the running installation. Start the service before recreating the container with the new mounts.

The service downloads the image, stops Tantalar, copies the SQLite database and its journal files and checks the copy. It pins the image in Compose and checks the replacement. If startup fails, it restores the prior database and image. Keep the private `backup.*` directories until you verify the installation. They include database contents and the original Compose file. Ensure sufficient space for each backup. A host power failure can require manual recovery.

To build the image from the source code instead:

```sh
export TANTALAR_IMAGE_TAG="$(node scripts/version.mjs show version)"
export TANTALAR_BUILD_REVISION="$(git rev-parse HEAD)"
export TANTALAR_BUILD_DATE="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
docker compose -f docker/compose.sqlite.yml up -d --build
```

This file mounts only `/data`. Add a media folder and a `/config` volume to the `tantalar` service first, as in [`docker/compose.yml`](../docker/compose.yml). Without the `/config` volume, an update replaces the settings file.

## FFmpeg, repair and archive extraction

Tantalar uses FFmpeg for video, PAR2 to repair downloads and 7-Zip to extract archives. They are short-lived local processes. The packages do not contain them. The first start downloads the official builds and checks their pinned SHA-256 values ([`packaging/tools.mjs`](../packaging/tools.mjs)).

| | Without Docker | Docker |
|---|---|---|
| FFmpeg | Downloaded to `tools/` | In the image |
| 7-Zip and PAR2 | Downloaded to `tools/` | Downloaded to `/data/tools` |

Both use FFmpeg 8.1 of the Jellyfin project ([source code](https://github.com/jellyfin/jellyfin-ffmpeg/tree/v8.1.4-1), GPL version 3). The image leaves out its parts for Vulkan, Blu-ray menus, audio fingerprints and FDK AAC. An NVIDIA graphics card needs driver 520.56 or newer.

A download with a wrong checksum stops the start. A network failure only logs a warning, and the next start tries again. With `TANTALAR_INSTALL_USENET_TOOLS=0` the container downloads nothing: put `par2` and `7zz` or `7z` on the container's `PATH` yourself. A tool that is already on `PATH` in the container is used first. To download from your own mirror, set `TANTALAR_TOOLS_MIRROR` to its address; the pinned values still decide.

Repair needs enough valid PAR2 recovery blocks. Password-protected archives are rejected. Extraction rejects unsafe filenames, links, and output that exceeds storage limits. Allow free space for the download, repair copies, and extracted media.

The importer derives allowed destinations from enabled libraries and allowed sources from the selected native downloader. Each managed title still needs an enabled destination library.

## PostgreSQL mode

```sh
POSTGRES_PASSWORD=choose-a-strong-password \
  docker compose -f docker/compose.postgres.yml up -d
```

Run this in a checkout of the repository: the file builds the image from the source code. It mounts no media folder and no `/config` volume, so an update replaces the settings file. Add both to the `tantalar` service first, as in [`docker/compose.yml`](../docker/compose.yml).

The `tantalar-data` volume at `/data` keeps the saved passwords and keys, the installed plugins and the downloads in progress. The database is in the `tantalar-pg` volume.

**Before you update an older install:** earlier versions of `compose.postgres.yml` had no `tantalar-data` volume. If this command prints nothing, `/data` is only inside the container, and an update deletes it:

```sh
export POSTGRES_PASSWORD=your-current-password
old="$(docker compose -f docker/compose.postgres.yml ps -aq tantalar)"
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{.Source}}{{end}}{{end}}' "$old"
```

Use the same `-f` files and the same project name as in your install in each command here, for example `compose.vpn.yml` or `compose.tailscale.yml`.

In that case, copy `/data` out of the old container first. Continue only after `copy complete`. The copy contains your saved passwords and needs as much free space as `/data`.

```sh
docker stop "$old" &&
  (umask 077 && docker cp "$old:/data" - > tantalar-data.tar) &&
  tar -tf tantalar-data.tar > /dev/null &&
  tar -tf tantalar-data.tar | grep -c . &&
  echo "copy complete"
```

The number is the count of files and folders in the copy. Then get the new Compose file, set the new `TANTALAR_IMAGE_TAG`, and put the copy into the new volume before the first start. The first command deletes the old container, so the copy is then the only one:

```sh
docker compose -f docker/compose.postgres.yml up --no-start &&
  new="$(docker compose -f docker/compose.postgres.yml ps -aq tantalar)" &&
  docker cp - "$new:/" < tantalar-data.tar &&
  docker compose -f docker/compose.postgres.yml up -d
```

Sign in and check your settings. Then delete `tantalar-data.tar`. If you used `compose.sqlite.yml` in the same folder before, its volume has the same name `tantalar-data`. Then the copy replaces the files of that older install.

The URL reaches the server only through
`TANTALAR_SECRET_DATABASE_POSTGRES_URL` — the config system treats it as a
secret and redacts it in `--dump-config` output.

## Container configuration

The entrypoint reads these variables. It writes the starter config `/config/tantalar.yaml` only when that file does not exist. After that, change the port and the dialect in the file, and keep `TANTALAR_PORT` equal to `server.port`: the image health check reads the variable.

| Variable | Default | Purpose |
|---|---|---|
| `TANTALAR_PORT` | `8790` | Listen port inside the container |
| `TANTALAR_DB_DIALECT` | `sqlite` | `sqlite` or `postgres` |
| `TANTALAR_DATA_DIR` | `/data` | Database folder of a new starter config; owned by `PUID` |
| `TANTALAR_DOWNLOADS_DIR` | — | Download folder of a new starter config (`<dir>/usenet`, `<dir>/torrent`); never inside the database folder |
| `TANTALAR_REQUIRE_MOUNTS` | `0` | `1`: a new database must be on a persistent mounted volume outside Unraid user shares |
| `TANTALAR_ALLOW_NEW_DATABASE` | `0` | Allow a new database alongside a different database. This cannot bypass journal or integrity checks. |
| `TANTALAR_SECRET_DATABASE_POSTGRES_URL` | — | Postgres URL (postgres mode) |
| `PUID` / `PGID` | — | Run as this numeric user and group; owns `TANTALAR_DATA_DIR` and the config folder, never `/media` or a database folder elsewhere |
| `UMASK` | — | Octal file-creation mask, for example `002` |
| `TZ` | UTC | Time zone of the calendar, of Upcoming and of the days in the download usage chart, for example `Europe/London`. The times of the daily jobs are always UTC |
| `TANTALAR_INSTALL_USENET_TOOLS` | `1` | Download 7-Zip and PAR2 to `<data folder>/tools`; `0` turns this off |
| `TANTALAR_INSTALL_VPN_TOOLS` | `0` | `1` installs the download VPN tools at startup |
| `TANTALAR_JELLYFIN` | `0` | `1` turns on the Jellyfin-compatible listener in a new starter config ([client guide](guides/jellyfin-clients.md)) |
| `TANTALAR_JELLYFIN_PORT` | `8096` | Port of that listener in a new starter config |
| `TANTALAR_EMBY` | `0` | `1` turns on the Emby-compatible listener in a new starter config ([client guide](guides/emby-clients.md)) |
| `TANTALAR_EMBY_PORT` | `8097` | Port of that listener in a new starter config |
| `TANTALAR_RESET_CONFIG` | `0` | `1` writes a new starter config at each start. Your changes to the file are lost |

The starter config disables the fixture indexer, tracker and download client, and readiness requires only the importer and metadata provider. For Unraid, see [Running Tantalar on Unraid](guides/unraid.md).

Before the server starts, the entrypoint stops when the config file cannot be read, when the database folder does not exist, or when the configured database is missing while another database, WAL or journal file exists in `TANTALAR_DATA_DIR`, `/data` or the database folder. It also stops when `PUID:PGID` cannot read and write the database folder. An explicit `database.sqlite.path` in the config file always wins. Nothing is moved or deleted.

Inspect the effective config (secrets redacted):

```sh
docker exec tantalar node apps/server/dist/main.js --dump-config
```

## SQLite upgrade and recovery

Before upgrading, keep the SQLite database and its journal files together on a writable local volume. On Linux, Tantalar refuses known network filesystems such as NFS, CIFS and 9p. Move SQLite to local storage before upgrading. PostgreSQL manages its own storage.

At startup, Tantalar checks database integrity before it applies configuration imports or migrations. If a WAL or rollback journal contains data, allow free space for a copy of the database and its journals. Tantalar checks that copy so recovery cannot change the original files. Setup and the manual check in System health check storage without repeating this full scan.

The check reads the whole database file. The log shows `Checking the SQLite database before start` with the size, then the duration. For example, on a disk that reads about 62–67 MiB/s with an empty page cache, 654 MiB took 10 s, 1.9 GiB took 30 s and 5.6 GiB took 93 s. A restart with the file in the page cache took 1–7 s. An SSD is faster. The image health check therefore allows a 5-minute start period. `/healthz` answers only after the check and the migrations.

On Linux, the check refuses to start when another process in the same container or on the same host has the database open (`sqlite_in_use`). This check uses visible file locks. It cannot see a process in another container. Detection on Btrfs subvolumes is unverified. Never start two containers with the same database folder.

If the check fails, stop all instances. Preserve the database, `-wal`, `-shm` and `-journal` files together before you investigate. Work on copies. A WAL can contain the most recent committed data. If a log belongs to another database, recover the matching set from the original disk or a verified backup. Never discard a log based on its age alone.

An interrupted check of a WAL or rollback journal can leave a hidden `.tantalar-storage-check-*` folder beside the database. Tantalar never removes these folders itself. The start check and the check in System health report them as `storage_check_leftover` with their size. With all instances stopped, verify that each folder contains only `check.db` and its journal copies before you remove it.

On Docker Desktop for Windows, a bind mount from a Windows drive (for example `C:\tantalar`) uses the `9p` filesystem. Tantalar refuses to start a database there. Use a named volume or a folder inside the WSL 2 Linux file system. Folders shared from the host through `virtiofs` start with the warning `storage_host_share`. These Docker Desktop behaviours are not tested on Windows hardware.

## Health checks

- `/healthz` — liveness; used by the image HEALTHCHECK.
- `/readyz` — readiness; 503 until boot completes.
- `/api/v1/system/health` — admin surface: readiness + event-log count +
  per-plugin state (degraded reporting when a subsystem fails to report).

## Backup and restore

Backups are consistent SQLite snapshots taken through the engine's online
backup API, so they are safe while the server runs.

`backup` and `restore` read `database.sqlite.path` and `database.dialect` from
`TANTALAR_CONFIG_FILE` with the server's own config parser. Without a config
file they use the starter values (`TANTALAR_DATA_DIR/tantalar.db`). They:

- refuse PostgreSQL installs, and a missing database (no empty file is made);
- write a backup to `<database folder>/backups/tantalar-<time>.db` unless you
  give a file, never replace an existing file, and check the integrity of the
  new snapshot;
- check that a restore file is a valid Tantalar database before any change;
- refuse a restore while a server has the database open;
- keep the replaced database and its `-wal`, `-shm` and `-journal` files as
  `<name>.pre-restore-<time>`. They never replay old sidecar files over the
  restored database.

A restore brings back the state of the backup, also its sign-ins. A browser or a Jellyfin or Emby device that you signed out after the backup can connect again. Sign it out again in Control.

For the SQLite quick start, save a snapshot outside the data volume before each upgrade. The snapshot holds only the database. The saved passwords and keys are in `/data/.secrets.json`: for a restore into another volume, copy that file too and put it back at the same path.

```sh
docker exec tantalar tantalar-entrypoint backup /data/before-update.db
docker cp tantalar:/data/before-update.db ./tantalar-backup.db
docker exec tantalar rm /data/before-update.db      # the backup command never replaces a file
```

Use the image that created the snapshot. Stop the server before you restore the database. Allow space for both the restored database and a raw copy of the existing database and its journal files. The saved files retain their original bytes, including any damage. Check copies of them before reuse.
The temporary container copies the snapshot to a writable directory for SQLite.
Run each step only if the previous step succeeded.

```sh
image="$(docker inspect --format '{{.Image}}' tantalar)"
docker stop tantalar
docker run --rm -i --network none --volumes-from tantalar --entrypoint sh "$image" \
  -ec 'cat > /tmp/restore.db && exec tantalar-entrypoint restore /tmp/restore.db' < ./tantalar-backup.db
docker start tantalar
```

PostgreSQL mode: use standard Postgres tooling instead
(`pg_dump` / `pg_restore`). Tantalar migrations are forward-only; downgrade
is restore-from-backup of both the image tag and the database dump.

## Upgrade / rollback rehearsal

For the SQLite quick start, save the previous image ID and a backup before you change images.
Set `TANTALAR_IMAGE_TAG` to the published version you want to test.
Use the same volumes and any custom mounts or settings from the previous container.

```sh
previous="$(docker inspect --format '{{.Image}}' tantalar)"
next="ghcr.io/tantalarapp/tantalar:${TANTALAR_IMAGE_TAG:?set the target version}"
docker pull "$next" && docker stop tantalar && docker rm tantalar
docker run -d --name tantalar --restart unless-stopped -p 8790:8790 \
  -v tantalar-data:/data -v tantalar-config:/config -v "$HOME/Media:/media" "$next"
```

Startup runs the migrations. Verify the version and sign in.
To roll back, stop the new container. Restore the pre-upgrade snapshot with `image="$previous"` in the restore command.
Replace the stopped container with one that uses `"$previous"` before you start the server.
Never start the previous image against the upgraded database.

## Nightly builds (testers only)

When available, the nightly image lets you try development changes before an official release.
It can change the database format or lose data. Use a separate test installation.
Do not connect it to your usual database, configuration, downloads or media library.

Start a local test instance with its own data and configuration:

```sh
image=ghcr.io/tantalarapp/tantalar-nightly:nightly
docker pull "$image"
docker run -d --name tantalar-nightly -p 127.0.0.1:8791:8790 \
  -v tantalar-nightly-data:/data -v tantalar-nightly-config:/config "$image"
```

Open `http://127.0.0.1:8791` after startup. For media tests, mount a copy of sample files
with `-v "$PWD/nightly-media:/media:ro"`. Include the output of this command in bug reports:

```sh
curl -fsS http://127.0.0.1:8791/api/v1/version
```

Read the deployment guide from the running nightly:

```sh
docker exec tantalar-nightly cat /app/docs/deploy.md
```

The `:nightly` tag tracks the latest successful nightly publication.
To repeat a test, replace `nightly` after the colon with the exact `version` from the response.
Each commit on `main` has its own build number in the version.

Before you update, keep the current image ID and a backup outside the container.
Run each command only after the previous command succeeds.

```sh
previous="$(docker inspect --format '{{.Image}}' tantalar-nightly)"
docker exec tantalar-nightly tantalar-entrypoint backup /data/before-update.db
docker cp tantalar-nightly:/data/before-update.db ./nightly-before-update.db
docker exec tantalar-nightly rm /data/before-update.db
docker pull "$image" && docker stop tantalar-nightly && docker rm tantalar-nightly
```

Repeat the start command with the same test volumes. Keep any sample mounts.

To roll back in the same shell, stop the test server. Restore the matching backup into a new volume.
These commands keep the upgraded volumes intact and start the previous image with fresh host configuration.

```sh
docker stop tantalar-nightly
restored="$(docker volume create)"
restored_config="$(docker volume create)"
docker run --rm -i --network none -v "$restored:/data" --entrypoint sh "$previous" \
  -ec 'cat > /tmp/restore.db && exec tantalar-entrypoint restore /tmp/restore.db' < ./nightly-before-update.db
docker rm tantalar-nightly
docker run -d --name tantalar-nightly -p 127.0.0.1:8791:8790 \
  -v "$restored:/data" -v "$restored_config:/config" "$previous"
```

Record both volume names with `echo "$restored $restored_config"`. Use these volumes for subsequent tests.
Never attach a migrated nightly volume to an older image or an official release.

## Bare metal (secondary)

Node >= 22, pnpm 11, ffmpeg on PATH:

```sh
pnpm install && pnpm run build && pnpm --filter @tantalar/web run build
node apps/server/dist/main.js            # listens on 127.0.0.1:8790
```

Without a config file, the defaults turn on the fixture indexer and the fixture download client, which only simulate searches and downloads. Turn them off in a YAML file and set `TANTALAR_CONFIG_FILE` to its path:

```yaml
plugins:
  set:
    dev.tantalar.plugin.fixture-indexer: { enabled: false }
    dev.tantalar.plugin.fixture-download-client: { enabled: false }
  requiredCapabilities:
    - dev.tantalar.capability.importer
    - dev.tantalar.capability.metadata-provider
```

Put TLS termination in a reverse proxy; cookies ship `secure:false` by
design because TLS ends at the proxy (architecture §5).
