import type { MantineColorSchemeManager } from "@mantine/core";
import { sanitizeTokenOverrides, type ThemeScheme, type TokenMap } from "./tokens";

/** The engine owns persistence and synchronization, including Mantine's scheme. */
export const engineColorSchemeManager: MantineColorSchemeManager = {
  get: (defaultValue) => defaultValue,
  set: () => {},
  subscribe: () => {},
  unsubscribe: () => {},
  clear: () => {},
};

export interface ThemePreferences {
  colorScheme: ThemeScheme;
  themeId: string | null;
  tokenOverrides: TokenMap;
}

export interface ThemeMessage extends ThemePreferences {
  version: number;
  source: string;
}

export const themeStorageKey = (adminId: string | null) => `tantalar-theme:${adminId ?? "anonymous"}`;

export function readStoredTheme(adminId: string | null): ThemeMessage | null {
  try {
    return readThemeMessage(localStorage.getItem(themeStorageKey(adminId)));
  } catch {
    return null;
  }
}

export function readThemePreferences(input: Record<string, unknown>): ThemePreferences {
  const overrides = input.tokenOverrides;
  const checked = sanitizeTokenOverrides(
    overrides && typeof overrides === "object" && !Array.isArray(overrides) ? overrides as Record<string, string> : {},
  );
  return {
    colorScheme: input.colorScheme === "light" ? "light" : "dark",
    themeId: typeof input.themeId === "string" ? input.themeId : null,
    tokenOverrides: checked.ok ? checked.tokens : {},
  };
}

export function readThemeMessage(raw: string | null): ThemeMessage | null {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (!value || typeof value !== "object") return null;
    const input = value as Record<string, unknown>;
    if (!Number.isSafeInteger(input.version) || (input.version as number) <= 0
      || typeof input.source !== "string" || !input.source
      || (input.colorScheme !== "light" && input.colorScheme !== "dark")) return null;
    return { ...readThemePreferences(input), version: input.version as number, source: input.source };
  } catch {
    return null;
  }
}

export function isNewerTheme(message: ThemeMessage, previous: ThemeMessage | null): boolean {
  return !previous || message.version > previous.version
    || (message.version === previous.version && message.source > previous.source);
}

export function sameTheme(a: ThemePreferences | null, b: ThemePreferences): boolean {
  return a !== null && a.colorScheme === b.colorScheme && a.themeId === b.themeId
    && Object.keys(a.tokenOverrides).length === Object.keys(b.tokenOverrides).length
    && Object.entries(a.tokenOverrides).every(([key, value]) => b.tokenOverrides[key] === value);
}
