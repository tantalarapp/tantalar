# Your first Tantalar plugin in under 30 minutes

This guide builds a working out-of-process plugin from scratch. You never
need to read Tantalar core source. Everything here uses only the public
contract (`@tantalar/contracts`), the SDK (`@tantalar/plugin-sdk`), and the
conformance testkit (`@tantalar/testkit`).

Prerequisites: Node 22 and pnpm 11.

## 0. Scaffold (2 minutes)

Create a directory anywhere outside the Tantalar repository:

```
my-weather/
  package.json
  pnpm-workspace.yaml
  tsconfig.json
  manifest.json
  src/plugin.ts
  test/conformance.test.ts
```

`package.json`:

```json
{
  "name": "dev.example.weather",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "packageManager": "pnpm@11.22.0",
  "bin": { "weather-plugin": "./dist/plugin.js" },
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "test": "vitest run"
  },
  "dependencies": {
    "@tantalar/plugin-sdk": "^0.1.0",
    "@tantalar/contracts": "^0.1.0",
    "@tantalar/testkit": "^0.1.0"
  },
  "devDependencies": {
    "@types/node": "^24.0.0",
    "typescript": "^5.9.0",
    "vitest": "^3.2.0"
  }
}
```

`pnpm-workspace.yaml`:

```yaml
packages:
  - "."
allowBuilds:
  esbuild: true
```

The version ranges above are for external consumers. Inside the Tantalar
monorepo, replace them with `workspace:*`.

> **The `@tantalar/*` packages are not on npm yet**, so `pnpm install` fails
> outside the Tantalar repository. Until they are, clone the repository, run
> `pnpm install` and `pnpm typecheck` in it, and create this folder there as
> `plugins/my-weather`. Leave out `pnpm-workspace.yaml`: the repository has its
> own.

`tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"],
    "outDir": "dist",
    "rootDir": "src"
  },
  "include": ["src"]
}
```

Inside the Tantalar monorepo, a plugin can instead extend
`../../tsconfig.base.json` and keep only `outDir` and `rootDir` locally.

## 1. Manifest (3 minutes)

`manifest.json` — ids and capability names are reverse-DNS (ADR-0006):

```json
{
  "id": "dev.example.weather",
  "version": "0.1.0",
  "protocolVersion": 1,
  "provides": ["dev.example.capability.weather.current"],
  "requires": ["dev.tantalar.capability.event.emit"],
  "subscriptions": [],
  "entry": { "command": "node dist/plugin.js" }
}
```

Rules the loader enforces:

- `id` must be reverse-DNS and unique; a collision with a mounted plugin is
  rejected at mount.
- `protocolVersion` must equal the host's contract major (currently `1`).
  A mismatch is rejected before spawn.
- Only capabilities you declare in `provides` can be registered; only those
  in `requires` can be invoked. Undeclared use is refused.
- `entry.command` must be `node`, a space, and a script path inside the
  package (`node dist/plugin.js`). The server starts no other command. A path
  escaping the package root is rejected.

## 2. Plugin source (7 minutes)

`src/plugin.ts`:

```ts
import { runPlugin, definePlugin, type PluginDefinition } from "@tantalar/plugin-sdk";
import { PROTOCOL_VERSION, validateManifest } from "@tantalar/contracts";

const plugin: PluginDefinition = definePlugin({
  manifest: validateManifest({
    id: "dev.example.weather",
    version: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    provides: ["dev.example.capability.weather.current"],
    requires: ["dev.tantalar.capability.event.emit"],
    subscriptions: [],
    entry: { command: "node dist/plugin.js" },
  }),
  mount(ctx) {
    ctx.log("info", "weather mounted");
  },
  unmount(ctx) {
    ctx.log("info", "weather unmounted");
  },
  handlers: {
    "dev.example.capability.weather.current": async (_op, payload) => {
      const city = (payload.city as string) ?? "london";
      return { city, tempC: 18 }; // fixture — replace with a real fetch
    },
  },
});

runPlugin(plugin);
```

That is the whole plugin. `runPlugin` implements the control-channel framing
(handshake, mount, unmount, ping, call, emit, invoke, introspect) so you
never touch protocol code. The plugin runs in its own process; a crash is
isolated and restarted under the supervisor's policy.

Tantalar talks to the plugin through its standard input and output, so do not
print to standard output. It does not keep `ctx.log` messages yet. It does not
call `unmount` yet: it stops a plugin with `SIGTERM`, and with `SIGKILL` if the
process still runs 3 seconds later.

A handler also gets an optional third argument, `reportProgress`. Importer
plugins call it during long `import`, `review-import` and `register-existing`
work with `{ phase, bytes, totalBytes }`. The phase is `hashing`, `copying`,
`verifying` or `recycling` (a copy of the replaced file), in that order. `bytes` is the absolute count for the current
phase and starts again when the phase changes. Core holds each report in
memory only. The importer call fails after 30 minutes without new progress,
not 30 minutes in total. Handlers that ignore the argument work unchanged.

## 3. Conformance-test it locally (5 minutes)

Add `test/conformance.test.ts`:

```ts
import { it, expect } from "vitest";
import { runConformanceSuite } from "@tantalar/testkit";

it("passes the Tantalar conformance suite", async () => {
  const report = await runConformanceSuite({ packageDir: new URL("..", import.meta.url).pathname });
  expect(report.failed).toBe(0);
}, 60_000);
```

Run `pnpm install && pnpm build && pnpm test`. The suite
mounts your plugin as a real child process and checks the manifest, the
handshake, one call to each capability, the health check, and unmount and
remount. Third-party plugins ship this same suite green.

## 4. Package it (5 minutes)

A package must contain everything that the plugin needs, and the packer
refuses the links in a `node_modules` folder that pnpm made. So bundle the
plugin and its dependencies into one file, in a folder of its own:

```sh
mkdir -p weather-package
cp manifest.json weather-package/
pnpm dlx esbuild@0.28.2 src/plugin.ts --bundle --platform=node --format=esm --outfile=weather-package/dist/plugin.js
```

Then pack and inspect that folder with the tool in the Tantalar repository.
From `plugins/my-weather` its path is `../../scripts/plugin-package.mjs`:

```sh
node ../../scripts/plugin-package.mjs pack --dir ./weather-package --out ./weather-0.1.0.tpk
node ../../scripts/plugin-package.mjs inspect --archive ./weather-0.1.0.tpk
```

`inspect` prints the manifest, `"tier": "unlisted"` and `"fileCount": 2`. The
tool does not overwrite a file. [Plugin packages](../plugin-packages.md)
describes the format and its limits.

## 5. Install, disable, update (5 minutes)

Every installed plugin has the same access to the computer as Tantalar. Use a
test server that you installed from a release. A server that runs from your
clone refuses the package, because it treats each folder in `plugins/` as a
built-in plugin.

1. Open **Control → Plugins** and select **Import plugin**.
2. Choose `weather-0.1.0.tpk` and select **Preview**. The preview shows the id,
   the version, **Unlisted** and the capabilities.
3. Tick **I trust this plugin's author and accept full access**, then select
   **Install**.

The list shows the plugin as **Healthy**. Its **More** menu has **Update**,
**Disable** and **Uninstall**. To update, raise `version` in `manifest.json`
and in `src/plugin.ts`, bundle and pack again, then select **Update**. After an
update the menu also has **Roll back**.

## 6. Done — checklist

- [ ] `pnpm build` compiles clean
- [ ] conformance suite green against your package
- [ ] `inspect` prints the package with `"tier": "unlisted"`
- [ ] **Control → Plugins** shows it **Healthy**
- [ ] **Disable** stops it; **Enable** starts it again
