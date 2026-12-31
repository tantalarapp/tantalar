// Offline checks for the optional private playback packaging
// (docker/compose.tailscale.yml, docker/private-playback/*,
// docs/guides/private-playback.md). Nothing here starts a container, registers
// a Tailscale node or opens a port outside 127.0.0.1.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

const hasCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;
const hasCaddy = spawnSync("caddy", ["version"], { encoding: "utf8" }).status === 0;

// Dummy values only. 192.0.2.0/24 is a documentation range.
const SETTINGS = {
  TANTALAR_PLAYBACK_SUBNET: "172.31.240.0/24",
  TANTALAR_PLAYBACK_APP_IP: "172.31.240.10",
  TANTALAR_PLAYBACK_PROXY_IP: "172.31.240.2",
  TANTALAR_PLAYBACK_HOST: "tantalar-play.example.org",
  TANTALAR_CONTROL_BIND: "192.0.2.10",
  POSTGRES_PASSWORD: "dummy-postgres-password",
  TANTALAR_DB_HOST_PATH: "/mnt/cache/appdata/tantalar/db",
  TANTALAR_CONFIG_HOST_PATH: "/srv/tantalar/config",
};

type Service = {
  ports?: Array<{ host_ip?: string; published?: string; target: number }>;
  networks?: Record<string, { ipv4_address?: string } | null>;
  network_mode?: string;
  volumes?: Array<{ type: string; source?: string; target: string; bind?: { create_host_path?: boolean } }>;
  environment?: Record<string, string>;
  cap_add?: string[];
  cap_drop?: string[];
  privileged?: boolean;
  security_opt?: string[];
  tmpfs?: string[];
  devices?: unknown[];
  read_only?: boolean;
  user?: string;
  image?: string;
};
type Rendered = {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; ipam?: { config?: Array<{ subnet?: string }> } }>;
};

const BASES: Record<string, string[]> = {
  sqlite: ["docker/compose.sqlite.yml"],
  postgres: ["docker/compose.postgres.yml"],
  unraid: ["docker/compose.sqlite.yml", "docker/compose.unraid.yml"],
};

let envDir = "";
function compose(files: string[], options: { profile?: boolean; env?: Record<string, string> } = {}) {
  const args = ["compose", "-p", "tantalar-packaging-test", "--env-file", join(envDir, "empty.env")];
  for (const file of files) args.push("-f", join(root, file));
  if (options.profile) args.push("--profile", "private-playback");
  args.push("config", "--format", "json");
  // A clean environment: no operator variables from the shell leak into the render.
  return spawnSync("docker", args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: envDir, ...(options.env ?? SETTINGS) },
  });
}
function render(files: string[], profile = false): Rendered {
  const result = compose(files, { profile });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout) as Rendered;
}

describe.skipIf(!hasCompose)("compose.tailscale.yml renders safely for every plan variant", () => {
  beforeAll(() => {
    envDir = mkdtempSync(join(tmpdir(), "tantalar-playback-check-"));
    writeFileSync(join(envDir, "empty.env"), "");
  });
  afterAll(() => rmSync(envDir, { recursive: true, force: true }));

  for (const [name, base] of Object.entries(BASES)) {
    for (const vpn of [false, true]) {
      const label = `${name}${vpn ? " + download VPN" : ""}`;
      const before = [...base, ...(vpn ? ["docker/compose.vpn.yml"] : [])];
      // SQLite and PostgreSQL add the host config folder; Unraid already maps /config.
      const hostConfig = name === "unraid" ? [] : ["docker/compose.host-config.yml"];
      const after = [...before, ...hostConfig, "docker/compose.tailscale.yml"];

      it(`${label}: Tantalar keeps its storage, privileges and original network`, () => {
        const original = render(before).services.tantalar!;
        const app = render(after, true).services.tantalar!;
        // Database and media mounts are unchanged; /config is a persistent host folder.
        const config = (service: Service) => service.volumes?.find((volume) => volume.target === "/config");
        const others = (service: Service) => (service.volumes ?? []).filter((volume) => volume.target !== "/config");
        expect(others(app)).toEqual(others(original));
        if (name === "unraid") {
          expect(config(app)).toEqual(config(original));
          expect(config(app)?.source).toBe("/mnt/user/appdata/tantalar/config");
        } else {
          expect(config(original)).toMatchObject({ type: "volume", source: "tantalar-config", target: "/config" });
          expect(config(app)).toMatchObject({ type: "bind", source: SETTINGS.TANTALAR_CONFIG_HOST_PATH });
          // Compose prints a true value in every version, but older versions leave a false one out.
          expect(config(app)?.bind?.create_host_path ?? false).toBe(false);
        }
        // The app gets the proxy address to check against remote.proxies at boot.
        expect(app.environment).toEqual({
          ...original.environment,
          TANTALAR_PLAYBACK_PROXY_IP: SETTINGS.TANTALAR_PLAYBACK_PROXY_IP,
        });
        // Download VPN privileges are neither added nor removed.
        expect(app.cap_add).toEqual(original.cap_add);
        expect(app.security_opt).toEqual(original.security_opt);
        expect(app.tmpfs).toEqual(original.tmpfs);
        expect(app.network_mode).toBeUndefined();
        // The default network keeps the gateway, DNS and the database.
        expect(Object.keys(app.networks ?? {}).sort()).toEqual(["default", "tantalar-playback"]);
        expect(app.networks?.["tantalar-playback"]?.ipv4_address).toBe(SETTINGS.TANTALAR_PLAYBACK_APP_IP);
      });

      it(`${label}: no wildcard host bindings remain`, () => {
        const app = render(after, true).services.tantalar!;
        expect(app.ports).toEqual([
          expect.objectContaining({ host_ip: SETTINGS.TANTALAR_CONTROL_BIND, published: "8790", target: 8790 }),
        ]);
        for (const port of app.ports ?? []) expect(port.host_ip).toMatch(/\S/);
      });

      it(`${label}: companions start only with the explicit profile`, () => {
        const services = Object.keys(render(after).services).sort();
        expect(services).not.toContain("tantalar-tailscale");
        expect(services).not.toContain("tantalar-playback-proxy");
        const withProfile = Object.keys(render(after, true).services);
        expect(withProfile).toEqual(expect.arrayContaining(["tantalar-tailscale", "tantalar-playback-proxy"]));
      });

      it(`${label}: companions are isolated and hold the least privilege`, () => {
        const rendered = render(after, true);
        const tailscale = rendered.services["tantalar-tailscale"]!;
        const proxy = rendered.services["tantalar-playback-proxy"]!;

        // Separate namespace from Tantalar; the proxy shares only the companion namespace.
        expect(tailscale.network_mode).toBeUndefined();
        expect(proxy.network_mode).toBe("service:tantalar-tailscale");
        expect(Object.keys(tailscale.networks ?? {}).sort()).toEqual(["tantalar-playback", "tantalar-tailscale-egress"]);
        expect(tailscale.networks?.["tantalar-playback"]?.ipv4_address).toBe(SETTINGS.TANTALAR_PLAYBACK_PROXY_IP);
        expect(rendered.networks["tantalar-playback"]?.internal).toBe(true);
        expect(rendered.networks["tantalar-playback"]?.ipam?.config?.[0]?.subnet).toBe(SETTINGS.TANTALAR_PLAYBACK_SUBNET);

        expect(tailscale.cap_add ?? []).toEqual([]);
        expect(proxy.cap_add).toEqual(["NET_BIND_SERVICE"]);
        for (const service of [tailscale, proxy]) {
          expect(service.ports ?? []).toEqual([]);
          expect(service.cap_drop).toEqual(["ALL"]);
          expect(service.privileged ?? false).toBe(false);
          expect(service.devices ?? []).toEqual([]);
          expect(service.security_opt).toContain("no-new-privileges:true");
          const sources = (service.volumes ?? []).map((volume) => `${volume.source ?? ""}:${volume.target}`);
          for (const source of sources) {
            expect(source).not.toMatch(/docker\.sock|\/config:|\/data:|\/sqlite|\/media|appdata|tantalar-data|tantalar-pg/);
          }
          for (const [key, value] of Object.entries(service.environment ?? {})) {
            expect(key).not.toMatch(/AUTHKEY|AUTH_KEY|CLIENT_SECRET|PASSWORD|SECRET|TOKEN/);
            expect(value).not.toMatch(/tskey-|dummy-postgres-password/);
          }
        }
        expect(tailscale.environment).toMatchObject({ TS_USERSPACE: "true", TS_ACCEPT_DNS: "false" });
        expect(tailscale.environment?.TS_EXTRA_ARGS ?? "").not.toMatch(/--ssh|exit-node|advertise-routes/);
        expect(tailscale.environment?.TS_ROUTES).toBeUndefined();
        expect(tailscale.volumes?.find((volume) => volume.target === "/var/lib/tailscale")?.type).toBe("volume");
        // Tailscale watches the folder of TS_SERVE_CONFIG, so the folder is mounted.
        expect(tailscale.environment?.TS_SERVE_CONFIG).toBe("/serve/serve.json");
        expect(tailscale.volumes?.find((volume) => volume.target === "/serve")).toMatchObject({
          type: "bind",
          source: join(root, "docker/private-playback/serve"),
          read_only: true,
        });
        expect(proxy.read_only).toBe(true);
        expect(proxy.user).toBe("65534:65534");
        expect(proxy.tmpfs?.sort()).toEqual(["/config:size=1m,uid=65534,gid=65534", "/data:size=1m,uid=65534,gid=65534"]);
        expect(proxy.environment).toEqual({
          TANTALAR_PLAYBACK_HOST: SETTINGS.TANTALAR_PLAYBACK_HOST,
          TANTALAR_PLAYBACK_UPSTREAM: `${SETTINGS.TANTALAR_PLAYBACK_APP_IP}:8096`,
        });
      });
    }
  }

  it("publishes a LAN playback port only with an explicit address and LAN overlay", () => {
    const files = [...BASES.unraid!, "docker/compose.tailscale.yml", "docker/compose.jellyfin-lan.yml"];
    const missing = compose(files);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("TANTALAR_JELLYFIN_LAN_BIND");
    const result = compose(files, { env: { ...SETTINGS, TANTALAR_JELLYFIN_LAN_BIND: "192.0.2.10", TANTALAR_JELLYFIN_LAN_PORT: "18097" } });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).services.tantalar.ports).toEqual([
      expect.objectContaining({ host_ip: "192.0.2.10", published: "8790", target: 8790 }),
      expect.objectContaining({ host_ip: "192.0.2.10", published: "18097", target: 8096 }),
    ]);
  });

  it("postgres: the database stays off the private bridge", () => {
    const rendered = render(
      [...BASES.postgres!, "docker/compose.vpn.yml", "docker/compose.host-config.yml", "docker/compose.tailscale.yml"],
      true,
    );
    expect(Object.keys(rendered.services.db?.networks ?? { default: null })).toEqual(["default"]);
  });

  it("refuses to render without each required setting", () => {
    for (const key of [
      "TANTALAR_PLAYBACK_SUBNET",
      "TANTALAR_PLAYBACK_APP_IP",
      "TANTALAR_PLAYBACK_PROXY_IP",
      "TANTALAR_PLAYBACK_HOST",
      "TANTALAR_CONTROL_BIND",
      "TANTALAR_CONFIG_HOST_PATH",
    ]) {
      const env: Record<string, string> = { ...SETTINGS };
      delete env[key];
      const files = [...BASES.sqlite!, "docker/compose.host-config.yml", "docker/compose.tailscale.yml"];
      const result = compose(files, { profile: true, env });
      expect(result.status, key).not.toBe(0);
      expect(result.stderr).toContain(key);
    }
  });

  it("the default and VPN Compose files render as before without the overlay", () => {
    const app = render([...BASES.sqlite!, "docker/compose.vpn.yml"]).services.tantalar!;
    expect(app.ports).toEqual([expect.objectContaining({ published: "8790", target: 8790 })]);
    expect(app.networks).toEqual({ default: null });
  });
});

describe("private playback templates", () => {
  const overlay = read("docker/compose.tailscale.yml");
  const serve = JSON.parse(read("docker/private-playback/serve/serve.json")) as {
    TCP: Record<string, { HTTPS?: boolean; HTTP?: boolean; TCPForward?: string }>;
    Web: Record<string, { Handlers: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>;
    AllowFunnel?: unknown;
  };
  const caddyfile = read("docker/private-playback/Caddyfile");

  it("hold no keys or secrets", () => {
    for (const text of [overlay, JSON.stringify(serve), caddyfile]) {
      expect(text).not.toMatch(/tskey-|TS_AUTHKEY|TS_CLIENT_SECRET|BEGIN [A-Z ]*PRIVATE KEY/);
    }
  });

  it("Serve offers HTTPS on 443 only, without Funnel, to the loopback proxy", () => {
    expect(Object.keys(serve.TCP)).toEqual(["443"]);
    expect(serve.TCP["443"]).toEqual({ HTTPS: true });
    expect(serve.AllowFunnel).toBeUndefined();
    expect(Object.keys(serve.Web)).toEqual(["${TS_CERT_DOMAIN}:443"]);
    expect(serve.Web["${TS_CERT_DOMAIN}:443"]!.Handlers).toEqual({ "/": { Proxy: "http://127.0.0.1:18096" } });
  });

  it("Caddy listens on loopback only, with no administration endpoint", () => {
    expect(caddyfile).toMatch(/^\s*admin off$/m);
    expect(caddyfile).toMatch(/^\s*auto_https off$/m);
    const binds = [...caddyfile.matchAll(/^\s*bind (\S+)$/gm)].map((match) => match[1]);
    expect(binds.length).toBeGreaterThan(0);
    expect(new Set(binds)).toEqual(new Set(["127.0.0.1"]));
    expect(caddyfile).not.toMatch(/^\s*log\s*\{?$/m); // no access log
  });
});

// Start the real Caddyfile on loopback against a local stand-in for the
// Jellyfin listener, then check host matching, header handling and log redaction.
describe.skipIf(!hasCaddy)("loopback Caddy proxy behaviour", () => {
  const HOST = SETTINGS.TANTALAR_PLAYBACK_HOST;
  const SECRETS = ["tok-query-1f2e3d", "tok-header-4c5b6a", "tok-auth-7a8b9c", "cookie-0d1e2f", "viewer@example.com"];
  let upstream: Server;
  let upstreamPort = 0;
  let deadPort = 0;
  let caddy: ChildProcess;
  let deadCaddy: ChildProcess;
  let proxyPort = 0;
  let deadProxyPort = 0;
  let workDir = "";
  let deadLog = "";
  const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];

  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }

  function startCaddy(port: number, upstreamAddress: string, onLog?: (text: string) => void): ChildProcess {
    const file = join(workDir, `Caddyfile-${port}`);
    writeFileSync(file, read("docker/private-playback/Caddyfile").replaceAll(":18096", `:${port}`));
    const child = spawn("caddy", ["run", "--config", file, "--adapter", "caddyfile"], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: workDir,
        XDG_CONFIG_HOME: join(workDir, "config"),
        XDG_DATA_HOME: join(workDir, "data"),
        TANTALAR_PLAYBACK_HOST: HOST,
        TANTALAR_PLAYBACK_UPSTREAM: upstreamAddress,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.on("data", (chunk: Buffer) => onLog?.(chunk.toString()));
    child.stdout?.on("data", (chunk: Buffer) => onLog?.(chunk.toString()));
    return child;
  }

  function get(port: number, path: string, headers: Record<string, string>) {
    return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  async function waitFor(port: number) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await get(port, "/", { host: "probe.invalid" });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    throw new Error(`Caddy did not listen on ${port}`);
  }

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "tantalar-caddy-"));
    upstream = createServer((req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      const range = req.headers.range;
      if (range) {
        res.writeHead(206, { "content-range": "bytes 0-3/10", "content-length": "4" });
        res.end("data");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstream.address() as AddressInfo).port;
    deadPort = await freePort();
    proxyPort = await freePort();
    deadProxyPort = await freePort();
    caddy = startCaddy(proxyPort, `127.0.0.1:${upstreamPort}`);
    deadCaddy = startCaddy(deadProxyPort, `127.0.0.1:${deadPort}`, (text) => (deadLog += text));
    await waitFor(proxyPort);
    await waitFor(deadProxyPort);
  }, 20_000);

  afterAll(async () => {
    caddy?.kill("SIGTERM");
    deadCaddy?.kill("SIGTERM");
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
    rmSync(workDir, { recursive: true, force: true });
  });

  it("validates with the shipped settings", () => {
    const output = execFileSync("caddy", ["validate", "--config", join(root, "docker/private-playback/Caddyfile"), "--adapter", "caddyfile"], {
      env: { PATH: process.env.PATH ?? "", HOME: workDir, TANTALAR_PLAYBACK_HOST: HOST, TANTALAR_PLAYBACK_UPSTREAM: "172.31.240.10:8096" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(output).toContain("Valid configuration");
  });

  it("refuses an unexpected host name without contacting Tantalar", async () => {
    const before = seen.length;
    for (const host of ["other.example.org", "127.0.0.1", `${HOST}.evil.example`, ""]) {
      const response = await get(proxyPort, "/System/Info/Public", host ? { host } : {});
      expect(response.status, host).toBe(421);
    }
    expect(seen.length).toBe(before);
  });

  it("replaces forwarding fields and removes identity headers", async () => {
    const response = await get(proxyPort, "/System/Info/Public", {
      host: HOST,
      "x-forwarded-for": "203.0.113.7",
      "x-forwarded-proto": "http",
      "x-forwarded-host": "attacker.example",
      "x-forwarded-port": "80",
      "x-real-ip": "203.0.113.8",
      forwarded: "for=203.0.113.9;proto=http",
      "tailscale-user-login": SECRETS[4]!,
      "tailscale-user-name": "Viewer",
      "tailscale-user-profile-pic": "https://example.com/p.png",
      "tailscale-headers-info": "https://tailscale.com/s/serve-headers",
    });
    expect(response.status).toBe(200);
    expect(response.headers.server).toBeUndefined();
    expect(response.headers["cache-control"]).toBe("private, no-store");
    const headers = seen.at(-1)!.headers;
    expect(headers.host).toBe(HOST);
    expect(headers["x-forwarded-proto"]).toBe("https");
    expect(headers["x-forwarded-host"]).toBe(HOST);
    for (const name of [
      "x-forwarded-for",
      "x-forwarded-port",
      "x-real-ip",
      "forwarded",
      "tailscale-user-login",
      "tailscale-user-name",
      "tailscale-user-profile-pic",
      "tailscale-headers-info",
    ]) {
      expect(headers[name], name).toBeUndefined();
    }
  });

  it("passes range requests and Jellyfin credentials through to Tantalar", async () => {
    const response = await get(proxyPort, "/Videos/1/stream?static=true", {
      host: HOST,
      range: "bytes=0-3",
      "x-emby-token": "abc",
    });
    expect(response.status).toBe(206);
    expect(response.headers["content-range"]).toBe("bytes 0-3/10");
    expect(response.body).toBe("data");
    expect(seen.at(-1)!.headers.range).toBe("bytes=0-3");
    expect(seen.at(-1)!.headers["x-emby-token"]).toBe("abc");
  });

  it("keeps credentials, identities and stream URLs out of error logs", async () => {
    const response = await get(deadProxyPort, `/Videos/1/stream.mkv?api_key=${SECRETS[0]}&static=true`, {
      host: HOST,
      "x-emby-token": SECRETS[1]!,
      authorization: `MediaBrowser Token="${SECRETS[2]}"`,
      cookie: `tantalar_session=${SECRETS[3]}`,
      "tailscale-user-login": SECRETS[4]!,
    });
    expect(response.status).toBe(502);
    // Give Caddy a moment to write the error entry.
    for (let attempt = 0; attempt < 40 && !/"level":"error"/.test(deadLog); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(deadLog).toMatch(/"level":"error"/);
    for (const secret of SECRETS) expect(deadLog).not.toContain(secret);
    expect(deadLog).not.toContain("/Videos/1/stream");
  });
});

describe("private playback guide", () => {
  const guide = read("docs/guides/private-playback.md");

  it("is linked from the Jellyfin client guide", () => {
    expect(read("docs/guides/jellyfin-clients.md")).toContain("private-playback.md");
  });

  it("requires the host file, the denial check and an explicit profile before enabling", () => {
    const hostFile = guide.search(/^## 3\. Write the host file/m);
    expect(guide.indexOf("remote:")).toBeGreaterThan(hostFile);
    const denial = guide.search(/## 4\. Confirm denial/);
    const profile = guide.indexOf("--profile private-playback up");
    const enable = guide.search(/Set `enabled: true` under `remote\.jellyfin`/);
    expect(hostFile).toBeGreaterThan(-1);
    expect(denial).toBeGreaterThan(hostFile);
    expect(profile).toBeGreaterThan(denial);
    expect(enable).toBeGreaterThan(profile);
    expect(guide).toMatch(/403/);
    expect(guide).toMatch(/unknown config key: remote/);
  });

  it("says that only the host firewall stops a companion from opening Control, and keeps the rule after a restart", () => {
    const enable = guide.search(/^## 8\. Enable playback/m);
    const introduction = guide.slice(0, guide.search(/^## How it fits together/m));
    expect(introduction).toMatch(/Only a firewall rule on the host, or Control on `127\.0\.0\.1`, stops this/);
    // The rule names the network of the Compose file, which stays the same when Docker creates it again.
    const network = /com\.docker\.network\.bridge\.name: (\S{1,15})$/m.exec(read("docker/compose.tailscale.yml"))?.[1];
    expect(network).toBeTruthy();
    const rule = guide.search(new RegExp(`^set -- PREROUTING -i ${network} -p tcp .*--dports 8790.* -j DROP$`, "m"));
    const permanent = guide.search(/systemctl enable --now tantalar-companion-firewall/);
    expect(rule).toBeGreaterThan(-1);
    expect(permanent).toBeGreaterThan(rule);
    expect(enable).toBeGreaterThan(permanent);
    expect(read("docker/compose.tailscale.yml")).toMatch(/host firewall rule/);
  });

  it("documents rollback that keeps data volumes", () => {
    const rollback = guide.slice(guide.search(/## Roll back/));
    expect(rollback.length).toBeGreaterThan(200);
    expect(rollback).toMatch(/enabled: false/);
    expect(rollback).toMatch(/rm -s|stop/);
    expect(rollback).not.toMatch(/down -v|volume rm/);
    expect(rollback).toMatch(/Never remove/);
  });
});
