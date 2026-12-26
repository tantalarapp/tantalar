# Release notes

Control → System → Updates shows these notes to people who have an older version. `scripts/update-feed.mjs` copies them into the release, so keep this form:

- One section for each version, newest first. `pnpm version:set` gives the section "Unreleased" its version.
- One list in each section: "Changes". At most 6 points, only what a person notices. Each point is one short line of plain text and starts with its topic and a colon.

## 0.1.0-alpha.20261226.1378 · 0.1.0 alpha.20261226.1378

### Changes

- Docker updates: with the optional host service for Linux and SQLite, select Update now in Control to verify the download, back up the database and restart Tantalar.

## 0.1.0-alpha.20261226.1374 · 0.1.0 alpha.20261226.1374

### Changes

- Install without Docker: an app for macOS and Windows, and one command for Linux.
- Updates: Control tells you when a new version is ready. Outside Docker, one button installs it.
- Jellyfin and Emby apps: apps on a TV or a phone can play your libraries. Turn this on in the settings file.
- Several copies of one film: keep a 4K copy and a 1080p copy together.
- Flows: build your own automations in Control.
- Speed: films start sooner, and large libraries open and scan faster.
