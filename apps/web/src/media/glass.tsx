/**
 * Media glass preference: how much artwork shows through Media panels, the
 * shell and the player HUD. The level is a per-user display choice. It is
 * stored on this device for an instant first paint and in the account's UI
 * preferences so it follows the user. Control never reads it.
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { api } from "../api";
import { SegmentedSwitch } from "../components/SegmentedSwitch";

export type GlassLevel = "solid" | "frosted" | "clear";

export const DEFAULT_GLASS_LEVEL: GlassLevel = "frosted";
export const GLASS_PREFERENCE_KEY = "mediaGlass";
export const GLASS_LEVELS: ReadonlyArray<{ value: GlassLevel; label: string }> = [
  { value: "solid", label: "Solid" },
  { value: "frosted", label: "Frosted" },
  { value: "clear", label: "Clear" },
];

export const glassStorageKey = (userId: string | null) => `tantalar.media.glass.${userId ?? "anonymous"}`;

export function readGlassLevel(value: unknown): GlassLevel | null {
  return value === "solid" || value === "frosted" || value === "clear" ? value : null;
}

function storedLevel(userId: string | null): GlassLevel | null {
  try {
    return readGlassLevel(localStorage.getItem(glassStorageKey(userId)));
  } catch {
    return null;
  }
}

interface GlassContextValue {
  readonly level: GlassLevel;
  readonly setLevel: (level: GlassLevel) => void;
  /** The device asks for less transparency, so surfaces render solid. */
  readonly reducedTransparency: boolean;
  readonly saveError: boolean;
}

const GlassContext = createContext<GlassContextValue | null>(null);

export function useGlassPreference(): GlassContextValue | null {
  return useContext(GlassContext);
}

export function GlassPreferenceProvider({ userId, children }: { userId: string | null; children: ReactNode }) {
  const [level, setLevelState] = useState<GlassLevel>(() => storedLevel(userId) ?? DEFAULT_GLASS_LEVEL);
  const [saveError, setSaveError] = useState(false);
  const touched = useRef(false);
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const reducedTransparency = useMediaQuery("(prefers-reduced-transparency: reduce)", false, { getInitialValueInEffect: false });

  // The attribute lives on the root so portalled Media dialogs read it too.
  useLayoutEffect(() => {
    document.documentElement.dataset.glass = level;
  }, [level]);
  useLayoutEffect(() => () => { delete document.documentElement.dataset.glass; }, []);

  useEffect(() => {
    touched.current = false;
    setSaveError(false);
    setLevelState(storedLevel(userId) ?? DEFAULT_GLASS_LEVEL);
    if (!userId) return;
    let cancelled = false;
    // A load failure keeps the device copy. It must never break the shell.
    void Promise.resolve().then(() => api.uiPreferences(userId)).then(({ preferences }) => {
      const saved = readGlassLevel(preferences?.[GLASS_PREFERENCE_KEY]);
      if (cancelled || touched.current || !saved) return;
      setLevelState(saved);
      try { localStorage.setItem(glassStorageKey(userId), saved); } catch { /* The account copy still applies. */ }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [userId]);

  useEffect(() => {
    const key = glassStorageKey(userId);
    const receive = (event: StorageEvent) => {
      if (event.key !== key) return;
      const next = readGlassLevel(event.newValue);
      if (next) { touched.current = true; setLevelState(next); }
    };
    window.addEventListener("storage", receive);
    return () => window.removeEventListener("storage", receive);
  }, [userId]);

  const setLevel = useCallback((next: GlassLevel) => {
    touched.current = true;
    setLevelState(next);
    try { localStorage.setItem(glassStorageKey(userId), next); } catch { /* The account copy still applies. */ }
    if (!userId) return;
    // Serialize writes so the last choice is the one the server keeps.
    saveQueue.current = saveQueue.current.catch(() => undefined)
      .then(() => api.saveUiPreferences(userId, { [GLASS_PREFERENCE_KEY]: next }))
      .then(() => setSaveError(false), () => setSaveError(true));
  }, [userId]);

  const value = useMemo(() => ({ level, setLevel, reducedTransparency, saveError }), [level, setLevel, reducedTransparency, saveError]);
  return <GlassContext.Provider value={value}>{children}</GlassContext.Provider>;
}

/** One control for both the account screen and Control Appearance. */
export function GlassPreferenceControl({ layout = "stack" }: { layout?: "stack" | "row" }) {
  const glass = useGlassPreference();
  const labelId = useId();
  const descriptionId = useId();
  if (!glass) return null;
  return (
    <div className={layout === "row" ? "tantalar-display-row tantalar-glass-control" : "tantalar-glass-control"} data-layout={layout}>
      <div className={layout === "row" ? "tantalar-display-row__copy" : "tantalar-glass-control__copy"}>
        <Text component="span" size="sm" fw={600} id={labelId}>Media glass</Text>
        <Text component="span" size="xs" c="dimmed" id={descriptionId}>
          How much artwork shows through Media panels and player controls
        </Text>
      </div>
      <SegmentedSwitch
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        data-testid="media-glass-control"
        size="xs"
        value={glass.level}
        onChange={(value) => { const next = readGlassLevel(value); if (next) glass.setLevel(next); }}
        data={GLASS_LEVELS.map((option) => ({ value: option.value, label: option.label }))}
      />
      {glass.reducedTransparency ? (
        <Text size="xs" c="dimmed" className="tantalar-glass-control__note">
          Your device asks for less transparency, so Media shows solid surfaces.
        </Text>
      ) : null}
      {glass.saveError ? (
        <Text size="xs" role="status" className="tantalar-glass-control__note">
          Could not save this setting to your account.
        </Text>
      ) : null}
    </div>
  );
}
