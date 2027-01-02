# Releasing Tantalar

Current release: **0.1.1 Alpha** (`0.1.1-alpha.20270102.1883`).

Status: **pre-release**. Alpha releases can change configuration and data
formats between versions. Back up before every upgrade (see [deploy.md](deploy.md)).

## Versions

The root `package.json` is the release source of truth. It contains the SemVer
value, human label, and release channel. Derived app manifests, image defaults,
and documentation markers must pass `pnpm run version:check`.
Plugin manifest versions remain independent because plugins have separate
compatibility and release lifecycles.

An alpha has the version `0.1.0-alpha.<date>.<build>`, for example `0.1.0-alpha.20261225.1307`:

- The date is the day of the release in UTC.
- The build is the number of the release commit on `main`. It always goes up, so an installed copy knows which of two versions is newer.
- People see the label `0.1.0 alpha.20261225.1307`. The README and the guides name only the line, "0.1.0 Alpha".

The release tools set the date and the build. A version between two releases has only the line, `0.1.0-alpha`, or the version of the last release.

```sh
pnpm version:set <semver> "<human label>" <channel>
pnpm run version:check
```

`version:set` also gives the section "Unreleased" in the [release notes](release-notes.md) its version. The app shows these notes before an update, so write them in plain words. A release without a section, without "Changes" or without a "Full changelog" stops. The full changelog holds every change that a person can notice, in groups. The app, the guides and the GitHub release show it closed below the short list.

A version with a prerelease suffix is published
as a GitHub prerelease when a stable version exists. Until then, each new alpha
is the "latest" release: the install commands, the website downloads and the
`:latest` image use it.

## Tags

Each release is one commit on `main` with an annotated tag `v<semver>`,
including the prerelease suffix. A tag never moves. A correction gets a new build, and so a new tag.

## What a release publishes

The release workflow runs these steps for a `v*` tag on the current commit of `main`.

Steps 1 to 4 run at the same time. Step 5 starts when all of them passed.

1. Runs CI and tests the documentation from the commit in [the docs lock](../docs-site/docs-lock.json). CI also makes the SBOM and the dependency license report.
2. Checks that the [signing key](#the-release-file) and the release notes of this version are there. Without them, nothing is published.
3. Builds the [downloads](#downloads) for macOS, Windows and Linux. It installs, updates and removes each one on its own system.
4. Builds the Docker image for AMD64 and ARM64 and [tests it in temporary installations](../scripts/test-release-image.sh).
5. Pushes the tested images to `ghcr.io/tantalarapp/tantalar:<version>`, [compressed with zstd](../scripts/push-image.sh). The tags `<version>-amd64` and `<version>-arm64` hold the two parts of this image.
6. Confirms that the public image manifest matches the digest from the push.
7. Publishes the tested guides and verifies the version, app commit and docs commit at `docs.tantalar.app/release.json`.
8. Signs the release file. Updates `:latest` when this is the latest release. GitHub then publishes the release with its [notes](release-notes.md), the downloads, the release file, the SBOM and the license report.
9. Publishes the website, when it is switched on. Fetches each download as a visitor does, and compares its checksum.

In parallel with step 9, the `docker-hub` job copies both architectures from the verified image and checks the public digest. It updates `latest` only when the source still points to this release. If the copy fails, correct the registry problem and rerun the failed job in GitHub Actions. The published downloads remain available.

## Downloads

The website and the install commands use these exact names at `https://github.com/tantalarapp/tantalar/releases/latest/download/`. Do not change them.

| File | For |
|---|---|
| `Tantalar-mac.dmg` | macOS 11 or later, Apple and Intel |
| `Tantalar-windows.exe` | 64-bit Windows |
| `tantalar-linux-x64.tar.gz`, `tantalar-linux-arm64.tar.gz` | `install.sh` on Linux |
| `install.sh`, `install.ps1` | The one-line installers |
| `compose.yml` | Docker Compose |
| `SHA256SUMS` | The checksums that the installers check |
| `update.json` | The signed [release file](#the-release-file) for **Control → System → Updates** |

To build and test one on your own computer:

```sh
pnpm install && pnpm run build && pnpm --filter @tantalar/web run build
node packaging/build.mjs linux-x64        # or linux-arm64, darwin-universal, win32-x64
node packaging/test-package.mjs artifacts/packages/server-linux-x64
node packaging/build-desktop.mjs          # on macOS or Windows, after build.mjs; needs Rust
```

macOS warns about a downloaded app without an Apple signature. The workflow signs and notarizes the app when these secrets exist: `APPLE_CERTIFICATE` (a Developer ID certificate as base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_API_ISSUER`, `APPLE_API_KEY` and `APPLE_API_KEY_FILE` (the text of the `.p8` key). The install command shows no warning in either case.

## The release file

Each installed Tantalar reads `update.json` one time a day, if the administrator did not turn the check off. The file has the version, the notes of this version and of at most 20 older ones, each with its full changelog, and the size and SHA-256 of each download. When the file gets larger than 256 KB, the oldest versions lose their full changelog. An Ed25519 signature covers all of it. An installed copy accepts only a file that a key in `RELEASE_KEYS` signed ([`update-feed.ts`](../apps/server/src/update-feed.ts)). `SHA256SUMS` cannot do this, because it comes from the same place as the downloads.

| Key | Where the private half is |
|---|---|
| `tantalar-release-v1` | The secret `RELEASE_SIGNING_KEY` in the GitHub environment `release-signing`, and an offline copy |
| `tantalar-release-spare-v1` | Only offline. It is never in GitHub |

The secret is a private Ed25519 key in PEM form, or its PKCS#8 bytes in base64. [`scripts/update-feed.mjs`](../scripts/update-feed.mjs) finds the public half by itself, so the spare key needs no other setting. It never prints a key.

```sh
node scripts/update-feed.mjs --check                                         # the notes of this version
node scripts/update-feed.mjs --check --key-env RELEASE_SIGNING_KEY           # and the key
node scripts/update-feed.mjs <folder> --verify                               # a finished release file and its downloads
```

**The key is lost.** Put the spare key in `RELEASE_SIGNING_KEY` and release. Installed copies already trust it. In the same release, replace `tantalar-release-v1` in `RELEASE_KEYS` with a new key.

**The key leaked.** A person with the key can sign a release that installed copies accept, but it reaches them only from the release page of this repository.

1. Delete the secret `RELEASE_SIGNING_KEY`. Find out if the person could also change the releases, and stop that access first.
2. Compare each published release with its workflow run. Delete a release that you did not make.
3. Make a new key pair. Remove the leaked key from `RELEASE_KEYS` and add the new public key with a new name. Keep the spare key in the list.
4. Release that version, signed with the spare key. Installed copies do not know the new key yet.
5. Use the new key from the next release on. A copy that skipped the version of step 4 does not accept it. Tell those people to run the install command again.
6. Say in the release notes and in a security advisory which versions still trust the leaked key.

**The spare key leaked.** Do the same with the names exchanged: the next release is signed with `tantalar-release-v1`, and its `RELEASE_KEYS` has a new spare key.

## Tests

The container tests cover a clean SQLite installation and an upgrade from the most recent published GitHub release, including prereleases.
They check the migration history, database integrity and administrator login. They restore a backup into an empty database and repeat these checks.
The image test downloads a generated video with the bundled NNTP client. It writes the file to the library, runs a scan and checks playback bytes.
The source tests exercise the queue and automatic import for movies and episodes.
The test containers have no external network or published ports. One check uses the network: it downloads 7-Zip and PAR2 as a first start does. The script removes the containers and volumes on exit.
CI also tests PostgreSQL migrations and browser playback.
The workflow rejects a second publication of a version that already has a GitHub release.

The first image of this repository can be private. Then step 6 stops the release. An organization owner opens the [package settings](https://github.com/orgs/tantalarapp/packages/container/tantalar/settings), changes the visibility to public and runs the failed job again. This is necessary one time.
If publication stops after the image push, the registry can contain an image without a GitHub release.
Use the documentation for your installed version. During alpha, the website covers only the latest release.

The image tag and the Git tag always name the same version. Each image carries
`org.opencontainers.image.revision` with the tagged commit.

## Rollback

Redeploy the previous immutable tag and restore the pre-upgrade backup
([deploy.md](deploy.md)). Migrations are forward-only by design.
