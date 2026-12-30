/** What the server needs of a site file: its summary and its settings. It loads without the page and YAML parsers of `site-file.ts`. */

export const MAX_SITE_FILE_LENGTH = 256 * 1024;

export interface SiteSetting {
  readonly name: string;
  readonly type: "text" | "checkbox" | "select";
  readonly label: string;
  readonly default: string | boolean;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string }>;
}

export type SiteValues = Readonly<Record<string, string | boolean>>;

/** What the settings page shows about a file. */
export interface SiteSummary {
  readonly name: string;
  readonly description: string;
  readonly links: readonly string[];
  readonly settings: readonly SiteSetting[];
  readonly categories: ReadonlyArray<{ readonly id: number; readonly name: string }>;
  /** The file says that the site asks visitors to pass a browser check. */
  readonly browserCheck: boolean;
  /** Seconds between two requests. */
  readonly requestDelay: number;
}

/** Keep the values that the file knows. Missing values get the default of the file. */
export function siteValues(settings: readonly SiteSetting[], given: Readonly<Record<string, unknown>>): Record<string, string | boolean> {
  return Object.fromEntries(settings.map((setting) => {
    const value = Object.hasOwn(given, setting.name) ? given[setting.name] : undefined;
    const usable = setting.type === "checkbox" ? typeof value === "boolean"
      : typeof value === "string" && value.length <= 500 && (setting.type !== "select" || setting.options!.some((option) => option.value === value));
    return [setting.name, usable ? value as string | boolean : setting.default];
  }));
}
