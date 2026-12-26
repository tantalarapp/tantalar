/** Jellyfin user, login and session routes. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DeviceTokenRecord } from "./device-tokens.js";
import { displayPreferences, saveDisplayPreferences } from "./display-preferences.js";
import { jellyfinUserId } from "./ids.js";
import { queryParam, type JellyfinRouteContext, type JellyfinUser } from "./server.js";

const USER_CONFIGURATION = {
  AudioLanguagePreference: "",
  PlayDefaultAudioTrack: true,
  SubtitleLanguagePreference: "",
  DisplayMissingEpisodes: false,
  GroupedFolders: [],
  SubtitleMode: "Default",
  DisplayCollectionsView: false,
  EnableLocalPassword: false,
  OrderedViews: [],
  LatestItemsExcludes: [],
  MyMediaExcludes: [],
  HidePlayedInLatest: true,
  RememberAudioSelections: true,
  RememberSubtitleSelections: true,
  EnableNextEpisodeAutoPlay: true,
  CastReceiverId: "",
};

export function userDto(
  serverId: string,
  user: { userId: string; username: string },
  enabledFolders: string[],
  lastSeen?: string,
  emby = false,
) {
  return {
    Name: user.username,
    ServerId: serverId,
    Id: jellyfinUserId(user.userId),
    HasPassword: true,
    HasConfiguredPassword: true,
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    ...(lastSeen ? { LastLoginDate: lastSeen, LastActivityDate: lastSeen } : {}),
    Configuration: emby ? { ...USER_CONFIGURATION, ResumeRewindSeconds: 0, IntroSkipMode: "None" } : USER_CONFIGURATION,
    Policy: {
      // Tantalar administration happens in Control, never through a Jellyfin client.
      IsAdministrator: false,
      IsHidden: true,
      IsDisabled: false,
      EnabledFolders: enabledFolders,
      EnableAllFolders: false,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: true,
      EnableVideoPlaybackTranscoding: true,
      EnablePlaybackRemuxing: false,
      ForceRemoteSourceTranscoding: false,
      EnableContentDownloading: true,
      EnableContentDeletion: false,
      EnableContentDeletionFromFolders: [],
      EnableRemoteAccess: true,
      EnableLiveTvAccess: false,
      EnableLiveTvManagement: false,
      EnableUserPreferenceAccess: true,
      EnableRemoteControlOfOtherUsers: false,
      EnableSharedDeviceControl: false,
      EnableSyncTranscoding: false,
      EnableMediaConversion: false,
      EnableAllDevices: true,
      EnabledDevices: [],
      EnableAllChannels: false,
      EnabledChannels: [],
      EnablePublicSharing: false,
      EnableCollectionManagement: false,
      EnableSubtitleManagement: false,
      EnableLyricManagement: false,
      BlockedTags: [],
      AllowedTags: [],
      BlockUnratedItems: [],
      AccessSchedules: [],
      InvalidLoginAttemptCount: 0,
      LoginAttemptsBeforeLockout: -1,
      MaxActiveSessions: 0,
      RemoteClientBitrateLimit: 0,
      SyncPlayAccess: "None",
      AuthenticationProviderId: "Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider",
      PasswordResetProviderId: "Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider",
      ...(emby ? {
        AuthenticationProviderId: "Emby.Server.Implementations.Library.DefaultAuthenticationProvider",
        PasswordResetProviderId: undefined,
        IsHiddenRemotely: true,
        EnableTranscodingQuality: true,
        EnableSubtitleDownloading: false,
        AllowCameraUpload: false,
        AllowSharingPersonalItems: false,
        RestrictedFeatures: [],
        ExcludedSubFolders: [],
        SimultaneousStreamLimit: 0,
      } : {}),
    },
  };
}

function sessionInfo(serverId: string, user: { userId: string; username: string }, record: DeviceTokenRecord) {
  return {
    Id: record.id.replace(/-/g, "").toLowerCase(),
    UserId: jellyfinUserId(user.userId),
    UserName: user.username,
    Client: record.client,
    DeviceId: record.deviceId,
    DeviceName: record.deviceName,
    ApplicationVersion: record.clientVersion,
    LastActivityDate: record.lastSeenAt,
    LastPlaybackCheckIn: record.lastSeenAt,
    SupportedCommands: [],
    IsActive: true,
    SupportsMediaControl: false,
    SupportsRemoteControl: false,
    HasCustomDeviceName: false,
    PlayableMediaTypes: [],
    AdditionalUsers: [],
    ServerId: serverId,
  };
}

export function registerUserRoutes(app: FastifyInstance, context: JellyfinRouteContext): void {
  const { deps } = context;
  const { emby, serverId } = context;
  // An Emby app shows this answer to the person as it is.
  const refusal = (reply: FastifyReply, error: string) => emby ? reply.type("text/plain; charset=utf-8").send(error) : reply.send({ error });

  app.post("/Users/AuthenticateByName", async (request, reply) => {
    const body = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
    const field = (...names: string[]) => {
      for (const name of names) if (typeof body[name] === "string") return body[name] as string;
      return "";
    };
    const auth = context.readAuth(request);
    const username = field("Username", "username", "UserName");
    // Proxied sign-ins are throttled per proxy and per account before Argon2.
    const gate = deps.remote?.beginSignIn(request, username) ?? { allowed: true };
    if (!gate.allowed) {
      return refusal(reply.code(429).header("retry-after", String(gate.retryAfterSeconds)), "Too many sign-in attempts. Try again later.");
    }
    const result = await deps.deviceTokens.authenticateByName({
      username,
      password: field("Pw", "pw", "Password", "password"),
      client: auth.client ?? "",
      deviceName: auth.device ?? "",
      deviceId: auth.deviceId ?? "",
      clientVersion: auth.version ?? "",
    });
    deps.remote?.finishSignIn(request, username, result !== null);
    if (!result) return refusal(reply.code(401), "Invalid username or password.");
    const views = (await context.viewer({ ...result.user, token: result.token, record: result.record, auth }, { enrich: false, progress: false, viewsOnly: true })).catalog.views;
    return {
      User: userDto(serverId, result.user, views.map((view) => view.id), result.record.lastSeenAt, emby),
      SessionInfo: sessionInfo(serverId, result.user, result.record),
      AccessToken: result.token,
      ServerId: serverId,
    };
  });

  app.post("/Sessions/Logout", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    await deps.deviceTokens.revokeByToken(user.token);
    return reply.code(204).send();
  });

  const currentUser = async (request: FastifyRequest, reply: FastifyReply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const views = (await context.viewer(user, { enrich: false, progress: false, viewsOnly: true })).catalog.views;
    return userDto(serverId, user, views.map((view) => view.id), user.record.lastSeenAt, emby);
  };
  app.get("/Users/Me", currentUser);
  app.get("/Users/:userId", currentUser);

  const noContent = async (request: FastifyRequest, reply: FastifyReply) => {
    const user: JellyfinUser | null = await context.requireUser(request, reply);
    if (!user) return reply;
    return reply.code(204).send();
  };
  app.post("/Sessions/Capabilities", noContent);
  app.post("/Sessions/Capabilities/Full", noContent);

  const displayView = (request: FastifyRequest) => ({
    id: String((request.params as Record<string, unknown>).id ?? "").slice(0, 128),
    client: (queryParam(request, "client") ?? "emby").slice(0, 64),
  });
  app.get("/DisplayPreferences/:id", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const { client, id } = displayView(request);
    return displayPreferences(await deps.preferences?.read(user.userId) ?? {}, client, id);
  });
  app.post("/DisplayPreferences/:id", async (request, reply) => {
    const user = await context.requireUser(request, reply);
    if (!user) return reply;
    const { client, id } = displayView(request);
    await deps.preferences?.change(user.userId, saveDisplayPreferences(client, id, request.body));
    return reply.code(204).send();
  });
}
