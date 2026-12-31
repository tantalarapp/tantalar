/**
 * Private remote access: the root gate on Control and on the
 * Jellyfin listener, discovery through a proxy, sign-in throttling, gateway
 * detection and boot validation. Fastify injection sets the immediate peer
 * with `remoteAddress`; forwarding headers never change the decision.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { get } from "node:http";
import { connect, createServer } from "node:net";
import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import { migrate, openDatabase, type Db } from "@tantalar/db";
import { DISABLED_REMOTE_POLICY, RemoteConfigError, type RemotePolicy } from "@tantalar/config";
import { AuthService } from "../apps/server/src/auth.js";
import { EventBus } from "../apps/server/src/events.js";
import { ServiceContainer } from "../apps/server/src/container.js";
import type { Supervisor } from "../apps/server/src/supervisor.js";
import { buildServer } from "../apps/server/src/http.js";
import { DeviceTokenService } from "../apps/server/src/jellyfin/device-tokens.js";
import { buildJellyfinServer } from "../apps/server/src/jellyfin/server.js";
import type { CatalogSource } from "../apps/server/src/jellyfin/catalog.js";
import { RemoteAccess, hostGatewayAddresses } from "../apps/server/src/remote-access.js";
import { boot } from "../apps/server/src/kernel.js";
import { withoutHostPolicy } from "../apps/server/src/backups.js";
import { CapabilityNames } from "@tantalar/contracts";
import { cleanupTempDirectories, mkdtempSync } from "./support/temp-directory.js";

const PLAYBACK_PROXY = "172.30.0.10";
const CONTROL_PROXY = "172.30.0.11";
const PUBLIC_HOST = "media.example.test:8443";
const LAN_PEER = "192.168.1.20";
const DEVICE = 'MediaBrowser Client="Vitest", Device="Runner", DeviceId="device-1", Version="1.0.0"';

const policy = (enabled: boolean): RemotePolicy => ({
  proxies: [
    { address: PLAYBACK_PROXY, class: "remote", target: "jellyfin" },
    { address: CONTROL_PROXY, class: "lan", target: "control" },
  ],
  jellyfin: { enabled, publicUrl: `https://${PUBLIC_HOST}` },
  emby: { enabled: false, publicUrl: null },
  control: { enabled: false, publicUrl: null },
});

const source: CatalogSource = {
  libraries: async () => [],
  catalog: async () => [],
  probe: () => undefined,
  serving: () => null,
};

let db: Kysely<Db>;
let auth: AuthService;
let clock = Date.parse("2026-12-21T10:00:00.000Z");
const warnings: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  db = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-remote-")), "r.db") });
  await migrate(db);
  auth = new AuthService(db);
  await auth.createUser("viewer", "viewer-password-1", "viewer");
});

afterAll(async () => {
  try {
    await db.destroy();
  } finally {
    cleanupTempDirectories();
  }
});

describe("Control refuses every registered proxy before any handler", () => {
  let control: FastifyInstance;
  let remote: RemoteAccess;

  beforeAll(async () => {
    remote = new RemoteAccess(policy(true));
    const supervisor = { list: () => [] } as unknown as Supervisor;
    // An empty user table: bootstrap and onboarding are open to local peers.
    const emptyDb = await openDatabase({ dialect: "sqlite", sqlitePath: join(mkdtempSync(join(tmpdir(), "tantalar-remote-ctl-")), "c.db") });
    await migrate(emptyDb);
    control = await buildServer({ auth: new AuthService(emptyDb), db: emptyDb, bus: new EventBus(emptyDb), supervisor,
      container: new ServiceContainer(), ready: () => true, remote });
    control.addHook("onClose", async () => emptyDb.destroy());
  });

  afterAll(async () => control.close());

  const requests = [
    { method: "GET", url: "/healthz" },
    { method: "GET", url: "/" },
    { method: "GET", url: "/assets/index.js" },
    { method: "GET", url: "/api/v1/bootstrap/status" },
    { method: "POST", url: "/api/v1/bootstrap/admin", payload: { username: "intruder", password: "intruder-password" } },
    { method: "PUT", url: "/api/v1/onboarding/preferences", payload: { mediaEnabled: true } },
    { method: "GET", url: "/api/v1/onboarding" },
    { method: "POST", url: "/api/v1/auth/login", payload: { username: "admin", password: "x" } },
    { method: "GET", url: "/api/v1/events/feed", headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } },
    { method: "GET", url: "/no/such/route" },
  ] as const;

  it("returns 403 for a playback proxy, a control proxy and an IPv4-mapped peer, with and without forwarding headers", async () => {
    const forwarded = { host: PUBLIC_HOST, "x-forwarded-for": LAN_PEER, "x-forwarded-proto": "https", "x-forwarded-host": PUBLIC_HOST };
    for (const peer of [PLAYBACK_PROXY, CONTROL_PROXY, `::ffff:${PLAYBACK_PROXY}`]) {
      for (const extra of [{}, forwarded, { host: "tantalar.local:8790" }]) {
        for (const request of requests) {
          const response = await control.inject({ ...request, headers: { ...("headers" in request ? request.headers : {}), ...extra }, remoteAddress: peer } as never);
          expect(response.statusCode, `${peer} ${request.method} ${request.url}`).toBe(403);
          expect(response.json()).toEqual({ error: "Forbidden" });
        }
      }
    }
    // The refused bootstrap request created no account.
    expect((await control.inject({ url: "/api/v1/bootstrap/status" })).json()).toEqual({ required: true });
  });

  it("refuses the public playback host from a direct peer, and keeps local and LAN requests working", async () => {
    expect((await control.inject({ url: "/healthz", remoteAddress: LAN_PEER, headers: { host: "media.example.test" } })).statusCode).toBe(403);
    expect((await control.inject({ url: "/healthz", remoteAddress: LAN_PEER, headers: { host: "tantalar.local:8790" } })).statusCode).toBe(200);
    // Forwarding headers from a direct peer are ignored, not trusted.
    expect((await control.inject({ url: "/api/v1/bootstrap/status", remoteAddress: LAN_PEER,
      headers: { "x-forwarded-for": PLAYBACK_PROXY, "x-forwarded-host": PUBLIC_HOST } })).statusCode).toBe(200);
    expect((await control.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect(remote.status("jellyfin").lastRequestAt).toBeNull();
  });

  it("refuses an absolute request for the public host even with a local Host header", async () => {
    await control.listen({ host: "127.0.0.1", port: 0 });
    const port = (control.server.address() as { port: number }).port;
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get({ host: "127.0.0.1", port, path: `https://${PUBLIC_HOST}/healthz`, headers: { host: "tantalar.local" } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    expect(status).toBe(403);
  });

  it("refuses an invalid socket address when proxy rules apply", async () => {
    expect((await control.inject({ url: "/healthz", remoteAddress: "unknown" })).statusCode).toBe(403);
    expect((await control.inject({ url: "/healthz", remoteAddress: "fe80::1%eth0" })).statusCode).toBe(200);
  });

  it("refuses the event feed upgrade on a real socket", async () => {
    // Loopback cannot be configured; this gate is built directly to classify the test socket as a proxy.
    const loopbackGate = new RemoteAccess({ ...policy(true), proxies: [{ address: "127.0.0.1", class: "remote", target: "jellyfin" }] });
    const supervisor = { list: () => [] } as unknown as Supervisor;
    const app = await buildServer({ auth, bus: new EventBus(db), supervisor, container: new ServiceContainer(), ready: () => true, remote: loopbackGate });
    try {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const port = (app.server.address() as { port: number }).port;
      // The refusal is a complete HTTP response and the server closes the socket.
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, "127.0.0.1", () => socket.write([
          "GET /api/v1/events/feed HTTP/1.1", "Host: tantalar.local", "Connection: Upgrade", "Upgrade: websocket",
          "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", "",
        ].join("\r\n")));
        let text = "";
        socket.on("data", (chunk) => { text += chunk.toString(); });
        socket.on("close", () => resolve(text));
        socket.on("error", reject);
      });
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1]);
      expect(status).toBe(403);
    } finally {
      await app.close();
    }
  });
});

describe("Jellyfin listener gate", () => {
  let enabledApp: FastifyInstance;
  let disabledApp: FastifyInstance;
  let enabled: RemoteAccess;
  let signIns = 0;

  beforeAll(async () => {
    const devices = new DeviceTokenService(db, auth);
    const counting = new Proxy(devices, {
      get(target, key, receiver) {
        if (key === "authenticateByName") return async (...args: Parameters<DeviceTokenService["authenticateByName"]>) => { signIns += 1; return target.authenticateByName(...args); };
        const value = Reflect.get(target, key, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    enabled = new RemoteAccess(policy(true), {
      now: () => clock,
      limits: { accountAttempts: 3, accountWindowMs: 60_000, proxyAttempts: 6, proxyWindowMs: 60_000 },
      log: { warn: (details) => warnings.push(details) },
    });
    const settings = { serverName: "Tantalar", reportedVersion: "10.10.7" };
    const identity = { serverId: "1".repeat(32), idKey: "2".repeat(64) };
    enabledApp = await buildJellyfinServer({ settings, identity, deviceTokens: counting, source, remote: enabled });
    disabledApp = await buildJellyfinServer({ settings, identity, deviceTokens: devices, source, remote: new RemoteAccess(policy(false)) });
  });

  afterAll(async () => {
    await enabledApp.close();
    await disabledApp.close();
  });

  const viaProxy = (app: FastifyInstance, url: string, headers: Record<string, string> = { host: PUBLIC_HOST }, peer = PLAYBACK_PROXY) =>
    app.inject({ url, remoteAddress: peer, headers });

  it("advertises the configured HTTPS origin through the accepted proxy and records the time", async () => {
    expect(enabled.status("jellyfin")).toEqual({ enabled: true, publicUrl: `https://${PUBLIC_HOST}`, lastRequestAt: null });
    for (const peer of [PLAYBACK_PROXY, `::ffff:${PLAYBACK_PROXY}`]) {
      const response = await viaProxy(enabledApp, "/System/Info/Public", { host: PUBLIC_HOST, "x-forwarded-proto": "https", "x-forwarded-host": PUBLIC_HOST, "x-forwarded-for": "192.0.2.7" }, peer);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ LocalAddress: `https://${PUBLIC_HOST}`, Id: "1".repeat(32) });
    }
    // Missing forwarding headers keep the request proxied, never local.
    expect((await viaProxy(enabledApp, "/System/Info/Public")).json().LocalAddress).toBe(`https://${PUBLIC_HOST}`);
    expect(enabled.status("jellyfin").lastRequestAt).toBe(new Date(clock).toISOString());
  });

  it("refuses a wrong host, forged forwarding headers and a control proxy", async () => {
    const refused = [
      { host: "172.30.0.5:8096" },
      { host: "media.example.test" },
      { host: "other.example.test:8443" },
      { host: PUBLIC_HOST, "x-forwarded-host": "evil.example" },
      { host: PUBLIC_HOST, "x-forwarded-host": `${PUBLIC_HOST}, evil.example` },
      { host: PUBLIC_HOST, "x-forwarded-proto": "http" },
    ];
    for (const headers of refused) {
      const response = await viaProxy(enabledApp, "/System/Info/Public", headers);
      expect(response.statusCode, JSON.stringify(headers)).toBe(403);
    }
    expect((await viaProxy(enabledApp, "/System/Info/Public", { host: PUBLIC_HOST }, CONTROL_PROXY)).statusCode).toBe(403);
    expect((await viaProxy(enabledApp, "/Users/AuthenticateByName", { host: PUBLIC_HOST }, CONTROL_PROXY)).statusCode).toBe(403);
  });

  it("refuses every registered peer while the playback route is disabled, with or without headers", async () => {
    for (const headers of [{}, { host: PUBLIC_HOST }, { host: PUBLIC_HOST, "x-forwarded-proto": "https", "x-forwarded-host": PUBLIC_HOST }]) {
      for (const url of ["/System/Info/Public", "/System/Ping", "/Users/Public", "/missing"]) {
        expect((await disabledApp.inject({ url, remoteAddress: PLAYBACK_PROXY, headers })).statusCode, url).toBe(403);
      }
    }
    expect((await disabledApp.inject({ method: "POST", url: "/Users/AuthenticateByName", remoteAddress: PLAYBACK_PROXY,
      headers: { host: PUBLIC_HOST, authorization: DEVICE, "content-type": "application/json" }, payload: { Username: "viewer", Pw: "viewer-password-1" } })).statusCode).toBe(403);
  });

  it("keeps direct LAN discovery local, ignores forwarding headers and refuses the public host from a direct peer", async () => {
    const lan = await enabledApp.inject({ url: "/System/Info/Public", remoteAddress: LAN_PEER,
      headers: { host: "media.local:8096", "x-forwarded-proto": "https", "x-forwarded-host": PUBLIC_HOST } });
    expect(lan.statusCode).toBe(200);
    expect(lan.json().LocalAddress).toBe("http://media.local:8096");
    expect((await enabledApp.inject({ url: "/System/Info/Public", headers: { host: "127.0.0.1:8096" } })).json().LocalAddress).toBe("http://127.0.0.1:8096");
    for (const app of [enabledApp, disabledApp]) {
      expect((await app.inject({ url: "/System/Info/Public", remoteAddress: LAN_PEER, headers: { host: PUBLIC_HOST } })).statusCode).toBe(403);
      expect((await app.inject({ url: "/System/Info/Public", remoteAddress: LAN_PEER, headers: { host: "media.example.test.:8443" } })).statusCode).toBe(403);
      expect((await app.inject({ url: "/System/Info/Public", remoteAddress: LAN_PEER, headers: { host: "MEDIA.example.test" } })).statusCode).toBe(403);
    }
  });

  const signIn = (password: string, username = "viewer", peer = PLAYBACK_PROXY) => enabledApp.inject({
    method: "POST", url: "/Users/AuthenticateByName", remoteAddress: peer,
    headers: { host: peer === PLAYBACK_PROXY ? PUBLIC_HOST : "media.local:8096", authorization: DEVICE, "content-type": "application/json" },
    payload: { Username: username, Pw: password },
  });

  it("throttles proxied sign-in per account before the password check and recovers after the window", async () => {
    clock += 120_000;
    signIns = 0;
    for (let i = 0; i < 3; i += 1) expect((await signIn("wrong-password")).statusCode).toBe(401);
    expect(signIns).toBe(3);
    const blocked = await signIn("viewer-password-1", "VIEWER");
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(signIns).toBe(3); // no Argon2 work for the blocked attempt
    expect(JSON.stringify(warnings)).not.toMatch(/viewer-password|AccessToken/);
    expect(warnings.at(-1)).toMatchObject({ scope: "account", peer: PLAYBACK_PROXY, client: "unknown" });
    // Direct LAN sign-in is not throttled by remote attempts.
    expect((await signIn("viewer-password-1", "viewer", LAN_PEER)).statusCode).toBe(200);
    clock += 60_000;
    const recovered = await signIn("viewer-password-1");
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().AccessToken).toEqual(expect.any(String));
  });

  it("isolates per-account lockouts by forwarded client IP and exposes throttle status", async () => {
    clock += 120_000;
    signIns = 0;
    const signInAsClient = (clientIp: string, password: string) => enabledApp.inject({
      method: "POST", url: "/Users/AuthenticateByName", remoteAddress: PLAYBACK_PROXY,
      headers: { host: PUBLIC_HOST, "x-forwarded-for": clientIp, authorization: DEVICE, "content-type": "application/json" },
      payload: { Username: "viewer", Pw: password },
    });
    for (let i = 0; i < 3; i += 1) expect((await signInAsClient("198.51.100.10", "wrong-password")).statusCode).toBe(401);
    // Client A is locked out and throttle status surfaces the active lockout.
    expect((await signInAsClient("198.51.100.10", "viewer-password-1")).statusCode).toBe(429);
    expect(enabled.throttleStatus("jellyfin")).toMatchObject({ activeLockouts: 1, lastScope: "account" });
    expect(enabled.status("jellyfin").throttle).toMatchObject({ activeLockouts: 1, lastScope: "account" });
    // Client B on another IP is NOT locked out of the same account by Client A's failed attempts.
    const otherViewer = await signInAsClient("203.0.113.20", "viewer-password-1");
    expect(otherViewer.statusCode).toBe(200);
    expect(otherViewer.json().AccessToken).toEqual(expect.any(String));
  });

  it("rate limits direct Jellyfin and Emby sign-ins per peer and account", async () => {
    let directNow = Date.parse("2026-12-22T12:00:00.000Z");
    const settings = { serverName: "Tantalar", reportedVersion: "10.10.7" };
    const identity = { serverId: "1".repeat(32), idKey: "2".repeat(64) };
    for (const protocol of ["jellyfin", "emby"] as const) {
      const app = await buildJellyfinServer({
        protocol,
        settings,
        identity,
        deviceTokens: new DeviceTokenService(db, auth, { protocol }),
        source,
        directSignInLimits: { accountAttempts: 3, accountWindowMs: 60_000, peerAttempts: 20, peerWindowMs: 60_000, now: () => directNow },
      });
      try {
        const attempt = (peer: string, password: string) => app.inject({
          method: "POST",
          url: protocol === "emby" ? "/emby/Users/AuthenticateByName" : "/Users/AuthenticateByName",
          remoteAddress: peer,
          headers: { host: "media.local:8096", authorization: DEVICE, "content-type": "application/json" },
          payload: { Username: "viewer", Pw: password },
        });
        for (let i = 0; i < 3; i += 1) expect((await attempt("192.168.1.50", "wrong-password")).statusCode).toBe(401);
        const throttled = await attempt("192.168.1.50", "viewer-password-1");
        expect(throttled.statusCode).toBe(429);
        expect(Number(throttled.headers["retry-after"])).toBeGreaterThan(0);
        // Another LAN peer can still sign in cleanly.
        expect((await attempt("192.168.1.51", "viewer-password-1")).statusCode).toBe(200);
        // Original peer recovers once the window expires.
        directNow += 60_000;
        expect((await attempt("192.168.1.50", "viewer-password-1")).statusCode).toBe(200);
      } finally {
        await app.close();
      }
    }
  });

  it("applies a shared per-proxy limit across account names", async () => {
    clock += 120_000;
    signIns = 0;
    for (let i = 0; i < 6; i += 1) expect((await signIn("wrong-password", `user-${i}`)).statusCode).toBe(401);
    expect((await signIn("viewer-password-1")).statusCode).toBe(429);
    expect(signIns).toBe(6);
    expect(warnings.at(-1)).toMatchObject({ scope: "proxy" });
    for (let i = 0; i < 8; i += 1) expect((await signIn("wrong-password", "viewer", LAN_PEER)).statusCode).toBe(401);
    clock += 60_000;
    expect((await signIn("viewer-password-1")).statusCode).toBe(200);
  });

  it("rejects Control credentials on the proxied route", async () => {
    const session = await auth.createSession((await db.selectFrom("users").select("id").where("username", "=", "viewer").executeTakeFirstOrThrow()).id);
    const response = await enabledApp.inject({ url: "/Users/Me", remoteAddress: PLAYBACK_PROXY,
      headers: { host: PUBLIC_HOST, cookie: `tantalar_session=${session.token}`, authorization: `Bearer ${session.token}` } });
    expect(response.statusCode).toBe(401);
  });
});

describe("gateway detection", () => {
  it("reads default routes and the Docker-style first address of each attached network", () => {
    const gateways = hostGatewayAddresses({
      route: "Iface\tDestination\tGateway\tFlags\neth0\t00000000\t010011AC\t0003\neth1\t00001EAC\t00000000\t0001\n",
      ipv6Route: "00000000000000000000000000000000 00 00000000000000000000000000000000 00 fd000000000000000000000000000001 00000400 00000001 00000000 00000003 eth0\n",
      interfaces: {
        eth1: [{ address: "172.30.0.5", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: "172.30.0.5/24" }],
        lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: "127.0.0.1/8" }],
      },
    });
    expect(gateways.sort()).toEqual(["172.17.0.1", "172.30.0.1", "fd00::1"]);
  });
});

describe("Emby listener gate", () => {
  it("accepts only the proxy and the host of its own route", async () => {
    const embyProxy = "172.30.0.12";
    const embyHost = "emby.example.test";
    const remote = new RemoteAccess({
      proxies: [...policy(true).proxies, { address: embyProxy, class: "remote", target: "emby" }],
      jellyfin: { enabled: true, publicUrl: `https://${PUBLIC_HOST}` },
      emby: { enabled: true, publicUrl: `https://${embyHost}` },
      control: { enabled: false, publicUrl: null },
    });
    const settings = { serverName: "Tantalar", reportedVersion: "4.10.3.0" };
    const identity = { serverId: "1".repeat(32), idKey: "2".repeat(64) };
    const build = (protocol: "jellyfin" | "emby") => buildJellyfinServer({ protocol, settings, identity, source, remote, deviceTokens: new DeviceTokenService(db, auth, { protocol }) });
    const [jellyfinApp, embyApp] = [await build("jellyfin"), await build("emby")];
    try {
      const ask = (app: FastifyInstance, remoteAddress: string, host: string, method: "GET" | "OPTIONS" = "GET") =>
        app.inject({ method, url: "/emby/System/Info/Public", remoteAddress, headers: { host } });
      const accepted = await ask(embyApp, embyProxy, embyHost);
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toMatchObject({ WanAddress: `https://${embyHost}`, LocalAddresses: [], RemoteAddresses: [`https://${embyHost}`] });
      expect(remote.status("emby").lastRequestAt).not.toBeNull();
      expect(remote.status("jellyfin").lastRequestAt).toBeNull();
      expect((await ask(embyApp, PLAYBACK_PROXY, embyHost)).statusCode).toBe(403);
      expect((await ask(embyApp, PLAYBACK_PROXY, PUBLIC_HOST)).statusCode).toBe(403);
      expect((await ask(embyApp, embyProxy, PUBLIC_HOST)).statusCode).toBe(403);
      expect((await ask(embyApp, LAN_PEER, embyHost)).statusCode).toBe(403);
      // A full address in the request has a host of its own.
      await embyApp.listen({ host: "127.0.0.1", port: 0 });
      const { port } = embyApp.server.address() as { port: number };
      expect(await new Promise((resolve, reject) => {
        get({ host: "127.0.0.1", port, path: `https://${embyHost}/emby/System/Info/Public`, headers: { host: "media.local" } },
          (response) => { response.resume(); resolve(response.statusCode); }).on("error", reject);
      })).toBe(403);
      // A refused peer also gets no answer to a CORS question.
      expect((await ask(embyApp, PLAYBACK_PROXY, embyHost, "OPTIONS")).statusCode).toBe(403);
      expect((await jellyfinApp.inject({ url: "/System/Info/Public", remoteAddress: embyProxy, headers: { host: embyHost } })).statusCode).toBe(403);
      expect((await ask(embyApp, LAN_PEER, "media.local:8097")).json().LocalAddress).toBe("http://media.local:8097");
    } finally {
      await jellyfinApp.close();
      await embyApp.close();
    }
  });
});

describe("a Jellyfin address that cannot start", () => {
  it("starts the main server and tells an administrator why the Jellyfin address did not start", async () => {
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const port = (other.address() as { port: number }).port;
    const kernel = await boot({ env: {}, skipConfigPlugins: true, cliOverrides: {
      server: { port: 0, host: "127.0.0.1" },
      jellyfin: { enabled: true, port, host: "127.0.0.1" },
      database: { dialect: "sqlite", sqlite: { path: join(mkdtempSync(join(tmpdir(), "tantalar-jf-port-")), "b.db") } },
    } });
    try {
      const outcome = await kernel.listen("127.0.0.1", 0).catch((error: Error) => error.message);
      expect(outcome).toMatch(/^http:/);
      expect((await fetch(`${outcome}/healthz`)).status).toBe(200);
      const session = await kernel.auth.createSession(await kernel.auth.createUser("owner", "owner-password-1", "admin"));
      const status = await (await fetch(`${outcome}/api/v1/system/jellyfin`, { headers: { cookie: `tantalar_session=${session.token}` } })).json();
      expect(status).toMatchObject({ enabled: true, listening: false, address: null, port, problem: `Port ${port} is already in use on this server.` });
    } finally {
      await kernel.shutdown();
      await new Promise((done) => other.close(done));
    }
  });
});

describe("the Jellyfin port setting", () => {
  const start = async (path: string, port: number, env: NodeJS.ProcessEnv = {}, more: Record<string, unknown> = {}) => {
    const kernel = await boot({ env, skipConfigPlugins: true, cliOverrides: {
      server: { port: 0, host: "127.0.0.1" },
      jellyfin: { enabled: true, port, host: "127.0.0.1" },
      database: { dialect: "sqlite", sqlite: { path } },
      ...more,
    } });
    const control = await kernel.listen("127.0.0.1", 0);
    const user = (await kernel.db.selectFrom("users").select("id").executeTakeFirst())?.id ?? await kernel.auth.createUser("owner", "owner-password-1", "admin");
    const session = await kernel.auth.createSession(user);
    const headers = { cookie: `tantalar_session=${session.token}; tantalar_csrf=${session.csrfToken}`, "x-csrf-token": session.csrfToken, "content-type": "application/json" };
    const read = async () => await (await fetch(`${control}/api/v1/system/jellyfin`, { headers })).json() as Record<string, any>;
    const save = (value: unknown, sent: Record<string, string> = headers) => fetch(`${control}/api/v1/system/jellyfin/port`, { method: "PUT", headers: sent, body: JSON.stringify({ port: value }) });
    return { kernel, control, headers, read, save };
  };
  const hold = async () => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return { port: (server.address() as { port: number }).port, close: () => new Promise((done) => server.close(done)) };
  };
  const freePort = async () => { const held = await hold(); await held.close(); return held.port; };
  const database = () => join(mkdtempSync(join(tmpdir(), "tantalar-jf-setting-")), "b.db");

  it("moves the listener after a restart, until the port in the file changes", async () => {
    const path = database();
    const [first, second, third] = [await freePort(), await freePort(), await freePort()];
    let run = await start(path, first);
    const busy = await hold();
    try {
      expect((await run.read()).portSetting).toEqual({ scope: "listener", port: first, restartRequired: false });
      const refused = await run.save(busy.port);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: `Port ${busy.port} is already in use on this server.` });
      expect((await run.save(Number(new URL(run.control).port))).status).toBe(409);
      for (const bad of [0, 65536, 80.5, "x"]) expect((await run.save(bad)).status).toBe(400);
      expect((await run.save(second, { cookie: run.headers.cookie, "content-type": "application/json" })).status).toBe(403);
      expect((await run.save(second, { "content-type": "application/json" })).status).toBeGreaterThanOrEqual(401);
      expect((await run.read()).portSetting.port).toBe(first);

      const saved = await run.save(second);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ port: first, listening: true, portSetting: { scope: "listener", port: second, restartRequired: true } });
    } finally { await busy.close(); await run.kernel.shutdown(); }

    run = await start(path, first);
    try {
      expect(await run.read()).toMatchObject({ port: second, listening: true, portSetting: { port: second, restartRequired: false } });
      expect((await fetch(`http://127.0.0.1:${second}/System/Info/Public`)).status).toBe(200);
    } finally { await run.kernel.shutdown(); }

    run = await start(path, third);
    try { expect(await run.read()).toMatchObject({ port: third, portSetting: { port: third, restartRequired: false } }); }
    finally { await run.kernel.shutdown(); }
  });

  it("keeps the ports for Jellyfin and Emby apart, also before a restart", async () => {
    const [jellyfin, emby, next] = [await freePort(), await freePort(), await freePort()];
    const run = await start(database(), jellyfin, {}, { emby: { enabled: true, port: emby, host: "127.0.0.1" } });
    try {
      const save = (protocol: string, port: number) => fetch(`${run.control}/api/v1/system/${protocol}/port`, { method: "PUT", headers: run.headers, body: JSON.stringify({ port }) });
      expect((await save("emby", next)).status).toBe(200);
      const refused = await save("jellyfin", next);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: `Port ${next} is in use for Emby apps.` });
      expect((await save("emby", jellyfin)).status).toBe(409);
      expect((await run.read()).portSetting).toEqual({ scope: "listener", port: jellyfin, restartRequired: false });
      expect(await (await fetch(`${run.control}/api/v1/system/emby`, { headers: run.headers })).json()).toMatchObject({ port: emby, portSetting: { port: next, restartRequired: true } });
    } finally { await run.kernel.shutdown(); }
  });

  it("changes only the shown port in Docker", async () => {
    const path = database();
    const inside = await freePort();
    const env = { TANTALAR_INSTALL: "docker" };
    let run = await start(path, inside, env);
    try {
      expect((await run.read()).portSetting).toEqual({ scope: "address", port: inside, restartRequired: false });
      expect((await run.save(8097)).status).toBe(200);
    } finally { await run.kernel.shutdown(); }
    run = await start(path, inside, env);
    try { expect(await run.read()).toMatchObject({ port: inside, listening: true, portSetting: { scope: "address", port: 8097, restartRequired: false } }); }
    finally { await run.kernel.shutdown(); }
  });
});

describe("boot validation", () => {
  const bootWith = (remote: unknown, env: NodeJS.ProcessEnv = {}) => boot({ env, skipConfigPlugins: true, cliOverrides: {
    server: { port: 0 },
    jellyfin: { enabled: true, port: 0, host: "127.0.0.1" },
    database: { dialect: "sqlite", sqlite: { path: join(mkdtempSync(join(tmpdir(), "tantalar-remote-boot-")), "b.db") } },
    ...(remote === undefined ? {} : { remote }),
  } });

  it("stops before opening listeners when the policy is invalid or the overlay address does not match", async () => {
    await expect(bootWith({ proxies: [{ address: "127.0.0.1", class: "remote", target: "jellyfin" }] })).rejects.toBeInstanceOf(RemoteConfigError);
    await expect(bootWith(undefined, { TANTALAR_PLAYBACK_PROXY_IP: "10.99.0.10" })).rejects.toThrow(/remote section is missing/);
    await expect(bootWith({ proxies: [{ address: "10.99.0.10", class: "remote", target: "jellyfin" }] }, { TANTALAR_PLAYBACK_PROXY_IP: "10.99.0.11" }))
      .rejects.toThrow(/TANTALAR_PLAYBACK_PROXY_IP must match/);
  });

  it("reports remote status without addresses on the admin Jellyfin endpoint", async () => {
    const kernel = await bootWith({
      proxies: [{ address: "10.99.0.10", class: "remote", target: "jellyfin" }],
      jellyfin: { enabled: true, publicUrl: "https://media.example.test" },
    }, { TANTALAR_PLAYBACK_PROXY_IP: "10.99.0.10" });
    try {
      const control = await kernel.listen("127.0.0.1", 0);
      await kernel.auth.createUser("remote-admin", "remote-admin-password", "admin");
      const login = await fetch(`${control}/api/v1/auth/login`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "remote-admin", password: "remote-admin-password" }) });
      const cookie = (login.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ");
      const response = await fetch(`${control}/api/v1/system/jellyfin`, { headers: { cookie } });
      expect(response.status).toBe(200);
      const body = await response.json() as Record<string, unknown>;
      expect(body.remote).toEqual({ enabled: true, publicUrl: "https://media.example.test", lastRequestAt: null });
      expect(JSON.stringify(body)).not.toContain("10.99.0.10");
      // MCP configuration output masks proxy addresses and the public host.
      const inspected = await kernel.container.resolve(CapabilityNames.McpConfigRead).invoke("inspect", {}) as { yaml: string };
      expect(inspected.yaml).toContain("remote:");
      expect(inspected.yaml).not.toContain("10.99.0.10");
      expect(inspected.yaml).not.toContain("media.example.test");
    } finally {
      await kernel.shutdown();
    }
  });

  it("never takes remote policy from an imported configuration file", () => {
    expect(withoutHostPolicy({ remote: { proxies: [] }, "remote+": {}, flows: {}, logging: { level: "info" } })).toEqual({ logging: { level: "info" } });
  });

  it("keeps remote access off by default", () => {
    expect(new RemoteAccess(DISABLED_REMOTE_POLICY).status("jellyfin")).toEqual({ enabled: false, publicUrl: null, lastRequestAt: null });
  });
});
