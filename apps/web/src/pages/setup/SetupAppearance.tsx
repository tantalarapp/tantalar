/** Appearance step: the Control theme picker and editor. A theme is saved to this account as soon as it is chosen. */
import { useCallback, useEffect } from "react";
import { useTheme } from "../../theme/engine";
import { BUILT_IN_THEMES, DEFAULT_TOKENS, resolveThemeTokens } from "../../theme/tokens";
import { AppearanceSettings } from "../SettingsPage";

/** `onBlocked` receives the reason that Continue must wait, or null. */
export function SetupAppearance({ userId, onBlocked }: {
  readonly userId: string | null;
  readonly onBlocked: (reason: string | null) => void;
}) {
  const draftChanged = useCallback((unsaved: boolean) => {
    onBlocked(unsaved ? "Save your colours, or select Revert changes." : null);
  }, [onBlocked]);
  useEffect(() => () => onBlocked(null), [onBlocked]);
  return <AppearanceSettings adminId={userId} variant="setup" onDraftChange={draftChanged} />;
}

/** The name of the theme this account uses, for the setup review. */
export function useActiveThemeName(): string {
  const theme = useTheme();
  const saved = theme.themes.find(entry => entry.id === theme.activeThemeId);
  if (saved) return saved.name;
  // Compare complete palettes, so the untouched default also shows its theme name.
  const current = resolveThemeTokens(theme.scheme, theme.saved);
  const preset = BUILT_IN_THEMES.find(entry => entry.scheme === theme.scheme && Object.keys(DEFAULT_TOKENS)
    .every(key => resolveThemeTokens(entry.scheme, entry.tokens)[key] === current[key]));
  if (preset) return preset.name;
  return theme.scheme === "light" && !Object.keys(theme.saved ?? {}).length ? "Light" : "Custom colours";
}
