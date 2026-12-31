import { boot, dumpConfig, loadServerConfig } from "./kernel.js";
import { formatStartupBanner } from "./version.js";

// Containers supply the host config layer (bind address, port, DB dialect)
// via TANTALAR_CONFIG_FILE pointing at a YAML file (see Dockerfile entrypoint).
const options = process.env["TANTALAR_CONFIG_FILE"] ? { hostFile: process.env["TANTALAR_CONFIG_FILE"] } : {};

const args = process.argv.slice(2);
const dumpIdx = args.indexOf("--dump-config");
if (dumpIdx >= 0) {
  const { config } = await loadServerConfig(options);
  process.stdout.write(dumpConfig(config));
  process.exit(0);
}

const kernel = await boot(options);
const addr = await kernel.listen();
const bindHost = (kernel.config.config.server as { host?: string } | undefined)?.host;
process.stdout.write(formatStartupBanner(addr, process.env, bindHost));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    void kernel.shutdown().then(() => process.exit(0));
  });
}
