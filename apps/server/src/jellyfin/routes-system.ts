/** Jellyfin discovery and system routes. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { JellyfinRouteContext } from "./server.js";

const operatingSystem = () =>
  process.platform === "linux" ? "Linux" : process.platform === "darwin" ? "Darwin" : process.platform === "win32" ? "Windows" : process.platform;

export function publicSystemInfo(context: JellyfinRouteContext, request: FastifyRequest) {
  const { settings } = context.deps;
  const host = typeof request.headers.host === "string" && /^[A-Za-z0-9.:[\]-]+$/.test(request.headers.host)
    ? request.headers.host
    : "127.0.0.1";
  // Through an accepted proxy, advertise only the configured HTTPS origin.
  // Direct requests keep the local address and ignore forwarding headers.
  const publicOrigin = context.deps.remote?.publicOrigin(request) ?? null;
  if (context.emby) {
    const origin = publicOrigin ?? `${request.protocol}://${host}`;
    return {
      // An app keeps each address: this one is for home, or for away behind the proxy.
      ...(publicOrigin ? { WanAddress: origin } : { LocalAddress: origin }),
      LocalAddresses: publicOrigin ? [] : [origin],
      RemoteAddresses: publicOrigin ? [origin] : [],
      ServerName: settings.serverName,
      Version: settings.reportedVersion,
      Id: context.serverId,
    };
  }
  return {
    LocalAddress: publicOrigin ?? `${request.protocol}://${host}`,
    ServerName: settings.serverName,
    Version: settings.reportedVersion,
    ProductName: "Jellyfin Server",
    OperatingSystem: operatingSystem(),
    Id: context.serverId,
    StartupWizardCompleted: true,
  };
}

export function registerSystemRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  app.get("/System/Info/Public", async (request) => publicSystemInfo(context, request));

  const ping = async () => "Jellyfin Server";
  const answerPing = async (_request: FastifyRequest, reply: FastifyReply) => context.emby
    ? reply.type("text/plain").send("Emby Server")
    : reply.type("application/json").send(JSON.stringify(await ping()));
  app.get("/System/Ping", answerPing);
  app.post("/System/Ping", answerPing);

  app.get("/Branding/Configuration", async () => ({ LoginDisclaimer: "", CustomCss: "", SplashscreenEnabled: false }));
  // Never list user names to unauthenticated callers.
  app.get("/Users/Public", async () => []);
  if (!context.emby) app.get("/QuickConnect/Enabled", async (_request, reply) => reply.type("application/json").send("false"));

  app.get("/System/Info", async (request, reply) => {
    if (!(await context.requireUser(request, reply))) return reply;
    return {
      ...publicSystemInfo(context, request),
      HasPendingRestart: false,
      IsShuttingDown: false,
      CanSelfRestart: false,
      HasUpdateAvailable: false,
      SupportsLibraryMonitor: false,
      // Unused, but the models of the official apps have it as required.
      WebSocketPortNumber: context.deps.settings.port ?? 8096,
      ...(context.emby ? { OperatingSystem: operatingSystem(), HttpServerPortNumber: context.deps.settings.port ?? 8097, SupportsHttps: false } : {}),
    };
  });
}
