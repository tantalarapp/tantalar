<img src="packaging/desktop/icons/icon.png" width="72" height="72" alt="">

# Tantalar 0.1.0 Alpha

**Search. Manage. Play.** Tantalar finds films and shows as NZBs and torrents, downloads them, files them in your library and plays them. It is one app, and you host it yourself.

[![Release](https://img.shields.io/github/v/release/tantalarapp/tantalar?include_prereleases&label=release&color=c4f000&labelColor=10121a)](https://github.com/tantalarapp/tantalar/releases) [![CI](https://github.com/tantalarapp/tantalar/actions/workflows/ci.yml/badge.svg)](https://github.com/tantalarapp/tantalar/actions/workflows/ci.yml) [![Licence: MIT](https://img.shields.io/badge/licence-MIT-c4f000?labelColor=10121a)](./LICENSE)

[Install](#install) · [What it does](#what-it-does) · [Guides](#guides) · [Write a plugin](./docs/guides/first-plugin.md) · [Docs](https://docs.tantalar.app) · [Website](https://tantalar.app)

[![The Tantalar home page, with the film you left unfinished and a Continue watching shelf](./docs/images/home.webp)](./docs/images/home.webp)

> [!WARNING]
> Tantalar is alpha software. Expect bugs and issues. Layouts and features will change from one release to the next. An update can also change the data formats, so [back up](./docs/deploy.md#backup-and-restore) before you upgrade.

## What it does

### Search

Name a film or a show and the quality you want. Tantalar asks your indexers, ranks every release and tells you why it accepted or rejected each one.

[![The releases for one film, each with its quality, its size and the reason why Tantalar accepted or rejected it](./docs/images/releases.webp)](./docs/images/releases.webp)

### Manage

Tantalar has its own Usenet and torrent clients. It downloads, repairs and unpacks each release, then names the file and adds it to your library.

[![The download queue, with the speed and the data for each day](./docs/images/downloads.webp)](./docs/images/downloads.webp)

### Play

Watch in the browser. Tantalar sends the original file when the browser can play it and converts the file when the browser cannot.

[![The player, with the controls over the picture](./docs/images/player.webp)](./docs/images/player.webp)

### More

- Play your library on a TV or a phone with [Jellyfin apps](./docs/guides/jellyfin-clients.md) or [Emby apps](./docs/guides/emby-clients.md). You need no Jellyfin or Emby server.
- Give each person an account. You choose its libraries; the person keeps their own history, favourites, playlists and theme.
- Set the resolution and the size you want. Tantalar upgrades towards them and can keep a 1080p and a 4K copy of one film.
- Send Usenet and torrent traffic through a [WireGuard tunnel](./docs/vpn-setup.md). Playback keeps its normal route.
- Build automations from blocks, and change what the server does on a schedule.
- Let an AI client check the health and activity of your server through the built-in [MCP server](./docs/mcp-server.md). Its tools are read-only.
- Recover your settings from a [nightly backup](./docs/configuration-backups.md), which Tantalar makes when it runs on SQLite.

## Install

**macOS and Linux**

```sh
curl -fsSL https://tantalar.app/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://tantalar.app/install.ps1 | iex
```

**Docker**

```sh
docker run -d --name tantalar \
  --restart unless-stopped \
  -p 8790:8790 \
  -v tantalar-data:/data \
  -v tantalar-config:/config \
  -v "$HOME/Media:/media" \
  ghcr.io/tantalarapp/tantalar
```

Then open <http://localhost:8790>.

Tantalar tells you when a new version is ready. On macOS, Linux or Windows, press **Update now** in Control → System → Updates, or run the same command again. Docker updates differ, and the [deploy guide](./docs/deploy.md) gives the steps. You can also download the app for [macOS](https://tantalar.app/download/mac) or [Windows](https://tantalar.app/download/windows).

## Plugins

The library, the player, the indexers and the download clients are plugins. Each runs in its own process, so a plugin can crash and restart while the server keeps running.

Your plugins use the same contract and SDK as the built-in ones. [Your first plugin](./docs/guides/first-plugin.md) builds a small plugin in a clone of this repository, tests it and packages it. [Plugin packages](./docs/plugin-packages.md) describes the package format and its signatures. For working examples, read the built-in plugins in [`plugins/`](./plugins).

## Guides

| Guide | What it covers |
|---|---|
| [Deploy](./docs/deploy.md) | macOS, Windows, Linux and Docker, PostgreSQL, upgrades, backup and restore |
| [Unraid](./docs/guides/unraid.md) | Shares, file ownership, hard links, upgrades and video encoding on a graphics card |
| [Jellyfin apps](./docs/guides/jellyfin-clients.md) | Connect the apps on a TV, a phone or a tablet |
| [Emby apps](./docs/guides/emby-clients.md) | Connect apps made for Emby, on a port of their own |
| [Private playback](./docs/guides/private-playback.md) | Let invited people play from outside your home, over Tailscale |
| [Download VPN](./docs/vpn-setup.md) | A WireGuard tunnel for Native Usenet and Native Torrent |
| [Torrent sites](./docs/guides/torrent-sites.md) | Search a public torrent site with a site file that you supply |
| [Watch history sync](./docs/guides/watch-history-sync.md) | Link a Trakt or Simkl account |
| [Configuration and backups](./docs/configuration-backups.md) | The configuration file and the nightly backup |
| [MCP server](./docs/mcp-server.md) | Tools, permissions and limits for AI clients |
| [Your first plugin](./docs/guides/first-plugin.md) | Write, test and package a small plugin |
| [Plugin packages](./docs/plugin-packages.md) | The `.tpk` format, its checks and its trust tiers |
| [Architecture](./docs/architecture.md) | Components, trust boundaries and failure modes |
| [Decision records](./docs/adrs/) | The design decisions behind the contract |
| [Release](./docs/release.md) | Versions, tags and images |

## Development

You need Node.js 22 or later and pnpm 11. The playback tests also need FFmpeg on your `PATH`.

```bash
pnpm install
pnpm run typecheck
pnpm test            # unit and integration tests; CI also tests the PostgreSQL migrations
pnpm --filter @tantalar/web build             # build the web app; "pnpm run typecheck" already built the server
node apps/server/dist/main.js --dump-config   # print the configuration without its secrets
node apps/server/dist/main.js                 # start the server on 127.0.0.1:8790
```

| Path | What it holds |
|---|---|
| `apps/server` | The server core: start-up, HTTP and WebSocket, the plugin supervisor, the event bus, the scheduler and authentication |
| `apps/web` | The web app: the library, the player and the admin pages (React and Mantine) |
| `packages/contracts` | The shapes that plugins depend on: events, manifests and capability names |
| `packages/config` | The YAML configuration, secrets from the environment and `--dump-config` |
| `packages/db` | The schema and the migrations for SQLite and PostgreSQL (Kysely) |
| `packages/plugin-sdk` | The SDK for plugin authors |
| `packages/testkit` | A test suite that runs your plugin as a real child process |
| `plugins/*` | The built-in plugins and the test fixtures |
| `docs/` | Guides, architecture and decision records |
| `tests/` | Unit and integration tests (Vitest) |
| `e2e/` | Browser tests (Playwright) |
| `docker/` | Compose files for SQLite and PostgreSQL, and the backup and restore script |
| `packaging/` | The downloads for macOS, Windows and Linux, the desktop app and the one-line installers |

## Contribute and get help

- [Contributing](./CONTRIBUTING.md) gives the ground rules and the steps for a pull request.
- [Support](./docs/SUPPORT.md) says where to ask and what to put in a bug report.
- [Security](./SECURITY.md) says how to report a vulnerability in private. Keep it out of public issues.
- The [Code of Conduct](./CODE_OF_CONDUCT.md) applies to every project space.

## Licence and credits

Tantalar is [MIT licensed](./LICENSE).

The screenshots show a sample library of films in the public domain in the United States and open films from Blender Studio. Sintel is © copyright Blender Foundation, [durian.blender.org](https://durian.blender.org/), CC BY 3.0. Cosmos Laundromat is © Blender Foundation, [studio.blender.org](https://studio.blender.org/projects/cosmos-laundromat/), CC BY 4.0. Posters and descriptions come from [TMDB](https://www.themoviedb.org/). Tantalar uses the TMDB API but is not endorsed or certified by TMDB.
