# ADR-0019: Packages without Docker

Status: Accepted · 2026-12-25

## Context

Docker was the only way to run a release. Many people who keep films at home have a Mac or a Windows computer and no Docker.

## Decision

- Each release has one download for each system: a menu bar app for macOS, a taskbar app for Windows, and an archive for Linux that `install.sh` runs as a systemd service. Docker stays an equal choice.
- All of them contain the same server and the official Node.js runtime. The interface is the web page. The apps only start and stop the server, so there is one user interface to maintain.
- Packages and images do not contain 7-Zip, PAR2 or, outside the image, FFmpeg ([ADR-0016](0016-no-gpl-in-core-artifacts.md)). `packaging/tools.mjs` downloads the official builds to the user's computer at the first start. Each download is pinned by SHA-256. Wrong bytes stop the start. A missing network does not. One download has no pin: when a Windows computer has no WebView2, the installer gets it from Microsoft.
- The apps use Tauri. Its unmodified dependencies include five small MPL-2.0 packages, which are allowed in the apps. GPL packages stop the build. Each app contains the license texts in `APP-LICENSES.txt`.
- "Update now" replaces the program after a click of an administrator. It installs only a release with the signature of a key in `apps/server/src/update-feed.ts`. On macOS and Windows the app does the exchange. On Linux a systemd unit starts `packaging/update.mjs`, and `install.sh` of the new package does the rest. For an install as root that helper runs as root and does not trust the server: it uses only code and folders of root, reads the release itself, and never installs an older version. The server can only ask it to start.
- A home computer accepts connections from its own network. A computer with a public address accepts only itself, because the first visitor can create the administrator account.

## Consequences

- A tool update needs a new pinned version and hash in `packaging/tools.mjs`, for five systems.
- An installed version starts `packaging/install.sh --from <folder>` of a newer one, and reads its `update.json`. Both must stay compatible.
- There is no automatic way back. The old program and the copy of the database stay, and [Deploying Tantalar](../deploy.md#go-back-to-the-version-before) gives the steps.
- The names of the release files are a public contract. The website and the install scripts use them. See [Releasing Tantalar](../release.md).
