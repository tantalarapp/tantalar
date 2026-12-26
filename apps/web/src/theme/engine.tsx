/**
 * Theme engine: applies the shared `--tantalar-*` token layer to
 * the document, previews overrides live, and persists the active theme via
 * per-user UI preferences + the themes table. Preview state is separate from
 * saved state so "revert" is always possible without a reload.
 */
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMantineColorScheme } from "@mantine/core";
import {
  applyTokens,
  resolveThemeTokens,
  sanitizeTokenOverrides,
  schemeOf,
  TOKEN_PREFIX,
  type ThemeScheme,
  type TokenMap,
} from "./tokens";
import { api, type TrajectoryEvent } from "../api";
import {
  isNewerTheme, readStoredTheme, readThemeMessage, readThemePreferences, sameTheme, themeStorageKey,
  type ThemeMessage, type ThemePreferences,
} from "./sync";

export interface SavedTheme {
  readonly id: string;
  readonly name: string;
  readonly tokens: TokenMap;
}

interface ThemeContextValue {
  /** Current saved or optimistic overrides; null before the engine initializes. */
  saved: TokenMap | null;
  /** Live preview overrides currently applied on top of saved. */
  preview: TokenMap | null;
  themes: readonly SavedTheme[];
  activeThemeId: string | null;
  /** Built-in light/dark scheme; persisted per user. */
  scheme: ThemeScheme;
  setScheme: (scheme: ThemeScheme) => Promise<boolean>;
  /** Changes from another tab or device invalidate an applied editor preview. */
  externalRevision: number;
  applyPreview: (tokens: Record<string, string>) => { ok: boolean; errors?: string[] };
  clearPreview: () => void;
  /** Persist preview (or explicit tokens) as the user's theme + preference. */
  save: (name: string, tokens: TokenMap) => Promise<boolean>;
  /** Activate an existing saved theme for the current user. */
  activate: (themeId: string) => Promise<boolean>;
  /** Apply a built-in complete palette without creating a saved-theme record. */
  activatePreset: (scheme: ThemeScheme, tokens: TokenMap) => Promise<boolean>;
  /** Drop preview and re-apply the last saved state. */
  revert: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme outside ThemeEngineProvider");
  return ctx;
}

export function ThemeEngineProvider({ children, adminId }: { children: React.ReactNode; adminId: string | null }) {
  const [saved, setSaved] = useState<TokenMap | null>(null);
  const [preview, setPreview] = useState<TokenMap | null>(null);
  const [themes, setThemes] = useState<readonly SavedTheme[]>([]);
  const [activeThemeId, setActiveThemeId] = useState<string | null>(null);
  // Built-in light/dark scheme. Dark stays the product default.
  const [scheme, setSchemeState] = useState<ThemeScheme>("dark");
  const [externalRevision, setExternalRevision] = useState(0);
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  // Plain HTTP installations can lack randomUUID; this identifier is not a secret.
  const [source] = useState(() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const latestMessage = useRef<ThemeMessage | null>(null);
  const currentPreferences = useRef<ThemePreferences | null>(null);
  const committed = useRef<ThemePreferences | null>(null);
  const revision = useRef(0);
  const pendingChange = useRef<number | null>(null);
  const lifecycle = useRef(0);
  const localOperation = useRef(0);
  const externalChange = useRef(0);
  const saveQueue = useRef<Promise<unknown> | null>(null);
  // A completed PUT can still require publication or reconciliation.
  const unpublishedWrite = useRef<ThemePreferences | null>(null);

  const applyPreferences = useCallback((preferences: ThemePreferences, keepPreview = false) => {
    revision.current++;
    if (!keepPreview && !sameTheme(currentPreferences.current, preferences)) setPreview(null);
    currentPreferences.current = preferences;
    setSchemeState(preferences.colorScheme);
    setActiveThemeId(preferences.themeId);
    setSaved(preferences.tokenOverrides);
  }, []);

  const applyExternalPreferences = useCallback((preferences: ThemePreferences) => {
    committed.current = preferences;
    externalChange.current++;
    if (!sameTheme(currentPreferences.current, preferences)) setExternalRevision((value) => value + 1);
    applyPreferences(preferences);
  }, [applyPreferences]);

  const adoptStoredUpdate = useCallback(() => {
    const stored = readStoredTheme(adminId);
    if (!stored || stored.source === source || !isNewerTheme(stored, latestMessage.current)) return false;
    latestMessage.current = stored;
    applyExternalPreferences(stored);
    return true;
  }, [adminId, source, applyExternalPreferences]);

  const publishPreferences = useCallback((preferences: ThemePreferences, external = false) => {
    const stored = readStoredTheme(adminId);
    const message: ThemeMessage = {
      ...preferences,
      source,
      version: Math.max(Date.now(), (latestMessage.current?.version ?? 0) + 1, (stored?.version ?? 0) + 1),
    };
    latestMessage.current = message;
    committed.current = preferences;
    unpublishedWrite.current = null;
    if (external) applyExternalPreferences(preferences);
    else applyPreferences(preferences);
    setPreview(null);
    try { localStorage.setItem(themeStorageKey(adminId), JSON.stringify(message)); } catch { /* Keep the local theme usable. */ }
  }, [adminId, source, applyPreferences, applyExternalPreferences]);

  // Publish only after persistence, so a visibility read cannot restore an old
  // server selection between receiving a message and completing its save.
  const changePreferences = useCallback((prepare: () => Promise<ThemePreferences>) => {
    const operation = ++localOperation.current;
    const identity = lifecycle.current;
    const externalAtStart = externalChange.current;
    revision.current++;
    pendingChange.current = operation;
    const reconcile = async (preferences: ThemePreferences | null) => {
      const startedAt = revision.current;
      const result = await api.uiPreferences(adminId!);
      if (lifecycle.current !== identity || localOperation.current !== operation) return false;
      if (revision.current !== startedAt || adoptStoredUpdate()) {
        throw new Error("The active theme changed. Try your selection again.");
      }
      const persisted = readThemePreferences(result.preferences);
      publishPreferences(persisted, !sameTheme(currentPreferences.current, persisted) && !sameTheme(preferences, persisted));
      if (!sameTheme(preferences, persisted)) throw new Error("The latest saved theme is active. Your selection was superseded.");
      return true;
    };
    const externalStop = () => {
      if (unpublishedWrite.current && adminId) return reconcile(null);
      throw new Error("The active theme changed. Try your selection again.");
    };
    // Keep every local write behind the preceding write. New local actions
    // silently supersede old feedback; external changes require reconciliation.
    const task = (saveQueue.current ?? Promise.resolve()).then(async () => {
      if (lifecycle.current !== identity || localOperation.current !== operation) return false;
      if (externalChange.current !== externalAtStart) return externalStop();
      const preferences = await prepare();
      if (lifecycle.current !== identity || localOperation.current !== operation) return false;
      if (externalChange.current !== externalAtStart) return externalStop();
      if (adminId) await api.saveUiPreferences(adminId, { ...preferences });
      if (lifecycle.current !== identity) return false;
      if (adminId) unpublishedWrite.current = preferences;
      if (localOperation.current !== operation) {
        adoptStoredUpdate();
        if (externalChange.current === externalAtStart) committed.current = preferences;
        return false;
      }
      adoptStoredUpdate();
      if (externalChange.current !== externalAtStart && adminId) {
        // A superseded request can still finish last on the server. Reconcile
        // that committed value instead of leaving every tab on an older save.
        return reconcile(preferences);
      }
      publishPreferences(preferences);
      return true;
    });
    const finished = task.catch((cause: unknown) => {
      if (lifecycle.current !== identity || localOperation.current !== operation) return false;
      applyPreferences(committed.current ?? readThemePreferences({}), true);
      throw cause;
    }).finally(() => {
      if (pendingChange.current === operation) pendingChange.current = null;
    });
    // A failed operation must not poison the queue for the next local action.
    saveQueue.current = finished.catch(() => undefined);
    return finished;
  }, [adminId, adoptStoredUpdate, applyPreferences, publishPreferences]);

  // Storage events carry one complete saved selection. Preview never enters storage.
  // Initialize cached preferences before paint, including under StrictMode.
  useLayoutEffect(() => {
    lifecycle.current++;
    let cancelled = false;
    let loading = false;
    const key = themeStorageKey(adminId);
    latestMessage.current = null;
    currentPreferences.current = null;
    pendingChange.current = null;
    localOperation.current++;
    saveQueue.current = Promise.resolve();
    unpublishedWrite.current = null;
    revision.current++;
    committed.current = readThemePreferences({});
    applyPreferences(committed.current);
    const stored = readStoredTheme(adminId);
    if (stored) {
      latestMessage.current = stored;
      committed.current = stored;
      applyPreferences(stored);
    }

    const receive = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage || event.key !== key) return;
      const message = readThemeMessage(event.newValue);
      if (!message || message.source === source || !isNewerTheme(message, latestMessage.current)) return;
      latestMessage.current = message;
      applyExternalPreferences(message);
    };
    const reload = async () => {
      if (loading || pendingChange.current !== null) return;
      loading = true;
      const startedAt = revision.current;
      const [prefs, catalogue] = await Promise.all([
        adminId ? api.uiPreferences(adminId).then((r) => r.preferences).catch(() => null) : Promise.resolve(null),
        adminId ? api.themes().then((r) => r.themes).catch(() => null) : Promise.resolve(null),
      ]);
      loading = false;
      if (cancelled || revision.current !== startedAt) return;
      if (catalogue) setThemes(catalogue.flatMap((theme) => {
        const checked = sanitizeTokenOverrides(theme.tokens);
        return checked.ok ? [{ ...theme, tokens: checked.tokens }] : [];
      }));
      // A storage event can lag behind its write. Do not publish an older read
      // with a freshly incremented version over that unseen saved selection.
      if (adoptStoredUpdate()) {
        // Accepted limit: a different server value from another device waits
        // for the next visibility event after this newer stored message wins.
        return;
      }
      if (prefs) {
        const preferences = readThemePreferences(prefs);
        if (!sameTheme(currentPreferences.current, preferences)) {
          publishPreferences(preferences, true);
        }
        else {
          committed.current = preferences;
          unpublishedWrite.current = null;
          applyPreferences(preferences);
        }
      }
    };
    const visible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    window.addEventListener("storage", receive);
    document.addEventListener("visibilitychange", visible);
    void reload();
    return () => {
      cancelled = true;
      lifecycle.current++;
      revision.current++;
      window.removeEventListener("storage", receive);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [adminId, source, applyPreferences, applyExternalPreferences, adoptStoredUpdate, publishPreferences]);

  // Apply saved + preview to :root whenever either changes. The scheme is a
  // base palette: light swaps in the light token set under any overrides.
  // Update both systems before the browser can paint an intermediate theme.
  useLayoutEffect(() => {
    applyTokens(document.documentElement, resolveThemeTokens(scheme, saved, preview));
    if (colorScheme !== scheme) setColorScheme(scheme);
  }, [saved, preview, scheme, colorScheme, setColorScheme]);

  /** Switch the built-in scheme and persist the choice per user. */
  const setScheme = useCallback(
    async (next: ThemeScheme) => {
      const preferences = { colorScheme: next, themeId: null, tokenOverrides: {} };
      applyPreferences(preferences);
      setPreview(null);
      return changePreferences(async () => preferences);
    },
    [applyPreferences, changePreferences],
  );

  const applyPreview = useCallback((tokens: Record<string, string>) => {
    const result = sanitizeTokenOverrides(tokens);
    if (!result.ok) return { ok: false as const, errors: result.errors };
    setPreview(result.tokens);
    return { ok: true as const };
  }, []);

  const clearPreview = useCallback(() => setPreview(null), []);

  const revert = useCallback(() => {
    setPreview(null);
    applyTokens(document.documentElement, resolveThemeTokens(scheme, saved));
  }, [saved, scheme]);

  const save = useCallback(
    async (name: string, tokens: TokenMap) => {
      // Every colour is saved, so the theme looks the same in light and in dark mode.
      const merged = resolveThemeTokens(scheme, saved, tokens);
      // Persist as a named theme, then point the user's preference at it and
      // store the raw overrides so the tokens survive theme deletion.
      const identity = lifecycle.current;
      let createdTheme = false;
      let applied = false;
      let savedAt = revision.current;
      try {
        applied = await changePreferences(async () => {
          const created = await api.saveTheme(
            null,
            name,
            Object.fromEntries(Object.entries(merged).map(([key, value]) => [`${TOKEN_PREFIX}${key}`, value])),
          );
          createdTheme = true;
          const themeId = (created as { theme?: { id?: string } }).theme?.id ?? null;
          return { colorScheme: schemeOf(merged, scheme), themeId, tokenOverrides: merged };
        });
        savedAt = revision.current;
      } finally {
        if (createdTheme && lifecycle.current === identity) {
          const catalogue = await api.themes().then((r) => r.themes).catch(() => []);
          if (lifecycle.current === identity) setThemes(catalogue.flatMap((theme) => {
            const checked = sanitizeTokenOverrides(theme.tokens);
            return checked.ok ? [{ ...theme, tokens: checked.tokens }] : [];
          }));
        }
      }
      return applied && lifecycle.current === identity && revision.current === savedAt;
    },
    [saved, scheme, changePreferences],
  );

  const activate = useCallback(
    async (themeId: string) => {
      const selected = themes.find((theme) => theme.id === themeId);
      if (!selected) throw new Error("Saved theme not found.");
      return changePreferences(async () => ({ colorScheme: schemeOf(selected.tokens, scheme), themeId, tokenOverrides: selected.tokens }));
    },
    [scheme, themes, changePreferences],
  );

  const activatePreset = useCallback(
    async (nextScheme: ThemeScheme, tokens: TokenMap) => {
      const checked = sanitizeTokenOverrides(tokens as Record<string, string>);
      if (!checked.ok) throw new Error(checked.errors.join(" "));
      return changePreferences(async () => ({ colorScheme: nextScheme, themeId: null, tokenOverrides: checked.tokens }));
    },
    [changePreferences],
  );

  const value = useMemo<ThemeContextValue>(
    () => ({ saved, preview, themes, activeThemeId, scheme, externalRevision, setScheme, applyPreview, clearPreview, save, activate, activatePreset, revert }),
    [saved, preview, themes, activeThemeId, scheme, externalRevision, setScheme, applyPreview, clearPreview, save, activate, activatePreset, revert],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/** Fetch events for the Activity/Trajectory view. */
export function fetchTrajectoryEvents(
  filters: { typePrefix?: string; subject?: string; correlationId?: string; limit?: number },
): Promise<{ events: TrajectoryEvent[] }> {
  return api.events(filters);
}
