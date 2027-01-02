# Release notes

Control → System → Updates shows these notes to people who have an older version. `scripts/update-feed.mjs` copies them into the release, so keep this form:

- One section for each version, newest first. `pnpm version:set` gives the section "Unreleased" its version.
- "Changes" comes first. At most 6 points, only what a person notices first. Each point is one short line of plain text and starts with its topic and a colon.
- "Full changelog" comes below it, with every change that a person can notice, also the small ones. Each group is a heading such as "#### Downloads". Each point has the same form as above, and its topic is there one time in its group. Write it for a person who uses Tantalar: no links, names of people, addresses, file paths or commit IDs. Each place shows it closed. A version without it is older than this list.

## 0.1.1-alpha.20270102.1883 · 0.1.1 alpha.20270102.1883

### Changes

- Downloads: Open History beside Queue to see the latest activity first, with the date and time in your time zone.
- Connections: Test indexers, news servers and public webhooks before saving.
- Download apps: Choose an app for Usenet and another for torrents. You can keep the built-in downloaders.

### Full changelog

#### Media

- Continue watching: Select the title or episode text to open details. Select the picture to play or resume.
- Episode dates: See the original air date beside the duration in episode lists.
- Playback errors: The player shows one explanation and one retry button. If the server is converting too many videos, it tells you when to try again.

#### Navigation

- Headers: Phone headers leave more room for controls. Activity has no border, and Media settings has a transparent background.
- Updates: Check the installed version, install method and update settings in one panel. Open Install history there to see previous installations.

#### Indexers

- Account limits: Shorter notes explain that zero means no limit for searches and grabs.
- Connection tests: Test settings before saving, including during setup. Searches and feeds accept the site address or the API address. A 404 now shows that the address was not found.

#### Downloads

- Queue order: Use Move up or Move down to move a waiting download one place. These buttons replace dragging.
- Removal messages: See whether the download was removed, the release was blocked and a replacement was found.
- History: History lists finished, failed, cancelled and removed downloads. Search and sort it separately from the live queue.
- Manual jobs: Check the format of a Usenet or torrent source without opening a file or starting a download.
- Download apps: Connect and test SABnzbd, NZBGet, qBittorrent, Transmission or Deluge. These experimental plugins need the same folder path on both sides. The built-in VPN does not cover them.

#### Managed titles

- Release search: Blocked results show the reason and any previous download attempt. Allow again removes the block without starting a download.
- Episode progress: Episodes and files shows queue, download and import progress for a matched episode. The file appears when the library lists it.
- Back to list: The button stays visible as you scroll through a film or series.

#### Usenet

- News servers: Search, filter and sort servers without changing their download order. Test each server from the list or editor.

#### Integrations

- Webhooks: Send a signed test to a public address before you save a webhook.

## 0.1.1-alpha.20270101.1853 · 0.1.1 alpha.20270101.1853

### Changes

- Managed titles: Filter by missing files, sort by date added or completeness, and return to your place in the list.
- Series: See each episode with its files in one section, and choose whether automatic searches include specials.
- History: See when a title was added, by whom, and what changed since.
- Indexers: See why an indexer waits, until when, and what you can do about it.
- Automatic searches: Titles share the allowed requests more fairly, and repeated empty searches wait longer.
- Phones: Control shows its search field and the installed version, with larger touch targets.

### Full changelog

#### Managed titles

- Missing filter: Show only titles with missing files or episodes, missing specials, or nothing missing.
- Sort orders: Sort by date added, number of missing files, or percentage complete.
- Missing column: The table and cards show Yes or No as a tag. Neither tag appears when Tantalar cannot tell. Specials have a separate filter.
- Back to list: Return to the same place in the list, with its filters, after you open a title or its quick panel.
- Unsaved edits: Back to list asks before you discard changes to a title.
- History: A title page shows when and how the title was added, then its downloads, files and changed settings.
- Episodes and files: A series lists the files of each episode in one section. Files of unlisted episodes keep their own row.
- Tags on tiles: The Genres and Tags labels start separate rows. The button for extra genres stays beside the last visible genre. Open the rest in place.
- Unknown facts: The title page leaves out facts that are not known.
- Column order: Moving a table column saves its new place correctly.

#### Automatic searches

- New uploads: One check of recent uploads can find releases for several monitored titles. Each title keeps its quality and episode rules.
- Scheduled searches: Each run can check up to 100 missing items or up to 100 files for upgrades. A series of failures stops further attempts for that type of title.
- Indexer replies: Tantalar follows the waiting time from an indexer that asks it to try later. Other indexers can continue.
- Request limits: Tantalar removes its default quotas. If your account has the same limit as an old default (20 per hour or 400 per day), enter it under Account limits after the upgrade. Other saved limits stay in place. Checks for new uploads no longer keep a fixed share of requests. You can turn these checks off.
- Catch-up: After an interruption, checks read a limited number of pages. Searches for individual titles still cover older releases and unsupported indexers.
- Retry: A later check can retry an upload even when newer uploads have already been checked. Checks stop at the age limit.
- Upload activity: See the last check, matches and downloads. A warning tells you when a check missed part of the list.

- Specials: Automatic searches skip specials unless you turn them on for a series. You can still search for them yourself.
- Shared requests: Series and movies take turns, so one long series cannot use every request.
- New arrivals: Newly wanted titles come first, also after a pause or a restart.
- Repeated searches: The wait doubles after each search that finds nothing suitable, up to 7 days.
- Waiting titles: Titles that still wait no longer hide titles further down that can be searched.
- Second page: Tantalar reads a second page of results when a full page has no match, the indexer offers more results and the limit permits another request.
- Overlapping searches: Two searches for the same title at the same time share one request. A search counts as answered when one indexer answers, even if another is paused.

#### Indexers

- Account limits: Set separate limits and time periods for searches and grabs. A grab requests an NZB or torrent file.
- Grab count: See how many grabs Tantalar recorded and when you can try again. Other apps can use the same account without telling Tantalar.
- Pauses: If an indexer refuses a download request, the release can wait. Activity shows when both searches and downloads must wait.
- Automatic requests: When an indexer reaches its grab limit, automatic searches can still use other indexers.
- Pause reason: The table and cards distinguish an indexer refusal from a pause at an account limit you entered. They show when requests can resume.
- Activity: A new view lists what each indexer did, and whether you can still search by hand.
- Help: A button beside the request status explains the cause, the used requests and the next step.
- Guide link: Save a link to the guide of an indexer. Tantalar rejects links with the saved key or a recognised key field.
- Connection test: The status refreshes after a test, and a failed redirect is named as the cause.
- Closed forms: The result of a connection test disappears when you close the form.
- Long addresses: A long address stays inside its card.

#### Downloads

- Queue order: Queue replaces Priority at the start of the table. Sort by start order, then drag anywhere in a waiting download’s Queue cell to move it within the same built-in engine.
- Move controls: Change the order by touch, arrow keys or menu. Active transfers and imports continue.
- Drag movement: The download follows your finger as other rows move aside. Progress updates keep the row in place. Reduced motion turns off the slides.
- Other clients: The queue tells you when another download client controls the order.
- Small tiles: Episode numbers wrap below the title. Wider table spacing leaves room for the Retry button.
- Codec column: Filter by video codec beside the title. The episode number stays with the title. Cards show the codec once.
- Live chart: The table of live readings is gone. Read the same values on the chart by pointer, touch or keyboard.

#### Film lists

- Add button: The page has one Add film list button, and plain guidance when you follow no list.

#### Media

- Episode list: Codec badges no longer appear beside each episode.

#### Playback

- Graphics card chart: The chart shows the last minute as soon as you open the page. A missing reading stays a gap.
- File conversion details: Open FFmpeg details with the arrow. Long encoder names wrap on phones. Alternate rows have a light tint instead of dividing lines.

#### Navigation and phones

- Expandable sections: Press anywhere on the heading row to open or close it. The arrow turns and the label stays the same.
- Detail rows: Read-only settings use alternate backgrounds. Plugin details line up with the heading.
- Reduced motion: Health buttons follow the motion setting of your device.
- Paused playback: Activity shows Paused when the player reports a pause. The web player sends this with its regular position update.
- Sidebar groups: Lines connect each open group to its pages. The pointer also shows which page you can select in light mode.
- Running now: An icon and a label above each title identify the activity. Playback uses cyan and downloads use lime.
- Progress: The activity panel names each download stage and shows a bar when the amount complete is known.
- Control header: Phones show the search field and a short form of the installed version.
- Control sidebar: The links start directly below the logo. The button that collapses the sidebar is below them.
- Card width: The title stays beside the artwork. Rows below it use the full card width, including download progress, actions and details.
- Touch targets: Buttons, filters and links in Control are easier to tap and no longer overlap.

#### Updates

- Full changelog: Each release lists every change below its short notes, closed until you open it.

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
