# Plugin packages

A package is a gzip-compressed tar archive (`.tpk`). Its root contains
`manifest.json`. The manifest uses `validateManifest` from `@tantalar/contracts`.
The server requires the current `PROTOCOL_VERSION`. Existing manifests need no
new fields. Packages contain their runtime dependencies and built assets.
The CLI does not run builds, package hooks, or plugin code.

## Archive checks and staging

Only regular files and directories are accepted. Paths are relative, NFC, and
use `/`. Absolute paths, `..`, backslashes, empty or dot components, control
characters, Windows device names, and trailing spaces or dots are rejected.
Duplicate paths, case duplicates, and conflicting parent paths are rejected.
Symbolic links, hard links, devices, FIFOs, and other special entries are rejected.
A `node_modules` folder that pnpm made contains symbolic links, so bundle the
dependencies into the entry script.
Local entry paths must exist within the package. Bare commands remain PATH commands,
as in the SDK directory loader. Entry commands and args cannot contain absolute
paths or traversal.

Default limits are configurable through `PluginPackageOptions.limits`:

| Limit | Default |
| --- | ---: |
| Compressed input | 32 MiB |
| Total file bytes | 128 MiB |
| Individual file bytes | 32 MiB |
| Files and explicit directories | 4,096 |
| Path length, UTF-8 bytes | 240 |
| Decompressed tar, including metadata and padding | 136 MiB |

All limits include the signature file. The decompressed limit also bounds PAX
and GNU metadata. Reading verifies the complete input before extraction.
Inspection retains file bytes in bounded memory. Extraction creates a private
`plugin-*` directory inside a caller-owned staging root. The caller must prevent
hostile changes to that root. Files use mode `0600`; directories use `0700`.
Ownership, executable permissions, setuid bits, and timestamps are discarded.
Use an interpreter for local entry scripts. The caller removes successful staging
directories after use. Failed extraction removes its staging directory.

## Digest

1. Exclude only the root `tantalar-signature.json` file.
2. For each regular file, calculate SHA-256 over its exact bytes.
3. Create a pair: `[path, lowercaseHexFileHash]`.
4. Sort pairs by the UTF-8 bytes of the path, in ascending order.
5. Encode the array of pairs with `JSON.stringify`, without whitespace.
6. Calculate SHA-256 over those UTF-8 JSON bytes. Use lowercase hexadecimal.

Directories, archive order, and tar metadata do not affect the digest.
Executable archive permissions appear in inspection facts. The signature does
not protect those permissions, and extraction does not preserve them.

## Signature and tiers

The optional root `tantalar-signature.json` contains exactly these fields:

```json
{"formatVersion":1,"pluginId":"org.example.plugin.demo","pluginVersion":"1.0.0","tier":"community","digest":"<64 lowercase hex characters>","keyId":"tantalar-community-v1","signature":"<base64 Ed25519 signature>"}
```

The signature covers UTF-8 bytes from `JSON.stringify` of the first six fields,
in the exact order shown. It excludes the `signature` field. Ed25519 signs these
statement bytes directly, through `node:crypto` with a null algorithm.

The host selects public keys from `apps/server/src/plugin-signing-keys.ts`.
It holds the approved Official (`tantalar-official-v1`) and Community
(`tantalar-community-v1`) Ed25519 public keys.
Packages cannot supply trusted keys. No private key belongs in this repository.

| Result | Rule |
| --- | --- |
| Official | Valid signature from a key restricted to `official` |
| Community | Valid signature from a key restricted to `community` |
| Unlisted | Signature file is absent |

An Official key may sign only `official`. A Community key may sign only
`community`. Only Official packages may use `dev.tantalar.*` IDs.
A present but invalid signature always rejects the package. Unknown keys,
unconfigured keys, statement mismatches, and signature failures cause rejection.
A review covers one digest. Any content change requires a new signature.
All installed plugins receive full access. Tiers describe author trust.
The install preview says “Reviewed by Tantalar” for a Community package. Installation uses the local upload in Control → Plugins.

## Maintainer CLI

Run `pnpm typecheck` once to build the modules. Then use:

```sh
node scripts/plugin-package.mjs keygen --private /secure/official.pem --public /secure/official.pub.pem
node scripts/plugin-package.mjs pack --dir ./prepared-plugin --out ./plugin.tpk
node scripts/plugin-package.mjs sign --archive ./plugin.tpk --key /secure/official.pem --tier official --key-id tantalar-official-v1 --out ./plugin-signed.tpk
node scripts/plugin-package.mjs inspect --archive ./plugin-signed.tpk
```

Output files must not exist. Key output directories must exist outside Git
checkouts. The private key uses mode `0600`. Use `--tier community --key-id tantalar-community-v1`
for Community signing. Do not sign a package that already contains a signature.
Start from an unsigned archive for each review.

Offline testing can select a public key explicitly:

```sh
node scripts/plugin-package.mjs inspect --archive ./plugin-signed.tpk --trust-public-key /secure/test.pub.pem --trust-key-id test-key --trust-tier community
```

This override changes trust for that CLI command only. It does not configure the
server. Upload handlers must never accept a client-supplied trust store.
Inspection returns the manifest, tier, digest, file count, total file bytes,
entry command, capabilities, native addon paths, and executable archive paths.
No command fetches a repository, installs a package, or starts a server.

## Installation and durable state

Control → Plugins accepts local `.tpk` uploads only. No route fetches URLs.
All mutations require an administrator session and the CSRF token.

- `POST /api/v1/plugins/uploads` accepts `application/octet-stream`, up to 32 MiB.
  It returns verified package facts and an opaque install token.
- Tokens belong to the uploading administrator. They expire after 15 minutes.
  A confirm attempt consumes the token, including a failed attempt.
- `POST /api/v1/plugins/install` accepts `{ token, acknowledgeUnlisted }`.
  Unlisted packages require `acknowledgeUnlisted: true`. Confirmation verifies
  the bytes again and rejects content changes since preview.
- One inspection, extraction, or installation action runs at a time. Conflicts
  return HTTP 409. At most eight uploads can await confirmation.
- `POST /api/v1/plugins/:id/actions` accepts `enable`, `disable`, `rollback`,
  `restart`, or `uninstall`. Uninstall requires `confirmed: true` when mounted
  consumers require a capability supplied by the plugin. The detail endpoint
  returns this service impact before confirmation.

The runtime data directory contains private `plugin-uploads/` staging files
and `installed-plugins/<id>/<digest>-<nonce>/` extracted files. The installer
never writes to shipped `plugins/`. A package cannot use a shipped or configured
plugin ID, even with an Official signature. Installed entries must use
`node <relative script>`. Arguments follow the script. Installed files receive
no first-party credential environment grants.

The core document owner `dev.tantalar.core.plugin-installations`, key `installed`,
stores the current version, manifest, tier, digest, path, enable state, install
time, administrator, and one previous version. No YAML edit or migration occurs.
Boot merges these records into the desired plugin set. Boot verifies file bytes,
manifest identity, and signatures before mounting. Failed verification leaves
the package unmounted, records its failure, and adds an audit row.

Updates start the new process before stopping the old process. A startup failure
keeps the original process and desired record. A successful update retains its
previous version for rollback. Rollback verifies the retained files first.
Uninstall removes desired state and both installed versions. Upload previews,
installation actions, failed updates, and boot verification failures enter the
audit log with identity and digest facts. Audit rows contain no package bytes.

Plugins have full access under the server's operating-system identity. Package
verification detects changes before mounting; it does not restrict running code.
