# Running Tantalar on Unraid

This guide runs the standard Tantalar image on Unraid with Docker Compose.

## Optional NVIDIA video encoding

The NVIDIA Container Toolkit must provide the `nvidia` runtime on the host.
Check the runtime with `docker info --format '{{json .Runtimes}}'`.
Add `-f docker/compose.nvidia.yml` after the other Compose files for this service.
The overlay selects GPU 0. To select a different GPU, set `TANTALAR_NVIDIA_DEVICE` to its index or UUID.
Keep the overlay in the command when you recreate the container.

Test the encoder as the application user. This example uses the default Unraid IDs.
Use the same Compose files and environment variables as your installation.

```sh
docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml -f docker/compose.nvidia.yml \
  exec -T --user 99:100 tantalar ffmpeg -v error -f lavfi -i color=size=1280x720 \
  -frames:v 1 -c:v h264_nvenc -f null -
```

A successful command exits with status zero. An encoder list alone cannot confirm GPU access.
If FFmpeg cannot load CUDA, check the driver, the runtime and the GPU selection.
Direct play and video stream copy do not use a video encoder.

## Optional Intel or AMD video encoding

The host must have the file `/dev/dri/renderD128`. Most Intel processors with integrated graphics have it.
Add `-f docker/compose.gpu.yml` after the other Compose files for this service. The image contains the drivers, and the application user gets the group of the card.
Keep the overlay in the command when you recreate the container.

Test the encoder as the application user. This example uses the default Unraid IDs.
Replace `<group>` with the result of `stat -c %g /dev/dri/renderD128` on the host.

```sh
docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml -f docker/compose.gpu.yml \
  exec -T --user 99:<group> tantalar ffmpeg -v error -vaapi_device /dev/dri/renderD128 \
  -f lavfi -i color=size=1280x720 -vf format=nv12,hwupload -frames:v 1 -c:v h264_vaapi -f null -
```

A successful command exits with status zero.

## Library scans

Tantalar adds its own imports to the catalog immediately. By default, each library scans every 168 hours (one week) for changes made outside Tantalar. A scan can wake sleeping disks.

Open **Control → Jobs → Schedules** and find **Library scan** for your library. Use **Edit** to change the interval or **Disable** to stop automatic scans. **Run now** works even with the schedule disabled. Upgrades keep custom intervals and disabled schedules.

## Share layout

Put downloads and libraries in **one** Unraid share and map that share into the container once. This lets Tantalar try a hardlink. A hardlink keeps the download available for seeding and uses no second copy of the media. Tantalar can still read the file to calculate its checksum.

If the filesystem cannot make a hardlink, Tantalar copies the file and calculates its checksum in one pass. The queue shows the current phase, progress and speed. A long copy can continue while it makes progress. Wait for the import to finish before you remove the download.

For an extra check, enable **Control → Media → Libraries → Copy verification**. Tantalar then reads each new copy again and compares checksums. This option starts off. Tantalar always verifies replacements before it changes the installed file.

If the container stops during an import, the destination folder can keep a hidden file named `.tantalar-import-<id>.partial` or `.tantalar-import-<id>.upgrade-staging`. Tantalar never removes these files automatically, and a retry writes a new file. Before you delete one, make sure that no import is running in the queue and that no process has the file open (`fuser -v <file>` on the Unraid host). A `.partial` file never holds the only copy of your media. An `.upgrade-staging` file is the incomplete new version, and the installed file stays in place. On a disk without hard links, Tantalar first moves the installed file to `.tantalar-recycle` in the library folder. If the container stops at that moment, the file is only there, so do not empty that folder before a retry of the import is complete. If `.tantalar-recycle` is on another disk than the installed file, Tantalar copies the file there, and the installed file stays in place until the new version replaces it. That disk then needs free space for the copy. If the container stops during this copy, the cleanup of the recycle bin removes the incomplete copy (`file.partial`) after one day. The installed file is still in the library.

Keep the database on a pool, not on a user share. A `/mnt/user/...` path goes through the Unraid share layer (FUSE), which is slow and less safe for SQLite.

| Host path | Container path | Contents |
|---|---|---|
| `/mnt/user/appdata/tantalar/config` | `/config` | `tantalar.yaml` |
| `TANTALAR_DB_HOST_PATH`, for example `/mnt/cache/appdata/tantalar/db` | `/sqlite` | database, backups, credentials and plugin state of a new install |
| `/mnt/user/appdata/tantalar/data` | `/data` | the folder of earlier installs (see [Upgrade an earlier install](#upgrade-an-earlier-install)) |
| `/mnt/user/data` | `/media` | downloads and libraries |

Inside the `data` share:

```text
/mnt/user/data
├── downloads
│   ├── usenet
│   └── torrent
└── library
    ├── movies
    └── series
```

Keep **Settings → Global Share Settings → Tunable (support Hard Links)** set to **Yes**.

## Create the folders

Do these steps once, before the first start. Tantalar does not create these folders, and it never changes the ownership of `/media`.

1. Find the pool name in **Main → Pool Devices**, for example `cache`.
2. Make sure that the pool is mounted. If `mountpoint` does not print `is a mountpoint`, stop: a folder made there is in memory and is lost at the next restart.

   ```sh
   mountpoint /mnt/cache
   ```

3. Create the database folder on that pool and give it to `nobody:users`:

   ```sh
   mkdir -p /mnt/cache/appdata/tantalar/db
   chown 99:100 /mnt/cache/appdata/tantalar/db
   ```

   The Unraid mover must not move this folder to the array. Set the `appdata` share to **Primary storage: cache** and **Secondary storage: None**, or use a folder outside the user shares.

4. Create the download and library folders on the media share:

   ```sh
   mkdir -p /mnt/user/data/downloads/usenet /mnt/user/data/downloads/torrent \
     /mnt/user/data/library/movies /mnt/user/data/library/series
   chown -R 99:100 /mnt/user/data/downloads /mnt/user/data/library
   ```

## Start the container

Unraid does not include Docker Compose. Install the **Compose Manager Plus** plugin from the **Apps** tab first.

From a clone of the repository on the Unraid host, give the database folder in `TANTALAR_DB_HOST_PATH`:

```sh
TANTALAR_DB_HOST_PATH=/mnt/cache/appdata/tantalar/db \
  docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml up -d --build
```

Give the same value to each later `docker compose` command, or put the line `TANTALAR_DB_HOST_PATH=/mnt/cache/appdata/tantalar/db` in a file and add `--env-file <file>` to each command.

Compose stops when `TANTALAR_DB_HOST_PATH` is not set. Docker does not create the folder: if the path is wrong or the pool is not mounted, the start fails. Tantalar does not make a new folder somewhere else.

[`docker/compose.unraid.yml`](../../docker/compose.unraid.yml) adds the four mounts above and these settings:

| Variable | Value | Purpose |
|---|---|---|
| `PUID` | `99` | User that runs Tantalar (Unraid `nobody`) |
| `PGID` | `100` | Group that runs Tantalar (Unraid `users`) |
| `UMASK` | `002` | New files are group-writable |
| `TANTALAR_DATA_DIR` | `/sqlite` | The database folder of a new starter config |
| `TANTALAR_DB_HOST_PATH` | your value | Checked at start: an absolute path that is not `/mnt/user` or `/mnt/user0` |
| `TANTALAR_REQUIRE_MOUNTS` | `1` | A new database must be on a mounted volume that is not in memory or a user share |
| `TANTALAR_DOWNLOADS_DIR` | `/media/downloads` | Download folders of a new starter config |
| `TANTALAR_JELLYFIN` | `1` | Enable the Jellyfin-compatible listener on port 8096 in a new starter config ([client guide](jellyfin-clients.md)) |

For Emby apps, add `-f docker/compose.emby.yml` as the last file. It publishes port 8097 ([client guide](emby-clients.md)).

Change the host paths in the override if your shares use other names.

## Start checks

Before Tantalar starts, the entrypoint checks the database storage. When a check fails, the container stops with one of these messages. Nothing is moved or deleted.

| Message | Cause | Action |
|---|---|---|
| `cannot use /config/tantalar.yaml` | The config file cannot be read or is not valid YAML | Correct the file. Tantalar does not fall back to the default database path. |
| `the folder of the configured database ... does not exist` | A typing error in `database.sqlite.path`, or a missing mount | Correct the path or the mapping |
| `... does not exist, but this database data does: ...` | The configured database is missing, but other database files exist | Locate the matching database and journals or restore a verified backup. For an intentional fresh start, use a separate empty pool folder. `TANTALAR_ALLOW_NEW_DATABASE=1` cannot bypass orphan journal checks. |
| `... is not on a mounted volume` | The database folder is not mapped | Check the `/sqlite` mapping |
| `... is on an Unraid user share` | A new database on `/mnt/user` | Use a pool path |
| `... is on a memory file system` | The pool in `TANTALAR_DB_HOST_PATH` does not exist or is not mounted, so the folder is in RAM | Check the pool name and `mountpoint /mnt/<pool>` |
| `... is not usable by user 99:100` | The database folder or file belongs to another user | `chown -R 99:100` on the host folder |

An existing database on a user share or in memory starts with a warning only.

## Point downloads and libraries at the share

On first start the entrypoint writes a starter `/config/tantalar.yaml`. It never overwrites an existing file. With `TANTALAR_DOWNLOADS_DIR=/media/downloads`, a new starter config already contains the download roots below. For an earlier config, add them, then restart the container:

```yaml
plugins:
  set:
    dev.tantalar.plugin.usenet-native:
      config:
        downloadRoots: [/media/downloads/usenet]
    dev.tantalar.plugin.torrent-native:
      config:
        downloadRoots: [/media/downloads/torrent]
```

Without these lines, downloads go to a `downloads` folder beside the database. That uses space on the database pool, and imports to `/media` are copies. In **Control → Media → Libraries**, create the libraries at `/media/library/movies` and `/media/library/series`.

### Move new downloads off the database path

For a separate download folder, bind a writable pool directory to `/downloads`.
Keep the existing database mount. Allow space for a library copy when hardlinks cannot cross mounts.

1. Wait for downloads and imports to finish. Back up the configuration and database. Stop Tantalar.
2. Keep the existing download paths accessible. Add the new bind mount.
3. Edit each existing plugin configuration. Put the new root first. Keep each previous root for jobs that refer to it.

   For example, with the old fallback under `/sqlite`, use these values.

   ```yaml
   plugins:
     set:
       dev.tantalar.plugin.usenet-native:
         config:
           downloadRoots: [/downloads/usenet, /sqlite/downloads/usenet]
       dev.tantalar.plugin.torrent-native:
         config:
           downloadRoots: [/downloads/torrent, /sqlite/downloads/torrent]
   ```

4. Start Tantalar. Check the effective roots and the next new download path. Check old jobs before you retire any mount.

The new configuration does not move existing files. Keep the old paths while any job uses them.

## Set up an existing media collection

In **How you watch**, select **Another app** for a [Jellyfin client](jellyfin-clients.md) or an [Emby client](emby-clients.md). Select **Tantalar in this browser** to use the built-in player.

In **Libraries**, select **Add library**. Search by folder name in **Folder**. Open a folder and select **Use this folder**. Check the media type before you save the library.

Tantalar sees container paths. For example, the default mapping makes `/mnt/user/data/library/movies` available at `/media/library/movies`. If your films and shows have separate Unraid shares, add the following entries to the existing `volumes` list. Use the actual host share names.

```yaml
- type: bind
  source: /mnt/user/Movies
  target: /media/Movies
  read_only: true
  bind:
    create_host_path: false
- type: bind
  source: /mnt/user/TV_Shows
  target: /media/TV_Shows
  read_only: true
  bind:
    create_host_path: false
```

Recreate the container to apply the mappings. Select `/media/Movies` and `/media/TV_Shows` as separate libraries. Read-only mounts let Tantalar scan and play media. Imports need a writable destination.

Setup checks the access of each library folder. In Control, open **Media**, then **Libraries**, and select **Check all** to check again. To check one library, open its **More** menu and select **Check access**. The check reads only the library folder itself. It does not create a file or read your media. A read-only folder shows **Read-only: playback only** with the steps to allow imports. To import into a library, set `read_only: false` for its volume, recreate the container, then check again.

The folder list starts at `/media`. To browse other mounts, set `TANTALAR_MEDIA_ROOTS` to a colon-separated list of absolute container paths. You can also type a path that exists in the container.

Choose **Not now** in **Downloads** to use your existing collection. **Metadata** uses the built-in service by default. You can supply a personal TMDB key. **Review** links to any steps that still need a decision.

## Permissions

When `PUID` and `PGID` are set, the container starts as root only to prepare itself, then runs Tantalar as `PUID:PGID` with no extra Linux capabilities and `no_new_privs` set. Before the drop it:

1. checks that `PUID` and `PGID` are numbers and that `UMASK` has 3 or 4 octal digits. Invalid values stop startup;
2. installs the optional VPN tools (`TANTALAR_INSTALL_VPN_TOOLS`);
3. writes the starter config if it is absent;
4. gives `PUID:PGID` ownership of files in `/config` and `/sqlite` (`TANTALAR_DATA_DIR`) that have another owner. It does not enter other mounts below these folders.

The entrypoint **never changes ownership of `/media`**. Unraid user shares already belong to `nobody:users` (99:100). If an older tool left files with another owner, run **Tools → New Permissions** on the share, or fix those files yourself.

The entrypoint does not change the ownership of `/data`. If an earlier install left files there with another owner, the start stops with `... is not usable by user 99:100`. Run `chown -R 99:100 /mnt/user/appdata/tantalar/data` on the host, then start again. Without `PUID`, Tantalar runs as root.

## Usenet repair and extraction tools

The image does not include PAR2 or 7-Zip ([ADR-0016](../adrs/0016-no-gpl-in-core-artifacts.md)). The first start downloads the official Linux builds, checks their pinned SHA-256 values and keeps them in the `tools` folder next to the database. Later starts use them again.

| Result | Startup |
|---|---|
| Tools present or installed | Continues |
| Network failure or HTTP error | Logs a warning and continues. Acquisition reports the missing tool. The next start tries again. |
| SHA-256 mismatch | **Stops** with exit status 1. The file is not the official release. |

To turn the download off, set `TANTALAR_INSTALL_USENET_TOOLS=0`. To use a mirror, set `TANTALAR_TOOLS_MIRROR`; the pinned values still apply.

## Download VPN

Add [`docker/compose.vpn.yml`](../../docker/compose.vpn.yml) as a third file. With `PUID` set, Tantalar keeps only `NET_ADMIN`, `SYS_ADMIN` and `SETPCAP` for the VPN controller, and download processes drop all capabilities. See [Download VPN setup](../vpn-setup.md).

## Backups

```sh
docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml exec tantalar tantalar-entrypoint backup
```

Backup and restore use the database in `database.sqlite.path` of `/config/tantalar.yaml`, the same file as the server. The backup goes to the `backups` folder beside that database: `TANTALAR_DB_HOST_PATH/backups` for a new install, or `/mnt/user/appdata/tantalar/data/backups` for an earlier install. It belongs to `PUID:PGID`. `restore` keeps the replaced database as `<name>.pre-restore-<time>`.

To restore, stop the server and run the restore in a one-off container with the same settings, so that it runs as `PUID:PGID`. Put the backup file in the database folder first, for example `TANTALAR_DB_HOST_PATH/backups`, which is `/sqlite/backups` in the container:

```sh
docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml stop tantalar
docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml run --rm --no-deps tantalar \
  restore /sqlite/backups/tantalar-20261215-120000.db
docker compose -f docker/compose.sqlite.yml -f docker/compose.unraid.yml start tantalar
```

Restore refuses while the server has the database open. With this override, restore also refuses a database folder on a user share, in memory or outside a mounted volume, also for an existing database. An earlier install with its database in `/data` on a user share therefore restores into the pool folder: set `database.sqlite.path` to `/sqlite/tantalar.db` in `/config/tantalar.yaml`, copy the other files as in [Upgrade an earlier install](#upgrade-an-earlier-install), then restore the backup there. The old files in `/data` stay as they are. See [Deploying Tantalar](../deploy.md#backup-and-restore) for what restore checks. Include the database folder and `/mnt/user/appdata/tantalar` in your appdata backup; configuration backups contain credentials ([configuration backups](../configuration-backups.md)).

## Upgrade an earlier install

An earlier install has its database in `/mnt/user/appdata/tantalar/data` (`/data`). An upgrade does not move it.

Read [SQLite upgrade and recovery](../deploy.md#sqlite-upgrade-and-recovery) before upgrading. A pending configuration import cannot create a missing database on a merged Unraid user share with the new mount checks. For recovery, preserve the old folder first. Use a direct pool folder and point the config to `/sqlite/tantalar.db`. Put the intended `configuration.pending.json` in that folder only if you want to apply it on startup.

1. Make a backup with the old container, and copy it off the server.
2. Create an empty database folder on a pool (see [Create the folders](#create-the-folders)). Compose needs it, also when you keep the old location.
3. Start with the new override and `TANTALAR_DB_HOST_PATH`. Your `/config/tantalar.yaml` still contains `path: /data/tantalar.db`, so Tantalar keeps using that database. The start log warns that it is on a user share.

To move the database to the pool later, do these steps by hand:

1. Stop the container.
2. Copy the database and its matching journal files together. Include `configuration.runtime.json`, `.secrets.json`, `backups`, `vpn` and `installed-plugins` if present. Do not copy `downloads` or `hls`.

   ```sh
   cd /mnt/user/appdata/tantalar/data
   cp -a tantalar.db* configuration.runtime.json .secrets.json backups vpn installed-plugins /mnt/cache/appdata/tantalar/db/
   chown -R 99:100 /mnt/cache/appdata/tantalar/db
   ```

   `cp` reports each item that does not exist; that is expected. Plugins that you uploaded keep their old folder in the database, so Tantalar does not load them after the move. Upload them again.
3. In `/mnt/user/appdata/tantalar/config/tantalar.yaml`, set `database.sqlite.path` to `/sqlite/tantalar.db`. Set the download roots as in [Point downloads and libraries at the share](#point-downloads-and-libraries-at-the-share).
4. Start the container. Sign in and check your libraries.
5. Keep the old folder until you are sure. Tantalar never deletes it.

If Tantalar finds a database in `/data` but the configured database is missing, it stops instead of starting an empty database.
