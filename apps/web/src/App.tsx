/**
 * One authenticated product with two explicit surfaces: Media for watching
 * and Control for administration. Hash routes keep static hosting simple.
 */
import { clearSeriesMatches } from "./media/series-match";
import { CollectionUserContext } from "./admin/collection-user-context";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ActionIcon,
  AppShell,
  Box,
  Burger,
  Button,
  Container,
  Modal,
  Group,
  NativeSelect,
  NavLink,
  Paper,
  Stack,
  Text,
  Title,
} from "@mantine/core";
import { useDisclosure, useMediaQuery } from "@mantine/hooks";
import {
  IconBell,
  IconBellFill,
  IconGearshapeFill,
  IconCalendar,
  IconChevronLeft,
  IconChevronRight,
  IconPlayRectangleFill,
  IconHeartFill,
  IconHouseFill,
  IconListBulletRectangleFill,
  IconTvFill,
  IconClockFill,
  IconRectanglePortraitAndArrowRight,
  IconRectanglePortraitAndArrowRightFill,
  type IconComponent,
} from "symbols-react";
import "./shell/navigation.css";
import { api, type UserAvatar } from "./api";
import type { OnboardingState } from "@tantalar/contracts";
import { ProfilePicture } from "./components/ProfilePicture";
import { BrandLogo, MediaBrandLogo } from "./components/BrandLogo";
import { ActionNotice, useActionFeedback } from "./components/ActionNotice";
import { CalendarPage, CatalogPage, clearCatalogQueries, HomePage } from "./pages/ProductPages";
import { SignInPage } from "./pages/SignInPage";
import {
  isControlChild,
  isControlArea,
  isManageSection,
  isMatchingTab,
  isMatchingView,
  managedTitleHref,
  issueHref,
  recordFrom,
  recordHref,
  type ControlRecord,
  matchingHref,
  type ControlArea,
  type ControlChild,
  type ControlTab,
  type ManagedTitleTarget,
  type MatchingTarget,
} from "./shell/control-routes";
import { ErrorBoundary } from "./shell/ErrorBoundary";
import { lazyPage } from "./shell/lazy-page";
import { ClientIncidentReporter } from "./shell/ClientIncidentReporter";
import { ProductVersion } from "./shell/ProductVersion";
import { ActivityIndicator, MediaActivityIndicator, useNavActivity } from "./shell/ActivityIndicator";
import { discoverPrefill } from "./shell/discover-request";
import { type ManagedReleaseTarget } from "./shell/OperationsViews";
import { ThemeEngineProvider } from "./theme/engine";
import { useSelectedTabInView } from "./shell/selected-tab";
import { NotificationsPage, NotificationProvider } from "./notifications";
import { GlassPreferenceProvider } from "./media/glass";
import { MediaListsProvider } from "./media/MediaLists";
import { MediaSearch } from "./media/MediaSearch";
import { ColourModeSwitch } from "./theme/ColourModeSwitch";
import { MediaAccessContext } from "./media/MediaCardMenu";
import { clearTitleReturn } from "./media/title-link";
import { trackManagedList } from "./shell/managed-list-return";
import { markDirectPlayer, playerOrigin, trackPlayer, trackScroll } from "./player/return";

const RouteFallback = (
  <Box p="xl" className="tantalar-loading" aria-busy="true">
    <Text size="sm" c="dimmed">Loading…</Text>
  </Box>
);

const MediaActivityPage = lazyPage(() => import("./pages/MediaActivityPage").then((m) => m.MediaActivityPage), RouteFallback);
const ProfilePage = lazyPage(() => import("./pages/ProfilePage").then((m) => m.ProfilePage), RouteFallback);
const PlayerPage = lazyPage(() => import("./pages/PlayerPage").then((m) => m.PlayerPage), RouteFallback);
const SetupPage = lazyPage(() => import("./pages/SetupPage").then((m) => m.SetupPage), RouteFallback);
const ControlNavigation = lazyPage(() => import("./shell/ControlSurface").then((m) => m.ControlNavigation));
const ControlPage = lazyPage(() => import("./shell/ControlSurface").then((m) => m.ControlPage), RouteFallback);
const GlobalSearch = lazyPage(() => import("./shell/GlobalSearch").then((m) => m.GlobalSearch));
const FavouritesPage = lazyPage(() => import("./pages/MediaListsPages").then((m) => m.FavouritesPage), RouteFallback);
const PlaylistsPage = lazyPage(() => import("./pages/MediaListsPages").then((m) => m.PlaylistsPage), RouteFallback);
const PlaylistPage = lazyPage(() => import("./pages/MediaListsPages").then((m) => m.PlaylistPage), RouteFallback);
const MediaTitlePage = lazyPage(() => import("./media/MediaTitlePage").then((m) => m.MediaTitlePage), RouteFallback);
const PersonPage = lazyPage(() => import("./media/PersonPage").then((m) => m.PersonPage), RouteFallback);

/** The pages with a file of their own. */
const PAGE_FILES: Partial<Record<Route["name"], { preload(): void }>> = {
  setup: SetupPage, activity: MediaActivityPage, favourites: FavouritesPage, playlists: PlaylistsPage, playlist: PlaylistPage,
  player: PlayerPage, profile: ProfilePage, title: MediaTitlePage, person: PersonPage, admin: ControlPage,
};

export type Route =
  | { name: "setup" }
  | { name: "home" }
  | { name: "movies" }
  | { name: "series" }
  | { name: "calendar" }
  | { name: "activity" }
  | { name: "favourites" }
  | { name: "playlists" }
  | { name: "playlist"; playlistId: string }
  | { name: "preferences" }
  | { name: "player"; fileId: string; playlistId?: string; anyVersion?: boolean; versionId?: string }
  /** The account screen. `surface` keeps it inside Control when Control opened it. */
  | { name: "profile"; surface?: "control" }
  | { name: "title"; fileId: string }
  | { name: "person"; person: string }
  | { name: "admin"; area: ControlArea; child?: ControlChild; tab?: ControlTab; release?: ManagedReleaseTarget; manage?: ManagedTitleTarget; matching?: MatchingTarget; issue?: string; record?: ControlRecord; query?: string; kind?: "movie" | "series" };

const MEDIA_NAV = [
  { route: "home", label: "Home", icon: IconHouseFill },
  { route: "movies", label: "Movies", icon: IconPlayRectangleFill },
  { route: "series", label: "Series", icon: IconTvFill },
  { route: "favourites", label: "Favourites", icon: IconHeartFill },
  { route: "playlists", label: "Playlists", icon: IconListBulletRectangleFill },
  { route: "calendar", label: "Upcoming", icon: IconCalendar },
  { route: "activity", label: "My activity", icon: IconClockFill },
] as const satisfies ReadonlyArray<{ route: string; label: string; icon: IconComponent }>;

/** One part of the address. Null for a part with a bad percent sign, for example a link that was cut off. */
function decodePart(part: string): string | null {
  try { return decodeURIComponent(part); } catch { return null; }
}

export function parseHash(hash = window.location.hash): Route {
  const path = hash.replace(/^#\/?/, "").split("?")[0]!;
  if (path === "library") return { name: "movies" };
  if (path === "admin/account") return { name: "profile", surface: "control" };
  const watch = /^watch\/(.+)$/.exec(path);
  if (watch?.[1]) {
    const fileId = decodePart(watch[1]);
    if (!fileId) return { name: "home" };
    const params = new URLSearchParams(hash.split("?")[1]);
    const playlistId = params.get("playlist");
    const version = params.get("version");
    return { name: "player", fileId, ...(playlistId ? { playlistId } : {}), ...(version === "any" ? { anyVersion: true } : version ? { versionId: version } : {}) };
  }
  const playlist = /^playlists\/([^/]+)$/.exec(path);
  if (playlist?.[1]) {
    const playlistId = decodePart(playlist[1]);
    return playlistId ? { name: "playlist", playlistId } : { name: "playlists" };
  }
  const title = /^title\/(.+)$/.exec(path);
  if (title?.[1]) {
    const fileId = decodePart(title[1]);
    return fileId ? { name: "title", fileId } : { name: "home" };
  }
  const person = /^people\/(.+)$/.exec(path);
  if (person?.[1]) {
    const name = decodePart(person[1]);
    return name ? { name: "person", person: name } : { name: "home" };
  }

  const admin = /^admin(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path);
  const release = /^admin\/media\/releases\/(movie|series)\/([^/]+)(?:\/(S\d{2,3}E\d{2,4}))?$/.exec(path);
  const params = new URLSearchParams(hash.split("?")[1]);
  const versionId = params.get("versionId");
  const manage = /^admin\/media\/managed\/(movie|series)\/([^/]+)$/.exec(path);
  if (manage) {
    const id = decodePart(manage[2]!);
    if (!id) return { name: "admin", area: "media", child: "managed" };
    const section = params.get("section");
    return { name: "admin", area: "media", child: "managed", manage: { kind: manage[1] as "movie" | "series", id, ...(isManageSection(section) ? { section } : {}) } };
  }
  if (release) {
    const id = decodePart(release[2]!);
    if (!id) return { name: "admin", area: "media", child: "managed" };
    return { name: "admin", area: "media", child: "managed", release: { kind: release[1] as "movie" | "series", id, ...(versionId ? { versionId } : {}), ...(release[3] ? { episodeKey: release[3] } : {}) } };
  }
  if (admin) {
    const area = isControlArea(admin[1]) ? admin[1] : "overview";
    // Old links keep working: the Media switch moved from System to Playback, and Trace was Trajectories.
    if (area === "system" && admin[2] === "frontend") return { name: "admin", area: "playback" };
    const requestedChild = area === "audit" && admin[2] === "trajectories" ? "trace" : admin[2];
    const child = isControlChild(area, requestedChild) ? requestedChild : undefined;
    const tab = params.get("tab");
    const record = recordFrom(area, child, params);
    if (record) return { name: "admin", area, ...(child ? { child } : {}), ...(record.kind === "run" ? { tab: "runs" } : {}), record };
    if (area === "acquisition" && child === "downloads" && (tab === "history" || tab === "wanted" || tab === "settings")) return { name: "admin", area, child, tab };
    if (area === "jobs" && (tab === "recycle" || tab === "runs")) return { name: "admin", area, tab };
    // Renames moved from Jobs → File maintenance to Matching → Rename. Old links keep their library.
    if (area === "jobs" && tab === "files") {
      const libraryId = params.get("libraryId");
      return { name: "admin", area: "media", child: "matching", matching: { tab: "rename", ...(libraryId ? { libraryId } : {}) } };
    }
    if (area === "media" && child === "matching") {
      const match = params.get("match");
      const fileId = params.get("file");
      const libraryId = params.get("libraryId");
      const matching: MatchingTarget = {
        ...(isMatchingTab(tab) && tab !== "files" ? { tab } : {}),
        ...(isMatchingView(match) ? { match } : {}),
        ...(fileId ? { fileId } : {}),
        ...(libraryId ? { libraryId } : {}),
      };
      return Object.keys(matching).length ? { name: "admin", area, child, matching } : { name: "admin", area, child };
    }
    // A sidebar badge names the issue to show on Jobs, Libraries or Downloads.
    const issue = area === "jobs" || child === "libraries" || child === "downloads" ? params.get("issue") : null;
    if (issue) return { name: "admin", area, ...(child ? { child } : {}), issue };
    // Discover accepts a title to search for, for example from the header search.
    const search = area === "media" && child === "discover" ? discoverPrefill(hash) : null;
    if (search) return { name: "admin", area, child, query: search.query, ...(search.kind === "all" ? {} : { kind: search.kind }) };
    return child ? { name: "admin", area, child } : { name: "admin", area };
  }

  // Old bookmarks now land in their matching Control area.
  if (path === "discover") return { name: "admin", area: "media", child: "discover" };
  if (path === "settings") return { name: "admin", area: "system" };
  for (const name of ["setup", "home", "movies", "series", "calendar", "activity", "favourites", "playlists", "preferences", "profile"] as const) {
    if (path === name) return { name };
  }
  return { name: "home" };
}

export function hashFor(route: Route): string {
  switch (route.name) {
    case "player": {
      const query = [route.playlistId ? `playlist=${encodeURIComponent(route.playlistId)}` : "",
        route.versionId ? `version=${encodeURIComponent(route.versionId)}` : route.anyVersion && !route.playlistId ? "version=any" : ""].filter(Boolean).join("&");
      return `/watch/${encodeURIComponent(route.fileId)}${query ? `?${query}` : ""}`;
    }
    case "playlist":
      return `/playlists/${encodeURIComponent(route.playlistId)}`;
    case "title":
      return `/title/${encodeURIComponent(route.fileId)}`;
    case "person":
      return `/people/${encodeURIComponent(route.person)}`;
    case "admin":
      if (route.manage) return managedTitleHref(route.manage.kind, route.manage.id, route.manage.section).slice(1);
      if (route.release) return `/admin/media/releases/${route.release.kind}/${encodeURIComponent(route.release.id)}${route.release.episodeKey ? `/${route.release.episodeKey}` : ""}${route.release.versionId ? `?versionId=${encodeURIComponent(route.release.versionId)}` : ""}`;
      if (route.area === "overview") return "/admin";
      if (route.area === "media" && route.child === "matching") return matchingHref(route.matching).slice(1);
      if (route.area === "media" && route.child === "discover" && route.query) return `/admin/media/discover?q=${encodeURIComponent(route.query)}${route.kind ? `&type=${route.kind}` : ""}`;
      if (route.record) return recordHref(route.record).slice(1);
      if (route.issue) return issueHref(route.area, route.child, route.issue).slice(1);
      return `/admin/${route.area}${route.child ? `/${route.child}` : ""}${route.tab ? `?tab=${route.tab}` : ""}`;
    case "profile":
      return route.surface === "control" ? "/admin/account" : "/profile";
    case "home":
      return "/home";
    default:
      return `/${route.name}`;
  }
}

/** Where Back leads from the player, by the page that opened it. */
const PLAYER_BACK_LABELS: Partial<Record<string, string>> = {
  title: "Back to details", home: "Back to Home", movies: "Back to Movies", series: "Back to Series", activity: "Back to My activity",
  favourites: "Back to Favourites", playlist: "Back to playlist", person: "Back to person", admin: "Back to Control",
};

/** Control navigation with running work from the header indicator's cache. */
function ActiveControlNavigation(props: {
  area?: ControlArea;
  child?: ControlChild;
  collapsed: boolean;
  onNavigate: (area: ControlArea, child?: ControlChild, issue?: string) => void;
}) {
  const activity = useNavActivity(props.area === "playback");
  return <ControlNavigation {...props} activity={activity} />;
}

/** Marks the root, so portalled Media menus and dialogs can use Media styles. */
function SurfaceMarker({ surface }: { surface: "media" | "control" }) {
  useLayoutEffect(() => {
    document.documentElement.dataset.surface = surface;
    return () => { delete document.documentElement.dataset.surface; };
  }, [surface]);
  return null;
}

// An explicit hash, including /home, always wins over the account preference.
function requestedRoute(): Route | null {
  return window.location.hash.replace(/^#\/?/, "") ? parseHash() : null;
}

function ProductApp() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [route, setRoute] = useState<Route | null>(requestedRoute);
  useSelectedTabInView(route ? (route.name === "admin" ? `admin-${route.area}-${route.child ?? "root"}` : route.name) : "none");
  const [role, setRole] = useState("");
  const [userId, setUserId] = useState<string | null>(null);
  const [username, setUsername] = useState("");
  const [avatar, setAvatar] = useState<UserAvatar>();
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const profile = useQuery({ queryKey: ["profile", userId], queryFn: () => api.userProfile(userId!), enabled: signedIn === true && !!userId });
  const [accountNotice, setAccountNotice, accountSeverity, accountRevision] = useActionFeedback();
  const [navOpen, { toggle: toggleNav, close: closeNav }] = useDisclosure(false);
  const isDesktop = useMediaQuery("(min-width: 48em)", false, { getInitialValueInEffect: false });
  const [desktopNavCollapsed, setDesktopNavCollapsed] = useState(false);
  const [bootstrapRequired, setBootstrapRequired] = useState<boolean | null>(null);
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [mediaEnabled, setMediaEnabled] = useState(true);
  const [setupDismissed, setSetupDismissed] = useState(false);

  const queryClient = useQueryClient();
  const startPage = useQuery({
    queryKey: ["start-page", userId],
    enabled: signedIn === true && role === "admin" && !!userId,
    queryFn: async () => (await api.uiPreferences(userId!)).preferences.startPage === "media" ? "media" : "control",
    retry: false,
    refetchOnWindowFocus: false,
  });
  const saveStart = useMutation({
    mutationFn: ({ id, page }: { id: string; page: string }) => api.saveUiPreferences(id, { startPage: page }),
    onSuccess: (_, { id, page }) => queryClient.setQueryData(["start-page", id], page),
  });

  const rootRoute = useCallback((): Route => role === "admin" && (!mediaEnabled || startPage.data !== "media")
    ? { name: "admin", area: "overview" } : { name: "home" }, [role, mediaEnabled, startPage.data]);

  // Resolve the root once. Changing the preference must not move an open page.
  useEffect(() => {
    if (route || !signedIn || needsSetup === null || (needsSetup && role === "admin" && !setupDismissed)) return;
    if (role === "admin" && userId && mediaEnabled && startPage.isFetching) return;
    setRoute(rootRoute());
  }, [route, signedIn, needsSetup, setupDismissed, role, userId, mediaEnabled, startPage.isFetching, rootRoute]);

  const refreshSession = useCallback(() => {
    void api
      .me()
      .then((response) => {
        setSignedIn(response.user !== null);
        setRole(response.user?.role ?? "");
        setUserId(response.user?.id ?? null);
        setUsername(response.user?.username ?? "");
        setAvatar(response.user?.avatar);
      })
      .catch(() =>
        api
          .history()
          .then(() => {
            setSignedIn(true);
            setRole("");
          })
          .catch(() => setSignedIn(false)),
      );
  }, []);

  // A browser with a session asks for the state of the setup together with the account, and not after it.
  const firstSetup = useRef<Promise<OnboardingState | null> | null>(null);
  useEffect(() => {
    if (/(?:^|;\s*)tantalar_csrf=/.test(document.cookie)) firstSetup.current = api.onboarding().catch(() => null);
    refreshSession();
  }, [refreshSession]);

  // Load the file of the first page while the session loads. An administrator without a requested page usually gets Control.
  useEffect(() => {
    const first = route?.name ?? (role === "admin" ? "admin" : undefined);
    if (first) PAGE_FILES[first]?.preload();
  }, [route?.name, role]);

  // Title return records and seeded titles belong to one account.
  const titleAccount = useRef(userId);
  useEffect(() => {
    if (titleAccount.current === userId) return;
    if (titleAccount.current !== null) {
      clearTitleReturn();
      clearCatalogQueries();
      clearSeriesMatches(queryClient);
      queryClient.removeQueries({ queryKey: ["resume"] });
      queryClient.removeQueries({ queryKey: ["library"] });
      queryClient.removeQueries({ queryKey: ["watch-sync"] });
      queryClient.removeQueries({ queryKey: ["watch-history"] });
    }
    titleAccount.current = userId;
  }, [userId, queryClient]);

  useEffect(() => {
    if (!userId) {
      setDesktopNavCollapsed(false);
      return;
    }
    try {
      setDesktopNavCollapsed(localStorage.getItem(`tantalar.navigation.collapsed.${userId}`) === "true");
    } catch {
      setDesktopNavCollapsed(false);
    }
  }, [userId]);

  useEffect(() => {
    void api
      .bootstrapStatus()
      .then((state) => setBootstrapRequired(state.required))
      .catch(() => setBootstrapRequired(false));
  }, []);

  useEffect(() => {
    if (signedIn !== true || bootstrapRequired !== false) {
      setNeedsSetup(null);
      // The first answer is old after a sign-in or a setup.
      if (signedIn === false || bootstrapRequired) firstSetup.current = null;
      return;
    }

    let active = true;
    const first = firstSetup.current;
    firstSetup.current = null;
    void Promise.resolve(first)
      .then((state) => state ?? api.onboarding())
      .then((state) => {
        if (active) { setNeedsSetup(!state.complete); setMediaEnabled(state.mediaEnabled !== false); }
      })
      .catch(() => {
        // Fail closed into the resumable setup view instead of bypassing it.
        if (active) setNeedsSetup(true);
      });

    return () => {
      active = false;
    };
  }, [bootstrapRequired, signedIn]);

  useEffect(() => {
    const onHashChange = (event: HashChangeEvent) => {
      const next = requestedRoute();
      trackPlayer(event.oldURL, hash => hash.replace(/^#\/?/, "") ? parseHash(hash).name : "root", next?.name === "player" ? next.fileId : null);
      trackManagedList(event.oldURL);
      setRoute(next ?? (signedIn && !startPage.isFetching ? rootRoute() : null));
      closeNav();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [closeNav, signedIn, startPage.isFetching, rootRoute]);

  useEffect(() => {
    const path = window.location.hash.replace(/^#\/?/, "");
    if (path.split("?")[0] === "library") {
      window.history.replaceState(null, "", "#/movies");
    } else if (path === "discover") {
      window.history.replaceState(null, "", `#${hashFor({ name: "admin", area: "media", child: "discover" })}`);
    } else if (path === "admin/audit/trajectories") {
      window.history.replaceState(null, "", `#${hashFor({ name: "admin", area: "audit", child: "trace" })}`);
    } else if (path === "admin/system/frontend") {
      window.history.replaceState(null, "", `#${hashFor({ name: "admin", area: "playback" })}`);
    } else if (path.startsWith("admin/jobs?") && route?.name === "admin" && route.area === "media") {
      window.history.replaceState(null, "", `#${hashFor(route)}`);
    }
  }, [route]);

  useEffect(() => {
    markDirectPlayer();
    return trackScroll();
  }, []);

  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const onlineNow = () => setOnline(true);
    const offlineNow = () => setOnline(false);
    window.addEventListener("online", onlineNow);
    window.addEventListener("offline", offlineNow);
    return () => {
      window.removeEventListener("online", onlineNow);
      window.removeEventListener("offline", offlineNow);
    };
  }, []);

  const navigate = useCallback((next: Route) => {
    window.location.hash = hashFor(next);
    setRoute(next);
    closeNav();
  }, [closeNav]);

  // The account screen returns to the exact page that opened it, with its tab, title or filters.
  const accountReturn = useRef<string | null>(null);
  const openAccount = (surface?: "control") => {
    if (route?.name !== "profile") accountReturn.current = window.location.hash || (route ? `#${hashFor(route)}` : null);
    navigate({ name: "profile", ...(surface ? { surface } : {}) });
  };

  // Keep the explorer's action cells mounted while the shell changes size.
  // A card for a whole film names no version, so the server chooses the best one.
  const watch = useCallback((fileId: string, anyVersion?: boolean) => navigate({ name: "player", fileId, ...(anyVersion ? { anyVersion } : {}) }), [navigate]);
  const playFromPlaylist = useCallback((fileId: string, playlistId: string) => navigate({ name: "player", fileId, playlistId }), [navigate]);

  useEffect(() => {
    if (route && signedIn && role === "admin" && !mediaEnabled && route.name !== "admin" && route.name !== "setup" && route.name !== "preferences" && route.name !== "profile") {
      navigate({ name: "admin", area: "overview" });
    }
  }, [signedIn, role, mediaEnabled, route, navigate]);

  if (
    signedIn === null
    || bootstrapRequired === null
    || (signedIn && bootstrapRequired === false && (needsSetup === null || (!route && (!needsSetup || role !== "admin" || setupDismissed))))
  ) {
    return (
      <Box mih="100vh" className="tantalar-loading" aria-busy="true">
        <BrandLogo />
        <Title order={3} c="dimmed">Loading Tantalar…</Title>
      </Box>
    );
  }

  if (bootstrapRequired) {
    return (
      <ThemeEngineProvider adminId={userId}>
      <NotificationProvider userId={userId} isAdmin navigate={navigate}>
      <SetupPage
        bootstrapRequired
        onAccountLoaded={setUserId}
        onFinished={(state) => {
          setMediaEnabled(state.mediaEnabled);
          setBootstrapRequired(false);
          setNeedsSetup(false);
          refreshSession();
          navigate({ name: "admin", area: "overview" });
        }}
        onExit={(state) => {
          setSetupDismissed(true);
          setMediaEnabled(state.mediaEnabled); setBootstrapRequired(false); setNeedsSetup(false);
          refreshSession(); navigate({ name: "admin", area: "overview" });
        }}
      />
      </NotificationProvider>
      </ThemeEngineProvider>
    );
  }

  if (!signedIn) return <ThemeEngineProvider adminId={null}><SignInPage onSignedIn={refreshSession} /></ThemeEngineProvider>;

  if ((needsSetup && !setupDismissed || route?.name === "setup") && role === "admin") {
    return (
      <ThemeEngineProvider adminId={userId}>
      <NotificationProvider userId={userId} isAdmin navigate={navigate}>
      <SetupPage
        bootstrapRequired={false}
        onFinished={(state) => { setNeedsSetup(false); setMediaEnabled(state.mediaEnabled); navigate({ name: "admin", area: "overview" }); }}
        onExit={(state) => { setSetupDismissed(true); setNeedsSetup(false); setMediaEnabled(state.mediaEnabled); navigate({ name: "admin", area: "overview" }); }}
      />
      </NotificationProvider>
      </ThemeEngineProvider>
    );
  }

  if (!route) return null;
  const isAdmin = role === "admin";
  // With Media disabled there is no Media shell to return to, so the account screen stays in Control.
  const isControl = isAdmin && (route.name === "admin" || (route.name === "profile" && (route.surface === "control" || !mediaEnabled)));
  const railCollapsed = isDesktop && desktopNavCollapsed;
  // The player fills the window. The header and navigation return when playback closes.
  const immersive = route.name === "player" && mediaEnabled;
  const routeKey = route.name === "admin" ? `admin-${route.area}-${route.child ?? "root"}` : route.name === "title" ? `title-${route.fileId}` : route.name === "person" ? `person-${route.person}` : route.name;

  const startPageSelect = isAdmin && mediaEnabled && userId ? (describedBy: string) => (
    <NativeSelect
      aria-label="Start page"
      aria-describedby={describedBy}
      className="tantalar-profile-start"
      data={[{ value: "control", label: "Control" }, { value: "media", label: "Media" }]}
      value={startPage.data ?? "control"}
      disabled={startPage.isFetching || saveStart.isPending}
      error={saveStart.isError ? "Could not save your start page. Try again." : startPage.isError ? "Could not load your start page." : undefined}
      onChange={event => saveStart.mutate({ id: userId, page: event.currentTarget.value })}
    />
  ) : undefined;
  const openNotifications = () => navigate(isControl ? { name: "admin", area: "system", child: "notifications" } : { name: "preferences" });

  const page = (() => {
    if (!mediaEnabled && route.name !== "admin" && route.name !== "preferences" && route.name !== "profile") return (
      <Paper withBorder p="lg"><Title order={1}>Tantalar Media is disabled</Title><Text>Contact the administrator to enable Media or use your configured media frontend.</Text></Paper>
    );
    switch (route.name) {
      case "player": {
        const origin = playerOrigin();
        return (
          <PlayerPage fileId={route.fileId} playlistId={route.playlistId} anyVersion={route.anyVersion} versionId={route.versionId} back={{
            label: origin ? PLAYER_BACK_LABELS[origin] ?? "Back" : route.playlistId ? "Back to playlist" : "Back to Media",
            onBack: () => playerOrigin() ? window.history.back() : navigate(route.playlistId ? { name: "playlist", playlistId: route.playlistId } : { name: "home" }),
          }} />
        );
      }
      case "title":
        return <MediaTitlePage key={route.fileId} fileId={route.fileId} onWatch={watch} onBack={() => navigate({ name: "home" })} />;
      case "person":
        return <PersonPage key={route.person} name={route.person} onWatch={watch} />;
      case "movies":
        return <CatalogPage key={route.name} kindFilter="movie" heading="Movies" onWatch={watch} />;
      case "series":
        return <CatalogPage key={route.name} kindFilter="series" heading="Series" onWatch={watch} />;
      case "calendar":
        return <CalendarPage />;
      case "activity":
        return <MediaActivityPage onWatch={watch} />;
      case "favourites":
        return <FavouritesPage onWatch={watch} />;
      case "playlists":
        return <PlaylistsPage />;
      case "playlist":
        return <PlaylistPage playlistId={route.playlistId} onPlay={playFromPlaylist} />;
      case "preferences":
        return <NotificationsPage isAdmin={isAdmin} surface="media" />;
      case "profile":
        return userId ? (
          <ProfilePage
            userId={userId}
            username={username}
            role={role}
            avatar={profile.data?.user.avatar ?? avatar}
            onAvatarSaved={setAvatar}
            onUsernameSaved={name => {
              setUsername(name);
              void queryClient.invalidateQueries({ queryKey: ["profile", userId] });
              void queryClient.invalidateQueries({ queryKey: ["admin", "users"] });
            }}
            joined={profile.data?.user.createdAt}
            startPage={startPageSelect}
            mediaEnabled={mediaEnabled}
            onBack={accountReturn.current ? () => { window.location.hash = accountReturn.current!; } : undefined}
            onThemes={isAdmin ? () => navigate({ name: "admin", area: "system", child: "appearance" }) : undefined}
            onNotifications={openNotifications}
            onSignOut={() => setSignOutOpen(true)}
          />
        ) : null;
      case "admin":
        if (!isAdmin) {
          return (
            <Paper className="tantalar-access-state" withBorder p="xl" radius="md" role="alert">
              <Title order={2}>Administrator access required</Title>
              <Text c="dimmed" mt="xs">Control is only available to administrator accounts.</Text>
              <Button mt="lg" onClick={() => navigate({ name: "home" })}>Back to Media</Button>
            </Paper>
          );
        }
        return (
          <ControlPage
            area={route.area}
            child={route.child}
            release={route.release}
            manage={route.manage}
            discoverRequest={route}
            tab={route.tab}
            issue={route.issue}
            record={route.record}
            onRecordClose={() => navigate({ ...route, record: undefined })}
            onTabChange={tab => navigate({ ...route, tab, issue: undefined, record: undefined })}
            matching={route.matching}
            onMatchingChange={matching => navigate({ name: "admin", area: "media", child: "matching", ...(matching ? { matching } : {}) })}
            adminId={userId}
            mediaEnabled={mediaEnabled}
            onMediaEnabledChange={setMediaEnabled}
            onOpenRelease={(target) => navigate({ name: "admin", area: "media", child: "managed", release: target })}
            onNavigate={(area, child) => navigate(child ? { name: "admin", area, child } : { name: "admin", area })}
          />
        );
      default:
        return <HomePage onWatch={watch} />;
    }
  })();

  const mediaNavigation = MEDIA_NAV.map((item) => {
    const Icon = item.icon;
    const current = route.name === item.route || (item.route === "playlists" && route.name === "playlist");
    return (
      <NavLink
        key={item.route}
        component="button"
        className={`tantalar-nav-link${railCollapsed ? " tantalar-nav-link--rail" : ""}`}
        data-testid={`nav-${item.route}`}
        label={railCollapsed ? undefined : item.label}
        aria-label={item.label}
        title={railCollapsed ? item.label : undefined}
        leftSection={<Icon className="tantalar-nav-icon" fill="currentColor" aria-hidden="true" />}
        active={current}
        aria-current={current ? "page" : undefined}
        onClick={() => navigate({ name: item.route })}
      />
    );
  });

  const toggleDesktopNavigation = () => {
    const next = !desktopNavCollapsed;
    setDesktopNavCollapsed(next);
    if (!userId) return;
    try {
      localStorage.setItem(`tantalar.navigation.collapsed.${userId}`, String(next));
    } catch {
      // Browser storage can be unavailable. The current session still works.
    }
  };

  const navigationToggle = isDesktop ? (
    <ActionIcon
      variant="subtle"
      size="lg"
      className="tantalar-nav-collapse"
      aria-label={railCollapsed ? "Expand navigation" : "Collapse navigation"}
      aria-expanded={!railCollapsed}
      aria-controls="tantalar-navbar"
      title={railCollapsed ? "Expand navigation" : "Collapse navigation"}
      onClick={toggleDesktopNavigation}
    >
      {railCollapsed
        ? <IconChevronRight className="tantalar-nav-icon" aria-hidden="true" />
        : <IconChevronLeft className="tantalar-nav-icon" aria-hidden="true" />}
    </ActionIcon>
  ) : null;

  return (
    <CollectionUserContext.Provider key={userId ?? "anonymous"} value={userId}>
    <ThemeEngineProvider adminId={userId}>
      <GlassPreferenceProvider userId={userId}>
      <NotificationProvider userId={userId} isAdmin={isAdmin} navigate={navigate} surface={isControl ? "control" : "media"}>
      <MediaListsProvider userId={userId}>
        <ClientIncidentReporter enabled={isAdmin} />
        <SurfaceMarker surface={isControl ? "control" : "media"} />
        <Button component="a" href="#main-content" variant="light" data-testid="skip-link" className="tantalar-skip-link">
          Skip to content
        </Button>
        <AppShell
          className={isControl ? "tantalar-shell" : "tantalar-shell tantalar-media"}
          header={{ height: 64 }}
          navbar={{ width: railCollapsed ? 68 : isControl ? 256 : 240, breakpoint: "sm", collapsed: { mobile: !navOpen } }}
          padding={0}
          disabled={immersive}
        >
          <AppShell.Header className="tantalar-shell-header">
          <Group h="100%" px={{ base: "sm", sm: "md" }} justify="space-between" wrap="nowrap" gap="sm">
            <Group gap="sm" wrap="nowrap">
              <Burger
                opened={navOpen}
                onClick={toggleNav}
                hiddenFrom="sm"
                aria-label="Navigation menu"
                aria-expanded={navOpen}
                aria-controls="tantalar-navbar"
              />
              <div className="tantalar-brand">
                <a href="#/" aria-label="Tantalar home">
                  {isControl ? <BrandLogo /> : <MediaBrandLogo />}
                  {isControl ? (
                    // Narrow phones show the Modular A symbol alone, so the header search fits.
                    <svg className="tantalar-brand__mark" viewBox="0 0 100 96" aria-hidden="true" focusable="false">
                      <rect width="65" height="28" />
                      <rect x="71" width="29" height="28" />
                      <rect x="34" y="34" width="32" height="62" />
                    </svg>
                  ) : null}
                </a>
                <Text size="xs" className="tantalar-surface-name">{isControl ? "Control" : "Media"}</Text>
                <ProductVersion checkUpdates={isControl && !(route.name === "admin" && route.area === "overview")} />
              </div>
            </Group>
            {isControl ? (
              <GlobalSearch
                onOpenPage={navigate}
                onOpenTitle={(item) => navigate(item.target
                  ? { name: "admin", area: "media", child: "managed", manage: { kind: item.target.kind, id: item.target.id } }
                  : { name: "admin", area: "media", child: "matching", matching: { fileId: item.fileId } })}
                onOpenDiscover={(query) => navigate({ name: "admin", area: "media", child: "discover", query })}
              />
            ) : mediaEnabled && !immersive ? (
              // The player owns the keyboard, so the search and its shortcuts leave with the header.
              <MediaSearch />
            ) : null}
            <Group gap="xs" wrap="nowrap">
              {isControl ? <ActivityIndicator playbackPage={route.name === "admin" && route.area === "playback"} /> : <MediaActivityIndicator isAdmin={isAdmin} />}
              {isControl && mediaEnabled ? (
                <ActionIcon variant="subtle" size="lg" className="tantalar-surface-switch" aria-label="Back to Media" title="Back to Media" data-testid="back-to-media"
                  onClick={() => navigate({ name: "home" })}>
                  <IconPlayRectangleFill className="tantalar-nav-icon" aria-hidden="true" />
                </ActionIcon>
              ) : null}
              {!isControl && isAdmin ? (
                <ActionIcon variant="subtle" size="lg" className="tantalar-surface-switch" aria-label="Open Control" title="Open Control" data-testid="open-control"
                  onClick={() => navigate({ name: "admin", area: "overview" })}>
                  <IconGearshapeFill className="tantalar-nav-icon" aria-hidden="true" />
                </ActionIcon>
              ) : null}
            </Group>
          </Group>
          </AppShell.Header>

          <AppShell.Navbar
          id="tantalar-navbar"
          className="tantalar-shell-navbar"
          aria-label={isControl ? "Control navigation" : "Media navigation"}
        >
          {isControl ? null : <div className="tantalar-nav-header" data-collapsed={railCollapsed || undefined}>{navigationToggle}</div>}
          {isControl ? (
            <ActiveControlNavigation
              area={route.name === "admin" ? route.area : undefined}
              child={route.name === "admin" ? route.child : undefined}
              collapsed={railCollapsed}
              onNavigate={(area, child, issue) => navigate({ name: "admin", area, ...(child ? { child } : {}), ...(issue ? { issue } : {}) })}
            />
          ) : (
            <Stack gap={2} p="xs" className="tantalar-navigation" data-collapsed={railCollapsed}>
              {mediaNavigation}
            </Stack>
          )}
          {/* The Control links start directly below the logo, so the button is after them. */}
          {isControl && isDesktop ? <div className="tantalar-nav-header tantalar-nav-header--end" data-collapsed={railCollapsed || undefined}>{navigationToggle}</div> : null}
          <div
            className="tantalar-navigation-footer tantalar-account-footer"
            data-collapsed={railCollapsed || undefined}
          >
            <button
              type="button"
              className="tantalar-account-footer__profile"
              aria-label={`Edit profile for ${username}`}
              aria-current={route.name === "profile" ? "page" : undefined}
              title={railCollapsed ? username : undefined}
              onClick={() => {
                saveStart.reset();
                openAccount(isControl ? "control" : undefined);
              }}
            >
              <span className="tantalar-account-footer__avatar"><ProfilePicture avatar={profile.data?.user.avatar ?? avatar} name={username} decorative /></span>
              {!railCollapsed ? (
                <span className="tantalar-account-footer__copy">
                  <span className="tantalar-account-footer__name">{username}</span>
                  <span className="tantalar-account-footer__role">{isAdmin ? (isControl ? "Administrator" : "Admin") : "Viewer"}</span>
                </span>
              ) : null}
            </button>
            {!isControl ? <ColourModeSwitch compact /> : null}
            <ActionIcon
              variant="subtle" size="lg"
              data-testid="nav-notifications"
              aria-label="Notifications"
              title="Notifications"
              aria-current={route.name === "preferences" || (route.name === "admin" && route.area === "system" && route.child === "notifications") ? "page" : undefined}
              onClick={openNotifications}
            >{isControl
              ? <IconBell className="tantalar-nav-icon" fill="currentColor" aria-hidden="true" />
              : <IconBellFill className="tantalar-nav-icon" aria-hidden="true" />}</ActionIcon>
            <ActionIcon variant="subtle" size="lg" aria-label="Sign out" title="Sign out" onClick={() => setSignOutOpen(true)}>
              {isControl
                ? <IconRectanglePortraitAndArrowRight className="tantalar-nav-icon" aria-hidden="true" />
                : <IconRectanglePortraitAndArrowRightFill className="tantalar-nav-icon" aria-hidden="true" />}
            </ActionIcon>
          </div>
          </AppShell.Navbar>

          <AppShell.Main id="main-content" className="tantalar-shell-main">
          {!online ? (
            <div role="alert" data-testid="offline-banner" className="tantalar-offline-banner">
              You are offline. Showing the last loaded information.
            </div>
          ) : null}
          <Container fluid className={immersive ? "tantalar-page-container tantalar-page-container--immersive" : "tantalar-page-container"}>
            <ErrorBoundary
              resetKey={routeKey}
              title="This area could not be displayed"
              actionLabel="Back to Media home"
              onReset={() => navigate({ name: "home" })}
            >
              <MediaAccessContext.Provider value={isAdmin}>
                {page}
              </MediaAccessContext.Provider>
            </ErrorBoundary>
          </Container>
          </AppShell.Main>
        </AppShell>
        <ActionNotice message={accountNotice} title="Account" severity={accountSeverity} revision={accountRevision} inline={false} />
        <Modal opened={signOutOpen} onClose={() => { if (!signingOut) setSignOutOpen(false); }} title="Sign out of Tantalar?" closeButtonProps={{ "aria-label": "Close sign out confirmation" }} centered size="sm">
          <Stack>
            <Text size="sm">You’ll need to sign in again on this device.</Text>
            <Group justify="flex-end">
              <Button variant="default" disabled={signingOut} onClick={() => setSignOutOpen(false)}>Cancel</Button>
              <Button loading={signingOut} onClick={async () => {
                setSigningOut(true);
                try {
                  await api.logout();
                  clearTitleReturn();
                  clearCatalogQueries();
                  clearSeriesMatches(queryClient);
                  queryClient.removeQueries({ queryKey: ["resume"] });
                  queryClient.removeQueries({ queryKey: ["library"] });
                  queryClient.removeQueries({ queryKey: ["watch-sync"] });
                  queryClient.removeQueries({ queryKey: ["watch-history"] });
                  setSignOutOpen(false);
                  accountReturn.current = null;
                  setSignedIn(false);
                  setUserId(null);
                  setSetupDismissed(false);
                  window.history.replaceState(null, "", window.location.pathname + window.location.search);
                  setRoute(null);
                } catch {
                  setAccountNotice("Sign out failed. Try again.", "error");
                } finally {
                  setSigningOut(false);
                }
              }}>Sign out</Button>
            </Group>
          </Stack>
        </Modal>
      </MediaListsProvider>
      </NotificationProvider>
      </GlassPreferenceProvider>
    </ThemeEngineProvider>
    </CollectionUserContext.Provider>
  );
}

export function App() {
  return (
    <ErrorBoundary
      title="Tantalar could not start"
      actionLabel="Reload Tantalar"
      onReset={() => window.location.reload()}
    >
      <ProductApp />
    </ErrorBoundary>
  );
}
