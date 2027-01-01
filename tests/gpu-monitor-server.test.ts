import { afterEach, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { boot, type Kernel } from "../apps/server/src/kernel.js";

const servingCap = "dev.tantalar.capability.serving";
const path = process.env.PATH;
let kernel: Kernel | undefined;
let root: string | undefined;

afterEach(async () => {
  process.env.PATH = path;
  await kernel?.shutdown();
  if (root) rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")("measures the graphics card from the start of the server until it stops, also without a viewer", async () => {
  root = mkdtempSync(join(tmpdir(), "tantalar-gpu-server-"));
  const log = join(root, "probes");
  writeFileSync(log, "");
  writeFileSync(join(root, "nvidia-smi"), `#!/bin/sh\necho probe >> "${log}"\necho "0, NVIDIA A2, 42, 5, 6, 100, 8192"\n`);
  chmodSync(join(root, "nvidia-smi"), 0o755);
  process.env.PATH = `${root}:${path}`;
  const probes = () => readFileSync(log, "utf8").split("\n").length - 1;

  kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: { server: { port: 0 }, jellyfin: { enabled: false },
    database: { dialect: "sqlite", sqlite: { path: join(root, "test.db") } } } });
  await kernel.supervisor.mount({ id: "dev.tantalar.plugin.serving", version: "0.1.0", protocolVersion: 1, provides: [servingCap], requires: [],
    subscriptions: [], entry: { command: `node ${resolve("plugins/serving/dist/plugin.js")}` } }, { stateFile: join(root, "serving.json") });
  const address = await kernel.listen("127.0.0.1", 0);
  const session = await kernel.auth.createSession(await kernel.auth.createUser("gpu-admin", "password-admin-1", "admin"));

  await vi.waitFor(() => expect(probes()).toBeGreaterThanOrEqual(3), { timeout: 20_000, interval: 50 });
  const response = await fetch(`${address}/api/v1/playback`, { headers: { cookie: `tantalar_session=${session.token}` } });
  const { gpu } = await response.json() as { gpu: { devices: { utilization: number; history: { value: number }[] }[] } };
  expect(gpu.devices).toHaveLength(1);
  expect(gpu.devices[0]!.utilization).toBe(42);
  // This is the first request, and the earlier readings are there.
  expect(gpu.devices[0]!.history.length).toBeGreaterThanOrEqual(2);

  await kernel.shutdown();
  kernel = undefined;
  const last = probes();
  await new Promise(done => setTimeout(done, 2_500));
  expect(probes()).toBe(last);
}, 45_000);
