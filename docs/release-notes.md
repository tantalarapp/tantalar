# Release notes

Control → System → Updates shows these notes to people who have an older version. `scripts/update-feed.mjs` copies them into the release, so keep this form:

- One section for each version, newest first. `pnpm version:set` gives the section "Unreleased" its version.
- One list in each section: "Changes". At most 6 points, only what a person notices. Each point is one short line of plain text and starts with its topic and a colon.

## 0.1.1-alpha.20261231.1693 · 0.1.1 alpha.20261231.1693

### Changes

- Connection tests: See progress and results beside the Test button, including when automatic requests are paused.
- Flows: Follow a test run without confusing its result with a previous run.
- Media: The theme and sign-out buttons now sit the same distance from the edges of the account card.
- Episodes: Choose a season from one compact menu that keeps the selected season visible.

## 0.1.1-alpha.20261231.1685 · 0.1.1 alpha.20261231.1685

### Changes

- Search: Find exact titles first and open managed movies and series directly from Control.
- Phones: Tap search once to start typing and see results above the keyboard.
- Managed titles: See genres and tags on the card, with the actions together below long titles.
- Missing files: See which titles lack files and how many aired episodes are missing, even with monitoring off.
- Title details: The highlighted tab follows the section you read as you scroll.

## 0.1.1-alpha.20261231.1678 · 0.1.1 alpha.20261231.1678

### Changes

- Indexers: Set request limits for each indexer and see when searches can resume.
- Quality: Choose a preferred video format for each profile or title.
- Managed titles: Open large series faster, filter files by format and remove several titles together.
- Matching: Review fixes across every page of file issues and rename eligible files in one job.
- Integrations: See connections first and replace keys before you revoke the originals.
- Control: Find updates in Overview and the menu, and read status icons, tags and striped tables more easily.

## 0.1.0-alpha.20261231.1562 · 0.1.0 alpha.20261231.1562

### Changes

- Updates: Detect Unraid, Kubernetes and Docker setups automatically, and view all releases in one timeline in Control and on the docs site.
- Film lists: Follow IMDb lists, Trakt charts and RSS feeds under Acquisition, preview matches and hold films for review or add them automatically.
- Player: Skip intros, recaps and credits with a Skip button or S, and preview scenes while moving along the seek bar.
- Downloads: Protect the built-in torrent client from hostile tracker redirects, enable public web seeds, limit upload speed and report failed external downloads.
- Security and apps: Require HTTPS on session cookies behind a proxy, limit Jellyfin and Emby sign-in attempts and improve Jellyfin quality scaling and subtitles.
- Usability: Larger phone tap targets across Control and Home, persistent notifications per account, plugin rollback confirmation and torrent site files in first setup.

## 0.1.0-alpha.20261231.1507 · 0.1.0 alpha.20261231.1507

### Changes

- Quality: Choose Compact, Balanced or Generous for movies and episodes separately. Preview storage estimates before saving.
- Video formats: Prefer HEVC or H.264 in searches and filter releases, downloads and library files by codec.
- Blu-ray Remux: Require a disc remux label in a profile and set separate size limits for movies and episodes.
- Navigation: Switch between Media and Control with the header icons. Find Setup under System → Configuration and backups.

## 0.1.0-alpha.20261230.1478 · 0.1.0 alpha.20261230.1478

### Changes

- Release search: Tantalar finds more movies and series with accents, ampersands, quotes and dashes in their titles.
- Title matching: Tantalar distinguishes titles with plus signs, number signs and non-Latin marks. It keeps the search text you type.

## 0.1.0-alpha.20261230.1474 · 0.1.0 alpha.20261230.1474

### Changes

- Activity: Administrators can see who is watching each title, the device and playback progress in Control.
- Sidebar: Playback shows the number of active sessions.

## 0.1.0-alpha.20261230.1469 · 0.1.0 alpha.20261230.1469

### Changes

- Playback: FFmpeg 8.1.4 converts videos. It corrects memory faults that a damaged or unusual file could trigger.
- Mac, Windows and Linux without Docker: the first start after the update downloads the new FFmpeg.

## 0.1.0-alpha.20261230.1465 · 0.1.0 alpha.20261230.1465

### Changes

- Speed: pages open faster, movies start sooner, and library scans, Usenet downloads and the server start take less time.
- Docker: the download is about 100 MB, a third of its old size. It needs Docker 23 or later. The Docker package of Debian 12 is too old.
- Graphics cards: in Docker, an NVIDIA card needs driver 520.56 or newer.
- Downloads for Mac and Linux: smaller files.
- Configuration backups: a large export or import gets up to 5 minutes in the browser.
- Plugin authors: import `PublicAgent` from `@tantalar/plugin-sdk/public-agent`.

## 0.1.0-alpha.20261230.1426 · 0.1.0 alpha.20261230.1426

### Changes

- Watching: Continue watching offers the next episode, and the player has buttons for the previous and next video.
- Finding titles: search accepts small typing mistakes, and Discover has an Undo button after you add a title.
- Downloads: each download shows the time left, the pause button is in front of the title, and daily use is a bar chart.
- Your account: change your own username, and choose a profile picture from one clear album.
- Server: a warning when it is too busy, a cleanup that waits for sleeping disks, and a history of versions and updates.
- API keys and AI agents: a key can do more, but it can no longer delete downloaded files. Agents change nothing until you allow it.

## 0.1.0-alpha.20261229.1385 · 0.1.0 alpha.20261229.1385

### Changes

- Updates: live four-step progress, percentage bar, Docker image layer counts and an output console while an update runs.
- Activity: running updates appear in the header Activity panel and sidebar navigation, with completion and failure notices.
- Updates page: clearer two-column layout with version status, install action and release notes together.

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
