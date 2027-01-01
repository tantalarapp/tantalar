import { ffmpegAdvice } from "../ffmpeg-status";
import { CodecTag } from "../components/CodecTag";
import { RemuxTag } from "../components/RemuxTag";
import { QualityTag } from "../components/QualityTag";
/**
 * Product Settings page. Sections: Appearance, Libraries, Downloads,
 * Indexers, Quality, Import, Metadata, Playback, Users, Integrations, VPN,
 * System.
 *
 * Rules honoured here:
 * - Administration (Libraries, Downloads admin ops, Indexers, Users, VPN,
 *   System) is role-gated to admins; viewers get a clear notice instead of
 *   hidden controls.
 * - Internal `--tantalar-*` CSS variable names never appear as user settings;
 *   the theme section uses human labels ("Primary color", …).
 * - Every section reads real APIs — no placeholder toggles.
 */
import { useEffect, useRef, useState } from "react";
import { failureReason, noAnswerReason, wasRefused } from "../components/action-failure";
import { ActionNotice, useActionFeedback } from "../components/ActionNotice";
import { ActionProgress } from "../components/ActionProgress";
import { indexerTestFailure } from "../connection-test";
import { formatUpcomingTime } from "../date";
import { pausedIndexers } from "../shell/indexer-health";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  Button,
  Checkbox,
  ColorPicker,
  Divider,
  FileButton,
  Group,
  NativeSelect,
  NumberInput,
  Paper,
  PasswordInput,
  SimpleGrid,
  Stack,
  Switch,
  Tabs,
  Text,
  TextInput,
  Textarea,
  Title,
  UnstyledButton,
} from "@mantine/core";
import { IconSquareAndArrowUp, IconTrayAndArrowDown } from "symbols-react";
import {
  api,
  type IndexerRecord,
  type McpConfiguration,
  type McpConnectionTestResult,
  type McpStatus,
} from "../api";
import { ReplaceThemeDialog, usesCustomTheme } from "../theme/ColourModeSwitch";
import { useTheme } from "../theme/engine";
import {
  SCHEME_LABELS,
  BUILT_IN_THEMES,
  DEFAULT_TOKENS,
  TOKEN_PREFIX,
  TOKEN_LABELS,
  readableTextOn,
  resolveThemeTokens,
  schemeOf,
  sanitizeTokenOverrides,
  validateThemeDraftContrast,
  type ThemeScheme,
} from "../theme/tokens";
import { DensityToggle } from "../admin/views";
import { LibraryManager } from "../components/LibraryManager";
import { ConfigurationBackup } from "../components/ConfigurationBackup";
import { SupportBundle } from "../components/SupportBundle";
import { GlassPreferenceControl } from "../media/glass";
import { Disclosure } from "../components/Disclosure";
import { ApiKeyManager, type ApiKeyTestOutcome } from "../components/ApiKeyManager";
import { SecretOnce } from "../components/SecretOnce";
import { StatusIndicator } from "../components/StatusIndicator";
import { ThemePalettePreview } from "../theme/ThemePalettePreview";
import { IntegrationsSection } from "./IntegrationsOverview";
import "./appearance.css";

function AdminOnly({ isAdmin, children }: { isAdmin: boolean; children: React.ReactNode }) {
  if (isAdmin) return <>{children}</>;
  return (
    <Alert role="note" title="Administrator access required" color="yellow">
      <Text size="sm">This section needs an administrator account.</Text>
    </Alert>
  );
}

// ---- Appearance ----------------------------------------------------------------

const BASIC_THEME_COLORS = [
  { key: "color-primary", label: "Accent", help: "Links, selected items and main actions" },
  { key: "color-text", label: "Text", help: "Headings, labels and body copy" },
  { key: "color-bg", label: "Background", help: "The page behind all content" },
  { key: "color-surface", label: "Surface", help: "Sidebar and standard panels" },
  { key: "color-surface-raised", label: "Raised surface", help: "Text boxes, secondary buttons and menus" },
] as const;

const COLOR_SWATCHES = ["#10121a", "#191c27", "#eef0f6", "#2864c7", "#4d8df6", "#2e7d43", "#b97a0a", "#d13438"];

export function AppearanceSettings({
  adminId,
  advancedOnly = false,
  showModePicker = true,
  variant = "settings",
  onDraftChange,
}: {
  adminId: string | null;
  advancedOnly?: boolean;
  showModePicker?: boolean;
  /** Setup shows the themes first and opens the colour editor on request. */
  variant?: "settings" | "setup";
  /** Reports whether the preview holds colours that are not saved. */
  onDraftChange?: (unsaved: boolean) => void;
}) {
  const setup = variant === "setup";
  const theme = useTheme();
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<ReadonlyArray<string>>([]);
  const [contrastErrors, setContrastErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(advancedOnly);
  const [expandedColor, setExpandedColor] = useState<string | null>(null);
  const [importDragging, setImportDragging] = useState(false);
  const [editing, setEditing] = useState(!setup);
  const [pendingScheme, setPendingScheme] = useState<ThemeScheme | null>(null);
  const resetImport = useRef<() => void>(null);
  const unsaved = Object.keys(values).length > 0;

  useEffect(() => { onDraftChange?.(unsaved); }, [unsaved, onDraftChange]);

  useEffect(() => {
    setStatus(null);
    setErrors([]);
    setContrastErrors({});
  }, [theme.externalRevision]);

  const checkedValues = (next: Record<string, string>) => sanitizeTokenOverrides(
    Object.fromEntries(Object.entries(next).filter(([, value]) => value.trim() !== "")),
  );
  const draft = checkedValues(values);
  const effectiveTokens = resolveThemeTokens(theme.scheme, theme.saved, draft.ok ? draft.tokens : {});
  const previewStyle = Object.fromEntries(
    Object.entries(effectiveTokens).map(([key, value]) => [`${TOKEN_PREFIX}${key}`, value]),
  ) as React.CSSProperties;

  const previewValues = (next: Record<string, string>) => {
    setValues(next);
    setContrastErrors({});
    setStatus(null);
    const check = checkedValues(next);
    if (!check.ok) {
      setErrors(check.errors);
      return;
    }
    setErrors([]);
  };

  const previewToken = (key: string, value: string) => {
    const next = { ...values, [`${TOKEN_PREFIX}${key}`]: value };
    if (key === "color-primary" && /^#[0-9a-f]{6}$/i.test(value)) {
      next[`${TOKEN_PREFIX}color-primary-contrast`] = readableTextOn(value);
    }
    previewValues(next);
  };

  const resetColor = (key: string) => {
    const defaults = resolveThemeTokens(theme.scheme);
    const next = { ...values, [`${TOKEN_PREFIX}${key}`]: defaults[key]! };
    if (key === "color-primary") {
      next[`${TOKEN_PREFIX}color-primary-contrast`] = defaults["color-primary-contrast"]!;
    }
    previewValues(next);
  };

  const saveTheme = async () => {
    setErrors([]);
    setStatus(null);
    const check = checkedValues(values);
    if (!check.ok) {
      setErrors(check.errors);
      return;
    }
    const contrast = validateThemeDraftContrast(resolveThemeTokens(theme.scheme, theme.saved, check.tokens), check.tokens);
    setContrastErrors(contrast);
    if (Object.keys(contrast).length) {
      setErrors([...new Set(Object.values(contrast))]);
      if (Object.keys(contrast).some(key => !BASIC_THEME_COLORS.some(color => color.key === key))) setShowAdvanced(true);
      return;
    }
    try {
      const themeName = name.trim() || `My theme ${theme.themes.length + 1}`;
      if (!await theme.save(themeName, check.tokens)) return;
      setStatus(`${themeName} saved and activated.`);
      setName("");
      setValues({});
      setContrastErrors({});
      if (adminId) void qc.invalidateQueries({ queryKey: ["prefs"] });
    } catch (err) {
      setErrors([(err as Error).message]);
    }
  };

  const activateTheme = async (themeId: string, themeName: string) => {
    setErrors([]);
    setStatus(null);
    try {
      if (!await theme.activate(themeId)) return;
      setValues({});
      setContrastErrors({});
      setName("");
      setStatus(`${themeName} activated.`);
    } catch (cause) {
      setErrors([(cause as Error).message]);
    }
  };

  const activateBuiltInTheme = async (preset: (typeof BUILT_IN_THEMES)[number]) => {
    setErrors([]);
    setStatus(null);
    try {
      if (!await theme.activatePreset(preset.scheme, preset.tokens)) return;
      setValues({});
      setContrastErrors({});
      setName("");
      setExpandedColor(null);
      setStatus(`${preset.name} applied.`);
    } catch (cause) {
      setErrors([(cause as Error).message]);
    }
  };

  const changeScheme = (next: ThemeScheme) => {
    setPendingScheme(null);
    setErrors([]);
    setStatus(null);
    void theme.setScheme(next).catch((cause: Error) => setErrors([cause.message]));
  };

  const exportAppearance = () => {
    const blob = new Blob(
      [JSON.stringify({ version: 1, name: name || "tantalar-appearance", tokens: effectiveTokens }, null, 2)],
      { type: "application/json" },
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "tantalar-appearance.json";
    link.click();
    URL.revokeObjectURL(url);
  };

  const importAppearance = async (file: File | null) => {
    if (!file) return;
    setErrors([]);
    setStatus(null);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Select a Tantalar appearance JSON file.");
      const envelope = parsed as { name?: unknown; tokens?: unknown };
      const raw = envelope.tokens ?? parsed;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("The file does not contain appearance tokens.");
      const check = sanitizeTokenOverrides(raw as Record<string, string>);
      if (!check.ok) throw new Error(check.errors.join(" "));
      setContrastErrors({});
      setValues(Object.fromEntries(Object.entries(check.tokens).map(([key, value]) => [`${TOKEN_PREFIX}${key}`, value])));
      if (typeof envelope.name === "string") setName(envelope.name);
      setStatus("Appearance imported into the preview. Save it to keep it.");
    } catch (cause) {
      setErrors([(cause as Error).message]);
    }
  };

  const currentColor = (key: string): string => {
    const candidate = values[`${TOKEN_PREFIX}${key}`]
      ?? effectiveTokens[key]
      ?? DEFAULT_TOKENS[key]
      ?? "#10121a";
    return /^#[0-9a-f]{6}$/i.test(candidate) ? candidate : (DEFAULT_TOKENS[key] ?? "#10121a");
  };

  const colorInputValue = (key: string): string => values[`${TOKEN_PREFIX}${key}`] ?? currentColor(key);

  const advancedEditor = (
    <Stack gap="sm" data-testid="appearance-advanced-editor" className="tantalar-advanced-editor">
      <div className="tantalar-advanced-editor__intro">
        <Text size="sm" fw={600}>Advanced appearance</Text>
        <Text size="sm" c="dimmed">
          Import or export a complete theme, or tune the remaining visual details. Changes stay in the preview until you save.
        </Text>
      </div>
      <div className="tantalar-theme-transfer-grid">
        <label
          className="tantalar-theme-transfer"
          data-dragging={importDragging || undefined}
          data-testid="import-theme-dropzone"
          onDragEnter={(event) => {
            event.preventDefault();
            setImportDragging(true);
          }}
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={() => setImportDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setImportDragging(false);
            void importAppearance(event.dataTransfer.files[0] ?? null);
          }}
        >
          <input
            type="file"
            accept="application/json,.json"
            aria-label="Import theme"
            onChange={(event) => {
              void importAppearance(event.currentTarget.files?.[0] ?? null);
              event.currentTarget.value = "";
            }}
          />
          <IconTrayAndArrowDown className="tantalar-theme-transfer__icon" fill="currentColor" aria-hidden="true" />
          <span className="tantalar-theme-transfer__copy">
            <Text component="span" size="sm" fw={600}>Import theme</Text>
            <Text component="span" size="xs" c="dimmed">Drop a JSON file here, or click to choose a file.</Text>
          </span>
        </label>
        <UnstyledButton
          className="tantalar-theme-transfer"
          aria-label="Export theme"
          onClick={exportAppearance}
        >
          <IconSquareAndArrowUp className="tantalar-theme-transfer__icon" fill="currentColor" aria-hidden="true" />
          <span className="tantalar-theme-transfer__copy">
            <Text component="span" size="sm" fw={600}>Export theme</Text>
            <Text component="span" size="xs" c="dimmed">Download the current preview as a JSON file.</Text>
          </span>
        </UnstyledButton>
      </div>
      {Object.keys(DEFAULT_TOKENS).filter((key) => !BASIC_THEME_COLORS.some((color) => color.key === key)).map((key) => (
        <TextInput
          key={key}
          aria-label={TOKEN_LABELS[key] ?? key}
          label={TOKEN_LABELS[key] ?? key}
          value={values[`${TOKEN_PREFIX}${key}`] ?? ""}
          placeholder={DEFAULT_TOKENS[key]}
          error={contrastErrors[key]}
          onChange={(e) => previewToken(key, e.currentTarget.value)}
        />
      ))}
    </Stack>
  );

  return (
    <div data-testid="settings-general" className="tantalar-appearance-settings" data-variant={variant}>
      {setup ? <ActionNotice message={status} title="Appearance" severity="success" /> : <header className="tantalar-appearance-header">
        <div className="tantalar-appearance-header__copy">
          <Title order={3}>Appearance</Title>
          <Text size="sm" c="dimmed">
            Changes stay in the preview. Save a theme to apply it to the interface.
          </Text>
        </div>
        <ActionNotice message={status} title="Appearance" severity="success" />
      </header>}

      <div className="tantalar-appearance-layout">
        <div className="tantalar-appearance-main">
          {setup ? null : <section className="tantalar-appearance-section tantalar-appearance-section--display" aria-labelledby="display-heading">
            <div className="tantalar-appearance-section__intro">
              <Title id="display-heading" order={4}>Display</Title>
              <Text size="sm" c="dimmed">The foundation the interface is built on.</Text>
            </div>
            <div className="tantalar-display-card">
              {showModePicker ? (
                <div className="tantalar-display-row">
                  <div className="tantalar-display-row__copy">
                    <Text component="span" size="sm" fw={600}>Colour mode</Text>
                    <Text component="span" size="xs" c="dimmed">Light or dark foundation</Text>
                  </div>
                  <NativeSelect
                    aria-label="Theme"
                    data-testid="scheme-select"
                    value={theme.scheme}
                    onChange={(e) => {
                      const next = e.currentTarget.value === "light" ? "light" : "dark";
                      if (usesCustomTheme(theme)) setPendingScheme(next);
                      else changeScheme(next);
                    }}
                    data={[
                      { value: "dark", label: SCHEME_LABELS.dark },
                      { value: "light", label: SCHEME_LABELS.light },
                    ]}
                  />
                </div>
              ) : null}
              <div className="tantalar-display-row">
                <div className="tantalar-display-row__copy">
                  <Text component="span" size="sm" fw={600}>Data density</Text>
                  <Text component="span" size="xs" c="dimmed">Add breathing room to tables and grids</Text>
                </div>
                <DensityToggle adminId={adminId} />
              </div>
              <GlassPreferenceControl layout="row" />
            </div>
            <ReplaceThemeDialog scheme={pendingScheme} onCancel={() => setPendingScheme(null)} onConfirm={() => pendingScheme && changeScheme(pendingScheme)} />
          </section>}

          <section className="tantalar-appearance-section tantalar-appearance-section--themes" aria-labelledby="preset-themes-heading">
            <div className="tantalar-appearance-section__intro">
              <Title id="preset-themes-heading" order={4}>Themes</Title>
              {!setup ? <Text size="sm" c="dimmed">Complete palettes. Applying one never changes your saved themes.</Text> : null}
            </div>
            <div className="tantalar-preset-grid">
              {BUILT_IN_THEMES.map((preset) => {
                // Compare complete palettes, so the untouched default shows as active too.
                const current = resolveThemeTokens(theme.scheme, theme.saved);
                const palette = resolveThemeTokens(preset.scheme, preset.tokens);
                const active = !theme.activeThemeId && theme.scheme === preset.scheme
                  && Object.keys(DEFAULT_TOKENS).every((key) => current[key] === palette[key]);
                return (
                  <UnstyledButton
                    className="tantalar-preset"
                    data-active={active || undefined}
                    aria-label={`Use ${preset.name} theme`}
                    aria-pressed={active}
                    title={preset.description}
                    key={preset.id}
                    onClick={() => void activateBuiltInTheme(preset)}
                  >
                    <ThemePalettePreview tokens={preset.tokens} active={active} brand={preset.id === "tantalar"} />
                    <span className="tantalar-preset__meta">
                      <Text component="span" size="sm" fw={600} className="tantalar-preset__name">{preset.name}</Text>
                      <Text component="span" size="xs" c="dimmed">{SCHEME_LABELS[preset.scheme]}</Text>
                    </span>
                  </UnstyledButton>
                );
              })}
            </div>
          </section>

          {setup && theme.themes.length === 0 ? null : <section className="tantalar-appearance-section tantalar-appearance-section--saved" aria-labelledby="saved-themes-heading">
            <div className="tantalar-appearance-section__intro">
              <Title id="saved-themes-heading" order={4}>Saved themes</Title>
              <Text size="sm" c="dimmed">Select a saved theme to apply it.</Text>
            </div>
            {theme.themes.length === 0 ? (
              <div className="tantalar-saved-empty">
                <Text size="sm" c="dimmed">No saved themes.</Text>
              </div>
            ) : (
              <div className="tantalar-preset-grid">
                {theme.themes.map((savedTheme) => {
                  const active = theme.activeThemeId === savedTheme.id;
                  const tokens = resolveThemeTokens(schemeOf(savedTheme.tokens, theme.scheme), null, savedTheme.tokens);
                  return (
                    <UnstyledButton
                      className="tantalar-preset"
                      data-active={active || undefined}
                      aria-label={`Use ${savedTheme.name} theme`}
                      aria-pressed={active}
                      key={savedTheme.id}
                      onClick={() => void activateTheme(savedTheme.id, savedTheme.name)}
                    >
                      <ThemePalettePreview tokens={tokens} active={active} />
                      <span className="tantalar-preset__meta">
                        <Text component="span" size="sm" fw={600} className="tantalar-preset__name">{savedTheme.name}</Text>
                        <Text component="span" size="xs" c="dimmed">{active ? "Active" : "Saved"}</Text>
                      </span>
                    </UnstyledButton>
                  );
                })}
              </div>
            )}
          </section>}

          {setup ? (
            <div className="tantalar-appearance-make">
              <Button
                variant="default"
                data-testid="setup-make-theme"
                aria-expanded={editing}
                aria-controls="custom-colours-section"
                disabled={unsaved}
                onClick={() => setEditing((current) => !current)}
              >
                {editing ? "Hide colour editor" : "Make your own"}
              </Button>
              <FileButton
                resetRef={resetImport}
                accept="application/json,.json"
                onChange={(file) => {
                  if (!file) return;
                  resetImport.current?.();
                  setEditing(true);
                  void importAppearance(file);
                }}
              >
                {(props) => <Button {...props} variant="default">Import a theme file</Button>}
              </FileButton>
            </div>
          ) : null}

          {errors.length > 0 ? (
            <div role="alert" data-testid="theme-errors" className="tantalar-theme-errors">
              {errors.map((error) => <Text key={error} size="sm">{error}</Text>)}
            </div>
          ) : null}

          {editing ? <section id="custom-colours-section" className="tantalar-appearance-section tantalar-appearance-section--colours" aria-labelledby="custom-colours-heading">
            <div className="tantalar-appearance-section__intro">
              <Title id="custom-colours-heading" order={4}>Custom colours</Title>
              <Text size="sm" c="dimmed">Adjust one colour at a time. Save the theme when the preview is ready.</Text>
            </div>

            <div className="tantalar-color-list">
              {BASIC_THEME_COLORS.map((color) => {
                const expanded = expandedColor === color.key;
                return (
                  <div className="tantalar-color-card" data-expanded={expanded || undefined} key={color.key}>
                    <UnstyledButton
                      className="tantalar-color-row"
                      aria-label={`Edit ${color.label}`}
                      aria-expanded={expanded}
                      aria-controls={`${color.key}-editor`}
                      onClick={() => setExpandedColor(expanded ? null : color.key)}
                    >
                      <span className="tantalar-color-row__swatch" style={{ background: currentColor(color.key) }} aria-hidden="true" />
                      <span className="tantalar-color-row__copy">
                        <Text component="span" size="sm" fw={600}>{color.label}</Text>
                        <Text component="span" size="xs" c="dimmed">{color.help}</Text>
                      </span>
                      <span className="tantalar-color-row__value">
                        <code>{currentColor(color.key).toUpperCase()}</code>
                        <svg
                          className="tantalar-color-row__chevron"
                          aria-hidden="true"
                          viewBox="0 0 12 12"
                          width="12"
                          height="12"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        >
                          <path d="M2.5 4.5 6 8l3.5-3.5" />
                        </svg>
                      </span>
                    </UnstyledButton>
                    {expanded ? (
                      <div id={`${color.key}-editor`} className="tantalar-color-editor" data-testid={`${color.key}-editor`}>
                        <div className="tantalar-color-editor__picker">
                          <ColorPicker
                            data-testid={`${color.key}-picker`}
                            value={currentColor(color.key)}
                            format="hex"
                            fullWidth
                            swatches={COLOR_SWATCHES}
                            swatchesPerRow={8}
                            saturationLabel={`${color.label} saturation`}
                            hueLabel={`${color.label} hue`}
                            onChange={(value) => previewToken(color.key, value)}
                          />
                        </div>
                        <div className="tantalar-color-editor__controls">
                          <TextInput
                            label="Hex value"
                            aria-label={`${color.label} hex value`}
                            value={colorInputValue(color.key)}
                            error={!/^#[0-9a-f]{6}$/i.test(colorInputValue(color.key)) ? "Use #RRGGBB." : contrastErrors[color.key]}
                            onChange={(event) => previewToken(color.key, event.currentTarget.value)}
                          />
                          <Button size="compact-sm" variant="default" onClick={() => resetColor(color.key)}>
                            Reset to {SCHEME_LABELS[theme.scheme]}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="tantalar-theme-savebar">
              <TextInput
                className="tantalar-theme-savebar__name"
                label="Theme name"
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                placeholder={`My theme ${theme.themes.length + 1}`}
              />
              <div className="tantalar-theme-savebar__actions">
                <Button data-testid="save-theme" disabled={errors.length > 0} onClick={() => void saveTheme()}>Save theme</Button>
                <Button
                  variant="default"
                  data-testid="revert-theme"
                  onClick={() => {
                    theme.revert();
                    setValues({});
                    setContrastErrors({});
                    setErrors([]);
                    setStatus("Preview reverted.");
                  }}
                >
                  Revert changes
                </Button>
                {!advancedOnly ? (
                  <Button
                    variant="subtle"
                    data-testid="toggle-advanced-appearance"
                    aria-expanded={showAdvanced}
                    onClick={() => setShowAdvanced((current) => !current)}
                  >
                    {showAdvanced ? "Hide advanced" : "Advanced appearance"}
                  </Button>
                ) : null}
              </div>
            </div>

            {showAdvanced ? advancedEditor : null}
            {setup ? (
              <Text size="xs" c="dimmed">
                Saving adds the theme to Saved themes for every administrator. Only your account switches to it.
              </Text>
            ) : null}
          </section> : null}

        </div>

        {editing ? <aside className="tantalar-appearance-aside">
          <section className="tantalar-theme-preview" role="region" aria-label="Tantalar preview" style={previewStyle}>
            <div className="tantalar-appearance-section__intro">
              <Title order={4}>Tantalar preview</Title>
              <Text size="sm" c="dimmed">Custom colours appear here before you save.</Text>
            </div>
            <div className="tantalar-preview-window">
              <div className="tantalar-preview-chrome" aria-hidden="true">
                <span className="tantalar-preview-chrome__dot" />
                <span className="tantalar-preview-chrome__dot" />
                <span className="tantalar-preview-chrome__dot" />
                <span className="tantalar-preview-chrome__address">tantalar.local</span>
              </div>
              <header className="tantalar-preview-header">
                <strong>Tantalar</strong>
                <span>Control</span>
              </header>
              <div className="tantalar-preview-body">
                <aside className="tantalar-preview-sidebar" aria-label="Preview sidebar">
                  <span className="is-active">Overview</span>
                  <span>Media</span>
                  <span>System</span>
                </aside>
                <main className="tantalar-preview-main">
                  <Text component="h4" fw={700}>Library health</Text>
                  <Text size="sm">Review colour, surface, and control changes here.</Text>
                  <button type="button" className="tantalar-preview-link">View library details</button>
                  <div className="tantalar-preview-panel">
                    <Text fw={700} size="sm">Movies</Text>
                    <Text size="xs" c="dimmed">1,284 files indexed</Text>
                    <input aria-label="Preview input" readOnly value="/media/movies" />
                    <Group gap="xs">
                      <Button size="compact-sm">Save changes</Button>
                      <Button size="compact-sm" variant="default">Cancel</Button>
                    </Group>
                  </div>
                  <div className="tantalar-preview-statuses" aria-label="Preview statuses">
                    <StatusIndicator tone="success">Healthy</StatusIndicator>
                    <StatusIndicator tone="warning">Attention</StatusIndicator>
                    <StatusIndicator tone="danger">Failed</StatusIndicator>
                  </div>
                </main>
              </div>
            </div>
          </section>
        </aside> : null}
      </div>
    </div>
  );
}

// ---- Libraries -----------------------------------------------------------------

function LibrariesSection() {
  return (
    <Stack gap="md" data-testid="settings-libraries">
      <Text size="sm" c="var(--tantalar-color-text-dimmed)">
        Libraries connect server folders to Tantalar. Removing a definition never deletes media files.
      </Text>
      <LibraryManager />
    </Stack>
  );
}

// ---- Downloads / Quality / Import / Metadata / Playback -------------------------

/**
 * Queue + engine status lives in the admin console's Queue view; this
 * section surfaces download state honestly: what the running plugins report,
 * or a truthful empty state when no client plugin is mounted.
 */
function DownloadsSection({ isAdmin }: { isAdmin: boolean }) {
  const q = useQuery({
    queryKey: ["settings", "downloads"],
    queryFn: () => api.plugins(),
    retry: false,
  });
  if (!isAdmin) return <AdminOnly isAdmin={false}>{null}</AdminOnly>;
  if (q.isPending) return <div aria-busy="true">Loading download clients…</div>;
  if (q.isError) return <Alert role="alert" color="red">{(q.error as Error).message}</Alert>;
  const clients = q.data.plugins.filter((p) =>
    p.manifest.id.includes("torrent") || p.manifest.id.includes("usenet") || p.manifest.id.includes("download"),
  );
  return (
    <Stack gap="sm" data-testid="settings-downloads">
      <Text size="sm" c="var(--tantalar-color-text-dimmed)">
        Download engines run inside Tantalar as embedded modules. Active jobs appear in Activity.
      </Text>
      {clients.length === 0 ? (
        <Text c="var(--tantalar-color-text-dimmed)" size="sm">No download module is mounted.</Text>
      ) : (
        clients.map((c) => (
          <Group key={c.manifest.id} justify="space-between">
            <Text size="sm">{c.manifest.id.replace("dev.tantalar.plugin.", "")}</Text>
            <Text size="sm" c={c.state === "running" ? "var(--tantalar-color-success)" : "var(--tantalar-color-warning)"}>
              {c.state}
            </Text>
          </Group>
        ))
      )}
    </Stack>
  );
}

function IndexersSection({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["settings", "indexers"], queryFn: () => api.indexers(), retry: false });
  if (!isAdmin) return <AdminOnly isAdmin={false}>{null}</AdminOnly>;
  if (q.isPending) return <div aria-busy="true">Loading indexers…</div>;
  // A failed refresh keeps the list, because a row can hold a test result.
  if (!q.data) return <Alert role="alert" color="red">Could not load the indexers. {failureReason(q.error)}</Alert>;

  const toggle = async (id: string, enabled: boolean) => {
    try {
      await api.setIndexerEnabled(id, enabled);
      void qc.invalidateQueries({ queryKey: ["settings", "indexers"] });
    } catch {
      /* surfaced by refetch state */
    }
  };

  return (
    <Stack gap="sm" data-testid="settings-indexers">
      {q.isError ? <Alert role="alert" color="red">Could not refresh the indexers. {failureReason(q.error)}</Alert> : null}
      <Text size="sm" c="var(--tantalar-color-text-dimmed)">
        Provider keys stay on the server; they are never shown or sent back to your browser.
      </Text>
      {q.data.indexers.length === 0 ? (
        <Group>
          <Text size="sm">No indexers added</Text>
          <Button component="a" variant="default" href="#/admin/acquisition/indexers">Add indexer</Button>
        </Group>
      ) : (
        q.data.indexers.map((ix) => (
          <IndexerRow
            key={ix.id}
            indexer={ix}
            onToggle={(enabled) => void toggle(ix.id, enabled)}
            onTested={() => void qc.invalidateQueries({ queryKey: ["settings", "indexers"] })}
          />
        ))
      )}
    </Stack>
  );
}

/** Why searches can still skip or wait for an indexer that passed its test. */
function searchLimit(indexer: IndexerRecord): string | null {
  if (!indexer.enabled) return "This indexer is off, so searches skip it.";
  const [pause] = pausedIndexers([indexer]);
  if (!pause) return null;
  const time = formatUpcomingTime(pause.recoverAt);
  const until = time ? ` until ${time}` : "";
  const cause = pause.reason === "provider" ? `The indexer accepts no more requests now, so Tantalar paused all searches${until}.`
    : pause.reason === "window" ? `Tantalar paused all searches${until}. Account search limit reached.`
    : pause.reason === "hour" || pause.reason === "day" ? `Tantalar paused automatic searches${until}. Saved ${pause.reason === "hour" ? "hourly" : "daily"} limit reached.`
    : pause.reason === "grabs" ? `Tantalar paused automatic searches and download requests (grabs)${until}. Account grab limit reached.`
    : `The indexer accepts no more download requests (grabs) now, so Tantalar paused automatic searches${until}.`;
  return `${cause} Searches start again automatically. A test does not change this.`;
}

function IndexerRow({ indexer, onToggle, onTested }: {
  readonly indexer: IndexerRecord;
  readonly onToggle: (enabled: boolean) => void;
  readonly onTested: () => void;
}) {
  const [testing, setTesting] = useState(false);
  const [note, setNote, severity, revision] = useActionFeedback();
  const limit = note ? searchLimit(indexer) : null;

  const test = async () => {
    if (testing) return;
    setNote(null);
    setTesting(true);
    try {
      const result = await api.testIndexer(indexer.id);
      if (result.ok === true) setNote(`${indexer.name}: connection successful.`);
      else setNote(indexerTestFailure(indexer.name, result), "error");
    } catch (error) {
      setNote(indexerTestFailure(indexer.name, error), "error");
    } finally {
      setTesting(false);
      onTested();
    }
  };

  return (
    <Paper
      p="sm"
      radius="md"
      data-testid="settings-indexer"
      style={{ background: "var(--tantalar-color-surface)", border: "1px solid var(--tantalar-color-border)" }}
    >
      <Group justify="space-between" wrap="wrap">
        <div>
          <Text size="sm">{indexer.name}</Text>
          <Text size="xs" c="var(--tantalar-color-text-dimmed)">
            {indexer.protocol} · priority {indexer.priority} · {indexer.hasApiKey ? "key stored" : "no key"}
          </Text>
        </div>
        <Group gap="xs">
          <Switch
            aria-label={`${indexer.name} enabled`}
            checked={indexer.enabled}
            onChange={(e) => onToggle(e.currentTarget.checked)}
          />
          <Button variant="light" size="xs" aria-label={`Test ${indexer.name}`} loading={testing} onClick={() => void test()}>Test</Button>
        </Group>
      </Group>
      <Stack gap="xs" mt={testing || note ? "sm" : 0}>
        <ActionProgress>{testing && `Testing ${indexer.name}…`}</ActionProgress>
        <ActionNotice message={limit ? `${note} ${limit}` : note} title="Indexer test" severity={severity} revision={revision} inlineSuccess />
      </Stack>
    </Paper>
  );
}

function PlaceholderSection({
  title,
  description,
  children,
  testId,
}: {
  title: string;
  description: string;
  children?: React.ReactNode;
  testId: string;
}) {
  return (
    <Stack gap="sm" data-testid={testId}>
      <Title order={5}>{title}</Title>
      <Text size="sm" c="var(--tantalar-color-text-dimmed)">{description}</Text>
      {children}
    </Stack>
  );
}

function ImportSection({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const catalog = useQuery({
    queryKey: ["settings", "catalog"],
    queryFn: () => api.catalog(),
    retry: false,
    enabled: isAdmin,
  });
  const schemes = useQuery({
    queryKey: ["settings", "naming-schemes"],
    queryFn: () => api.namingSchemes(),
    retry: false,
    enabled: isAdmin,
  });
  const guidance = useQuery({
    queryKey: ["settings", "naming-recovery"],
    queryFn: () => api.namingRecoveryGuidance(),
    retry: false,
    enabled: isAdmin,
  });
  const [name, setName] = useState("");
  const [episodeTemplate, setEpisodeTemplate] = useState("");
  const [movieTemplate, setMovieTemplate] = useState("");
  const [preview, setPreview] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [saveNote, setSaveNote, saveNoteSeverity, saveNoteRevision] = useActionFeedback();
  const [plan, setPlan] = useState<{ scheme: string; total: number; changed: number; plan: ReadonlyArray<{ itemKey: string; currentPath: string; newPath: string; changes: boolean }> } | null>(null);

  if (!isAdmin) return <AdminOnly isAdmin={false}>{null}</AdminOnly>;

  const runPreview = async (tpl: { episodeTemplate?: string; movieTemplate?: string }) => {
    setPreview(null);
    setPreviewError(null);
    try {
      const kind = tpl.episodeTemplate !== undefined ? "series" : "movie";
      const res = await api.previewNaming({
        kind,
        title: "Example Title",
        series: "Example Series",
        season: 1,
        episode: 2,
        year: 2026,
        quality: "1080p",
        codec: "h264",
        language: "en",
        ...(kind === "series" ? { episodeTemplate: tpl.episodeTemplate } : { movieTemplate: tpl.movieTemplate }),
      });
      setPreview(res.relativePath);
    } catch (err) {
      setPreviewError((err as Error).message);
    }
  };

  const saveScheme = async () => {
    setSaveNote(null);
    try {
      await api.saveNamingScheme(name.trim() || "default", episodeTemplate, movieTemplate);
      setSaveNote(`Scheme "${name.trim() || "default"}" saved.`);
      void qc.invalidateQueries({ queryKey: ["settings", "naming-schemes"] });
    } catch (err) {
      setSaveNote(`Not saved: ${(err as Error).message}`, "error");
    }
  };

  const runPlan = async (scheme: string) => {
    try {
      setPlan(await api.renamePlan(scheme));
    } catch (err) {
      setPlan(null);
      setSaveNote(`Rename plan failed: ${(err as Error).message}`, "error");
    }
  };

  return (
    <Stack gap="md" data-testid="settings-import">
      <Paper withBorder p="md">
        <Title order={5}>Naming schemes</Title>
        <Text size="sm" c="var(--tantalar-color-text-dimmed)">
          Templates place imported files. Placeholders: {"{series}, {seasonPad2}, {episodePad2}, {title}, {year}, {quality}, {codec}, {language}, {edition}"}.
          Invalid templates cannot be saved.
        </Text>
        <Stack gap="xs" mt="sm">
          <TextInput label="Scheme name" aria-label="Scheme name" data-testid="scheme-name" value={name} onChange={(e) => setName(e.currentTarget.value)} placeholder="default" />
          <TextInput
            label="Episode template"
            aria-label="Episode template"
            data-testid="episode-template"
            value={episodeTemplate}
            onChange={(e) => setEpisodeTemplate(e.currentTarget.value)}
            placeholder="{series}/Season {seasonPad2}/{series} S{seasonPad2}E{episodePad2} {quality}"
          />
          <TextInput
            label="Movie template"
            aria-label="Movie template"
            data-testid="movie-template"
            value={movieTemplate}
            onChange={(e) => setMovieTemplate(e.currentTarget.value)}
            placeholder="{title} ({year})/{title} ({year}) {quality}"
          />
          <Group gap="xs" wrap="wrap">
            <Button
              variant="default"
              data-testid="preview-episode-template"
              disabled={!episodeTemplate}
              onClick={() => void runPreview({ episodeTemplate })}
            >
              Preview episode path
            </Button>
            <Button
              variant="default"
              data-testid="preview-movie-template"
              disabled={!movieTemplate}
              onClick={() => void runPreview({ movieTemplate })}
            >
              Preview movie path
            </Button>
            <Button
              data-testid="save-scheme"
              disabled={!episodeTemplate || !movieTemplate}
              onClick={() => void saveScheme()}
            >
              Save scheme
            </Button>
          </Group>
          {preview ? (
            <Text size="sm" role="status" data-testid="naming-preview">Preview: {preview}</Text>
          ) : null}
          <ActionNotice message={previewError} title="Naming preview failed" severity="error" />
          <ActionNotice message={saveNote} title="Naming scheme" severity={saveNoteSeverity} revision={saveNoteRevision} />
        </Stack>
        {schemes.isError ? (
          <Alert role="alert" color="red" mt="sm">{(schemes.error as Error).message}</Alert>
        ) : schemes.data ? (
          <Stack gap={4} mt="sm">
            {schemes.data.schemes.map((s) => (
              <Group key={s.name} justify="space-between">
                <Text size="sm">{s.name}</Text>
                <Button variant="subtle" size="xs" data-testid={`rename-plan-${s.name}`} onClick={() => void runPlan(s.name)}>
                  Review bulk rename
                </Button>
              </Group>
            ))}
          </Stack>
        ) : null}
        {plan ? (
          <Paper withBorder p="sm" mt="sm" data-testid="rename-plan">
            <Title order={6}>Bulk rename review — {plan.scheme}</Title>
            <Text size="sm">{plan.changed} of {plan.total} items would change path. No files move from this review.</Text>
            <Stack gap={4} mt="xs">
              {plan.plan.filter((p) => p.changes).slice(0, 20).map((p) => (
                <Text key={p.itemKey} size="xs">
                  {p.itemKey}: {p.currentPath} → {p.newPath}
                </Text>
              ))}
            </Stack>
          </Paper>
        ) : null}
        {guidance.data ? (
          <Paper withBorder p="sm" mt="sm" data-testid="naming-recovery">
            <Title order={6}>Recovery guidance</Title>
            <Stack gap={4} mt="xs">
              {guidance.data.guidance.map((g, i) => (
                <Text key={i} size="xs" c="var(--tantalar-color-text-dimmed)">{g}</Text>
              ))}
            </Stack>
          </Paper>
        ) : null}
      </Paper>
      <Paper withBorder p="md">
        <Title order={5}>Imported catalog</Title>
        {catalog.isPending ? (
          <div aria-busy="true">Loading catalog…</div>
        ) : catalog.isError ? (
          <Alert role="alert" color="red">{(catalog.error as Error).message}</Alert>
        ) : catalog.data.items.length === 0 ? (
          <Text c="var(--tantalar-color-text-dimmed)" size="sm">Nothing has been imported yet.</Text>
        ) : (
          <Stack gap={4}>
            {catalog.data.items.slice(0, 20).map((item) => (
              <Text key={item.fileId} size="xs" c="var(--tantalar-color-text-dimmed)" lineClamp={1}>
                {item.itemKey} · <QualityTag value={item.quality} /> <CodecTag value={item.videoCodec} /> <RemuxTag value={item.bluRayRemux} /> · {item.method}
              </Text>
            ))}
            {catalog.data.items.length > 20 ? (
              <Text size="xs" c="var(--tantalar-color-text-dimmed)">
                …and {catalog.data.items.length - 20} more.
              </Text>
            ) : null}
          </Stack>
        )}
      </Paper>
    </Stack>
  );
}

// ---- Users ---------------------------------------------------------------------

function UsersSection() {
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ["settings", "users"], queryFn: () => api.users(), retry: false });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"viewer" | "admin">("viewer");
  const [note, setNote, noteSeverity, noteRevision] = useActionFeedback();

  const create = async () => {
    setNote(null);
    try {
      await api.createUser(username.trim(), password, role);
      setNote(`Created ${role} “${username.trim()}”.`);
      setUsername("");
      setPassword("");
      void qc.invalidateQueries({ queryKey: ["settings", "users"] });
    } catch (err) {
      setNote((err as Error).message, "error");
    }
  };

  return (
    <Stack gap="sm" data-testid="settings-users">
      {users.isPending ? (
        <div aria-busy="true">Loading users…</div>
      ) : users.isError ? (
        <Alert role="alert" color="red">{(users.error as Error).message}</Alert>
      ) : (
        <Stack gap={4}>
          {users.data.users.map((u) => (
            <Group key={u.id} justify="space-between">
              <Text size="sm">{u.username}</Text>
              <Text size="xs" c="var(--tantalar-color-text-dimmed)">{u.role}</Text>
            </Group>
          ))}
        </Stack>
      )}
      <Group gap="xs" align="flex-end" wrap="wrap">
        <TextInput
          label="Username"
          aria-label="New username"
          data-testid="new-user-username"
          value={username}
          onChange={(e) => setUsername(e.currentTarget.value)}
        />
        <PasswordInput
          label="Password"
          aria-label="New password"
          data-testid="new-user-password"
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
        />
        <NativeSelect
          aria-label="Role"
          label="Role"
          value={role}
          onChange={(e) => setRole(e.currentTarget.value === "admin" ? "admin" : "viewer")}
          data={[
            { value: "viewer", label: "Viewer" },
            { value: "admin", label: "Administrator" },
          ]}
        />
        <Button data-testid="create-user" onClick={() => void create()} disabled={!username.trim() || password.length < 8}>
          Create user
        </Button>
      </Group>
      <ActionNotice message={note} title="Users" severity={noteSeverity} revision={noteRevision} />
    </Stack>
  );
}

// ---- Integrations: MCP setup --------------------------------------------------

const MCP_DEFAULT_READ_SCOPES = ["events.read", "operations.read", "config.read"] as const;
const MCP_READ_SCOPES = [
  "events.read",
  "operations.read",
  "config.read",
  "library.read",
  "acquisition.read",
  "queue.read",
  "serving.read",
] as const;
const MCP_WRITE_SCOPES = [
  "library.write",
  "acquisition.write",
  "queue.write",
  "serving.write",
] as const;
const MCP_TEST_METHODS = ["initialize", "ping", "tools/list"] as const;

function updateScopeGroup(
  current: readonly string[],
  group: readonly string[],
  nextGroup: readonly string[],
): string[] {
  return [...current.filter((scope) => !group.includes(scope)), ...nextGroup];
}

function isLoopbackBind(bind: string): boolean {
  return bind === "127.0.0.1" || bind === "localhost" || bind === "::1";
}

function genericMcpClientConfig(status: McpStatus, key = "<TANTALAR_API_KEY>"): string {
  return JSON.stringify({
    mcpServers: {
      tantalar: {
        transport: "streamable-http",
        url: status.endpoint ?? "<MCP_ENDPOINT>",
        headers: { "x-tantalar-key": key },
      },
    },
  }, null, 2);
}

const MCP_TEST_FAILURE_COPY: Readonly<Record<string, string>> = {
  authentication: "The server rejected the API key. Enter a valid client key, then run the test again.",
  key_mismatch: "This value belongs to a different API key. Paste the value of the selected key.",
  missing_scope: "The API key lacks a required scope. Create a key with the listed read scopes, then run the test again.",
  module_absent: "The MCP module is not mounted. Restore or enable the module, then run the test again.",
  plugin_failure: "The MCP module failed during the protocol check. Open MCP Audit, correct the module failure, then run the test again.",
  protocol: "The endpoint returned an invalid MCP response. Check the endpoint and reverse proxy, then run the test again.",
  transport: "The endpoint did not accept the transport request. Check the endpoint and reverse proxy, then run the test again.",
  transport_disabled: "Streamable HTTP is disabled. Enable it, apply the configuration, then run the test again.",
};

function validMcpTest(result: McpConnectionTestResult): boolean {
  return typeof result?.ok === "boolean" && Array.isArray(result.checks)
    && result.checks.every(check => typeof check?.ok === "boolean")
    && (!result.ok || MCP_TEST_METHODS.every(method => result.checks.some(check => check.name === method && check.ok)));
}

function mcpTestFailure(code: string | null): string {
  return MCP_TEST_FAILURE_COPY[code ?? ""] ?? "The MCP module did not complete the protocol test. Open MCP Audit for the cause, then run the test again.";
}

const MCP_CONFIG_RECOVERY_COPY: Readonly<Record<string, string>> = {
  configuration_unavailable: "Restart Tantalar, then apply the configuration again.",
  module_absent: "Restore or enable the MCP module, then apply the configuration again.",
  port_conflict: "Choose an unused port, then apply the configuration again.",
  restart_failed: "Open MCP Audit, correct the configuration, then apply the last working settings again.",
  unsafe_bind: "Use a loopback bind, or configure trusted reverse-proxy TLS and an HTTPS client endpoint.",
};

type McpConfigError = Error & {
  readonly code?: string;
  readonly rolledBack?: boolean;
};

function mcpConfigErrorMessage(error: McpConfigError): string {
  const rollback = error.rolledBack === true
    ? "The last working configuration is active."
    : error.rolledBack === false
      ? "Automatic recovery did not complete."
      : null;
  const recovery = MCP_CONFIG_RECOVERY_COPY[error.code ?? ""]
    ?? (wasRefused(error) ? null : "The settings can still have changed. Select Refresh to see which settings are active.");
  return [failureReason(error, "Tantalar could not apply the configuration."), rollback, recovery].filter(Boolean).join(" ");
}

export function McpSettings({ onOpenAudit }: { readonly onOpenAudit: () => void }) {
  const status = useQuery({ queryKey: ["settings", "mcp"], queryFn: () => api.mcpStatus(), retry: false });
  if (status.isPending) return <div aria-busy="true">Loading MCP setup…</div>;
  const failure = status.isError ? <Alert role="alert" color="red">Could not load the MCP setup. {failureReason(status.error)}</Alert> : null;
  if (!status.data) return failure;
  // A failed refresh keeps the page: it can hold a new key value that shows only once.
  return <Stack gap="lg">{failure}<McpSetup status={status.data} onOpenAudit={onOpenAudit} /></Stack>;
}

function McpSetup({ status, onOpenAudit }: { readonly status: McpStatus; readonly onOpenAudit: () => void }) {
  const qc = useQueryClient();
  const [configuration, setConfiguration] = useState<McpConfiguration>(() => status.configuration);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [creatingKey, setCreatingKey] = useState(false);
  const [configNote, setConfigNote, configSeverity, configRevision] = useActionFeedback();
  const [keyNote, setKeyNote, keySeverity, keyRevision] = useActionFeedback();
  const [keyCopy, setKeyCopy, keyCopySeverity, keyCopyRevision] = useActionFeedback();
  const [copyNote, setCopyNote, copySeverity, copyRevision] = useActionFeedback();
  const [testNote, setTestNote, testSeverity, testRevision] = useActionFeedback();
  const [keyName, setKeyName] = useState("MCP client");
  const [keyExpiry, setKeyExpiry] = useState("");
  const [keyScopes, setKeyScopes] = useState<string[]>([...MCP_DEFAULT_READ_SCOPES]);
  const [secretOnce, setSecretOnce] = useState<string | null>(null);
  const [testKey, setTestKey] = useState("");
  const [testResult, setTestResult] = useState<McpConnectionTestResult | null>(null);
  // A result belongs to the key and the settings that were tested. A change of either one makes it stale.
  const latestTest = useRef(0);
  const dropTest = () => {
    latestTest.current += 1;
    setTesting(false);
    setTestResult(null);
    setTestNote(null);
  };
  useEffect(() => {
    dropTest();
    setKeyNote(null);
  }, [status.endpoint]);
  /** A change by hand. The last success does not describe the new values. */
  const editConfiguration = (change: (current: McpConfiguration) => McpConfiguration) => {
    if (configSeverity === "success") setConfigNote(null);
    setConfiguration(change);
  };
  useEffect(() => setConfiguration(status.configuration), [status.configuration]);
  const clientConfig = genericMcpClientConfig(status);
  // The mutation gate acts on tools that change data. Without such a tool it has no effect, so the page leaves it out.
  const hasWriteTools = status.tools.some((tool) => tool.mutates);
  const hasWriteScopeSelected = keyScopes.some((scope) => (MCP_WRITE_SCOPES as readonly string[]).includes(scope));
  // A saved "on" would let a later write tool start enabled, so a person can always switch it off.
  const showGate = hasWriteTools || status.configuration.mutatingToolsEnabled;
  const loopback = isLoopbackBind(configuration.http.bind.trim());
  const remoteSafe = loopback || (
    configuration.http.tlsViaProxy
    && configuration.http.clientEndpoint?.trim().startsWith("https://") === true
  );

  const save = async () => {
    setSaving(true);
    dropTest();
    setConfigNote(null);
    try {
      const result = await api.updateMcpConfig(configuration);
      qc.setQueryData(["settings", "mcp"], result.status);
      setConfiguration(result.status.configuration);
      setConfigNote("MCP restarted. The new settings are active.");
    } catch (error) {
      setConfigNote(mcpConfigErrorMessage(error as McpConfigError), "error");
    } finally {
      setSaving(false);
    }
  };

  const createMcpKey = async () => {
    const name = keyName.trim();
    setCreatingKey(true);
    setKeyCopy(null);
    setKeyNote(null);
    dropTest();
    try {
      const result = await api.createApiKey(
        name,
        keyScopes,
        keyExpiry ? new Date(`${keyExpiry}T00:00:00.000Z`).toISOString() : null,
      );
      setSecretOnce(result.secret);
      setTestKey(result.secret);
      const passed = await testConnection(result.secret);
      if (passed === false) setKeyNote(`${name} is created, but its test did not pass. The cause is under Verify access.`, "warning");
      else setKeyNote(passed ? `${name} is created and connects to the MCP server.` : `${name} is created.`);
    } catch (error) {
      setKeyNote(`Could not create the key. ${failureReason(error)}${wasRefused(error) ? "" : ` If ${name} appears in the list, revoke it: its value is lost.`}`, "error");
    } finally {
      setCreatingKey(false);
      void qc.invalidateQueries({ queryKey: ["settings", "api-keys"] });
    }
  };

  /** Null when a change made the result stale. */
  const testConnection = async (key = testKey): Promise<boolean | null> => {
    dropTest();
    const ticket = latestTest.current;
    const current = () => ticket === latestTest.current;
    setTesting(true);
    try {
      const result = await api.testMcpConnection(key);
      if (!current()) return null;
      if (!validMcpTest(result)) {
        setTestNote("Tantalar returned an incomplete test result. Run the test again.", "error");
        return false;
      }
      setTestResult(result);
      return result.ok;
    } catch (error) {
      if (!current()) return null;
      setTestNote(`The test did not finish. ${noAnswerReason(error) ?? "Try again."}`, "error");
      return false;
    } finally {
      if (current()) setTesting(false);
    }
  };

  const testSavedKey = async (secret: string, keyId: string): Promise<ApiKeyTestOutcome> => {
    const result = await api.testMcpConnection(secret, keyId);
    if (!validMcpTest(result)) return { ok: false, message: "Tantalar returned an incomplete test result. Run the test again." };
    return result.ok
      ? { ok: true, message: "This key connects to the MCP server." }
      : { ok: false, message: mcpTestFailure(result.code) };
  };

  const copyClientConfig = async (includeKey = false) => {
    setCopyNote(null);
    try {
      await navigator.clipboard.writeText(includeKey ? genericMcpClientConfig(status, testKey) : clientConfig);
      setCopyNote(includeKey ? "Client configuration and API key copied." : "Client configuration copied.");
    } catch {
      setCopyNote(`Could not copy. Select the text above and copy it.${includeKey ? " Then replace <TANTALAR_API_KEY> with your key." : ""}`, "error");
    }
  };

  return (
    <Stack gap="lg" maw={720} data-testid="mcp-settings">
      <section aria-labelledby="mcp-status-heading">
        <Group justify="space-between" align="flex-start" wrap="wrap">
          <div>
            <Title order={2} id="mcp-status-heading">MCP setup</Title>
            <Text size="sm" c="dimmed">
              {hasWriteTools
                ? "Create a scoped connection for your MCP client."
                : "Create a read-only connection for your MCP client."}
            </Text>
          </div>
          <Group gap="xs">
            <Button variant="default" onClick={() => void qc.invalidateQueries({ queryKey: ["settings", "mcp"] })}>Refresh</Button>
            <Button variant="default" onClick={onOpenAudit}>Open MCP Audit</Button>
          </Group>
        </Group>
        {(() => {
          const mcpModuleDisabled = !status.mounted && status.state === "disabled";
          const mcpHttpDisabled = !status.configuration.http.enabled;
          const headline = status.healthy && status.endpoint
            ? "Server ready"
            : mcpModuleDisabled
              ? "Module disabled"
              : mcpHttpDisabled
                ? "Server disabled"
                : "Server needs attention";
          const endpointText = status.endpoint ?? (
            mcpModuleDisabled
              ? "The MCP module is disabled in Plugins. Enable it there or apply settings below."
              : mcpHttpDisabled
                ? "Streamable HTTP is turned off. Open Server settings to enable it."
                : "No active endpoint. Open Server settings to enable MCP."
          );
          return <>
            <Text size="sm" mt="md">{headline} · {hasWriteTools && status.mutatingToolsEnabled ? "Scoped mutations enabled" : "Read-only access"}</Text>
            <Text size="sm" ff="monospace" mb="sm">{endpointText}</Text>
          </>;
        })()}
        <Disclosure label="Server diagnostics">

        <SimpleGrid cols={{ base: 1, sm: 2 }} mt="md">
          <div><Text size="xs" c="dimmed">Module</Text><Text size="sm">{status.mounted ? "Mounted" : "Not mounted"}</Text></div>
          <div><Text size="xs" c="dimmed">Health</Text><Text size="sm">{status.healthy ? "Healthy" : status.state ?? "Unavailable"}</Text></div>
          <div><Text size="xs" c="dimmed">Version</Text><Text size="sm">{status.version ?? "Unknown"}</Text></div>
          <div><Text size="xs" c="dimmed">Transport</Text><Text size="sm">{status.activeTransport ?? "Disabled"}</Text></div>
          <div><Text size="xs" c="dimmed">Audited calls</Text><Text size="sm">{status.auditedCalls ?? "Unknown"}</Text></div>
          {hasWriteTools ? <div><Text size="xs" c="dimmed">Mutation gate</Text><Text size="sm">{status.mutatingToolsEnabled ? "Enabled" : "Disabled"}</Text></div> : null}
          <div><Text size="xs" c="dimmed">Timeout</Text><Text size="sm">{status.limits.timeoutMs.toLocaleString()} ms</Text></div>
          <div><Text size="xs" c="dimmed">Result limit</Text><Text size="sm">{status.limits.maxResultBytes.toLocaleString()} bytes</Text></div>
          <div><Text size="xs" c="dimmed">Rate limit</Text><Text size="sm">{status.limits.rateLimitPerMinute.toLocaleString()} requests/minute</Text></div>
        </SimpleGrid>
        </Disclosure>
        {status.recovery && status.configuration.http.enabled && !(!status.mounted && status.state === "disabled") ? (
          <Alert color="yellow" title="Recovery required" mt="md">
            <Text size="sm">{status.recovery.action}</Text>
          </Alert>
        ) : null}
        {status.configError ? <Alert color="red" role="alert" mt="md">{status.configError}</Alert> : null}
      </section>

      <Divider />

      <Disclosure label="Server settings">

      <section aria-labelledby="mcp-http-heading">
        <Title order={3} id="mcp-http-heading" mt="sm">Streamable HTTP</Title>
        <Text size="sm" c="dimmed" mb="sm">Loopback and read-only tools are the safe defaults.</Text>
        <fieldset className="tantalar-pane-fieldset" disabled={saving}>
        <Stack gap="sm" maw={720}>
          <Switch
            label="Enable Streamable HTTP"
            checked={configuration.http.enabled}
            onChange={(event) => {
              const enabled = event.currentTarget.checked;
              editConfiguration((current) => ({ ...current, http: { ...current.http, enabled } }));
            }}
          />
          <NumberInput
            label="Port"
            min={1024}
            max={65_535}
            value={configuration.http.port}
            onChange={(value) => editConfiguration((current) => ({
              ...current,
              http: { ...current.http, port: Number(value) },
            }))}
          />
          <Disclosure label="Advanced settings">

            <Stack gap="sm">
              <TextInput
                label="Bind address"
                value={configuration.http.bind}
                onChange={(event) => {
                  const bind = event.currentTarget.value;
                  editConfiguration((current) => ({ ...current, http: { ...current.http, bind } }));
                }}
              />
              <Switch
                label="Traffic uses a trusted reverse proxy with TLS"
                checked={configuration.http.tlsViaProxy}
                onChange={(event) => {
                  const tlsViaProxy = event.currentTarget.checked;
                  editConfiguration((current) => ({ ...current, http: { ...current.http, tlsViaProxy } }));
                }}
              />
              <TextInput
                label="Client endpoint"
                placeholder={loopback ? "Optional for loopback" : "https://tantalar.example/mcp"}
                value={configuration.http.clientEndpoint ?? ""}
                onChange={(event) => {
                  const clientEndpoint = event.currentTarget.value || undefined;
                  editConfiguration((current) => ({ ...current, http: { ...current.http, clientEndpoint } }));
                }}
              />
              {!loopback ? (
                <Alert color={remoteSafe ? "yellow" : "red"} role={remoteSafe ? "note" : "alert"}>
                  {remoteSafe
                    ? "Remote binding is configured. Save it, then verify the HTTPS endpoint below."
                    : "Remote binding requires trusted reverse-proxy TLS and an HTTPS client endpoint."}
                </Alert>
              ) : null}
              <SimpleGrid cols={{ base: 1, sm: 3 }}>
                <NumberInput
                  label="Timeout (ms)"
                  min={1_000}
                  max={120_000}
                  value={configuration.limits.timeoutMs}
                  onChange={(value) => editConfiguration((current) => ({
                    ...current,
                    limits: { ...current.limits, timeoutMs: Number(value) },
                  }))}
                />
                <NumberInput
                  label="Maximum result (bytes)"
                  min={4_096}
                  max={8_388_608}
                  value={configuration.limits.maxResultBytes}
                  onChange={(value) => editConfiguration((current) => ({
                    ...current,
                    limits: { ...current.limits, maxResultBytes: Number(value) },
                  }))}
                />
                <NumberInput
                  label="Requests per minute"
                  min={1}
                  max={10_000}
                  value={configuration.limits.rateLimitPerMinute}
                  onChange={(value) => editConfiguration((current) => ({
                    ...current,
                    limits: { ...current.limits, rateLimitPerMinute: Number(value) },
                  }))}
                />
              </SimpleGrid>
              {showGate ? <Switch
                label="Enable the global mutation gate"
                checked={configuration.mutatingToolsEnabled}
                onChange={(event) => {
                  const mutatingToolsEnabled = event.currentTarget.checked;
                  editConfiguration((current) => ({ ...current, mutatingToolsEnabled }));
                }}
              /> : null}
              {hasWriteTools && configuration.mutatingToolsEnabled ? (
                <Alert color="yellow">
                  Operation-specific API-key scopes still apply. Forbidden administration tools remain unavailable.
                </Alert>
              ) : null}
            </Stack>
          </Disclosure>
          <ActionProgress>{saving && "Applying the configuration. MCP restarts…"}</ActionProgress>
          <ActionNotice message={configNote} title={configSeverity === "error" ? "MCP configuration failed" : "MCP configuration"} severity={configSeverity} revision={configRevision} inlineSuccess />
          <Group gap="xs">
            <Button loading={saving} disabled={!remoteSafe} onClick={() => void save()}>Apply configuration</Button>
            <Button
              variant="default"
              disabled={saving}
              onClick={() => {
                setConfiguration(status.configuration);
                setConfigNote(null);
              }}
            >
              Reset
            </Button>
          </Group>
        </Stack>
        </fieldset>
      </section>
      </Disclosure>

      <Divider />

      <section aria-labelledby="mcp-key-heading">
        <Title order={3} id="mcp-key-heading">1. Connection keys</Title>
        <Text size="sm" c="dimmed" mb="sm">An MCP client can connect with any active API key. Its permissions decide which tools it can use.</Text>
        <ApiKeyManager
          onTest={testSavedKey}
          testTarget={status.endpoint}
          testBlocked={status.healthy && status.endpoint ? null : "Key tests need a running MCP server."}
          onReplacement={(secret, shown) => {
            setTestKey((current) => shown ? secret : current === secret ? "" : current);
            dropTest();
          }}
        />
        <Title order={4} mt="lg">Create a key</Title>
        <Text size="sm" c="dimmed" mb="sm">Tantalar tests the saved endpoint with the new key.</Text>
        <Stack gap="sm" maw={720}>
          <SimpleGrid cols={{ base: 1, sm: 2 }}>
            <TextInput label="Key name" value={keyName} onChange={(event) => setKeyName(event.currentTarget.value)} />
            <TextInput
              type="date"
              label="Expires (optional)"
              value={keyExpiry}
              onChange={(event) => setKeyExpiry(event.currentTarget.value)}
            />
          </SimpleGrid>
          <Disclosure label="Connection permissions">
            <Stack gap="sm">
              <Checkbox.Group
                label="Read scopes"
                value={keyScopes.filter((scope) => (MCP_READ_SCOPES as readonly string[]).includes(scope))}
                onChange={(next) => setKeyScopes((current) => updateScopeGroup(current, MCP_READ_SCOPES, next))}
              >
                <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="xs" mt="xs">
                  {MCP_READ_SCOPES.map((scope) => <Checkbox key={scope} value={scope} label={scope} />)}
                </SimpleGrid>
              </Checkbox.Group>
              {hasWriteTools ? (
                <Checkbox.Group
                  label="Write scopes"
                  value={keyScopes.filter((scope) => (MCP_WRITE_SCOPES as readonly string[]).includes(scope))}
                  onChange={(next) => setKeyScopes((current) => updateScopeGroup(current, MCP_WRITE_SCOPES, next))}
                >
                  <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="xs" mt="xs">
                    {MCP_WRITE_SCOPES.map((scope) => <Checkbox key={scope} value={scope} label={scope} />)}
                  </SimpleGrid>
                </Checkbox.Group>
              ) : null}
              {hasWriteScopeSelected && !status.mutatingToolsEnabled ? (
                <Alert color="yellow">
                  MCP write tools stay disabled until you enable the global mutation gate in Server settings. Write scopes still apply to REST API calls.
                </Alert>
              ) : null}
            </Stack>
          </Disclosure>
          <Button w="fit-content" loading={creatingKey} disabled={!keyName.trim() || !status.healthy || !status.endpoint || secretOnce !== null} onClick={() => void createMcpKey()}>
            {hasWriteScopeSelected ? "Create key with write scopes" : "Create read-only key"}
          </Button>
          <ActionProgress>{creatingKey && (testing ? "Key created. Testing it with the MCP server…" : "Creating key…")}</ActionProgress>
          <ActionNotice message={keyNote} title="MCP key" severity={keySeverity} revision={keyRevision} inlineSuccess />
          {secretOnce ? <SecretOnce
            secret={secretOnce}
            onCopied={() => setKeyCopy("API key copied.")}
            onCopyError={() => setKeyCopy("Could not copy. Select the key and copy it.", "error")}
            onDone={() => setSecretOnce(null)}
          /> : null}
          {secretOnce ? <ActionNotice message={keyCopy} title="Copy key" severity={keyCopySeverity} revision={keyCopyRevision} inlineSuccess /> : null}
          {secretOnce && !creatingKey ? <Text size="sm" c="dimmed">Copy the key and select Done before you create another one.</Text> : null}
        </Stack>
      </section>

      <Divider />

      <section aria-labelledby="mcp-client-heading">
        <Title order={3} id="mcp-client-heading">2. Add to your MCP client</Title>
        <Text size="sm" mb="sm">Use Streamable HTTP with the endpoint above and the x-tantalar-key authentication header.</Text>
        <Text size="sm" c="dimmed" mb="sm">Loopback addresses work only inside the Tantalar host or container. For another computer, configure a reachable HTTPS endpoint in Server settings.</Text>
        <Text size="sm" c="dimmed" mb="sm">This generic template requires a client that supports custom headers. Client configuration formats can differ.</Text>
        <Disclosure label="Remote access setup">

          <Stack gap="xs" my="sm">
            <Text size="sm">1. Configure your reverse proxy to forward an HTTPS endpoint to Tantalar's MCP port ({status.configuration.http.port}). Preserve the x-tantalar-key header.</Text>
            <Text size="sm">2. Open Server settings → Advanced settings. If the proxy runs outside the MCP host or container, set a reachable bind address.</Text>
            <Text size="sm">3. Enable trusted reverse-proxy TLS and enter the HTTPS URL in Client endpoint. Apply configuration.</Text>
            <Text size="sm">4. Run the protocol test, then connect from your MCP client. A browser login page from the proxy is not an MCP response.</Text>
            <Text size="sm">Proxy routes and container ports require changes on the server host. This page cannot configure them automatically.</Text>
          </Stack>
        </Disclosure>
        <Textarea
          aria-label="Generic MCP client configuration"
          mt="sm"
          value={clientConfig}
          readOnly
          autosize
          minRows={9}
          ff="monospace"
          maw={720}
        />
        <Stack gap="sm" mt="sm">
          <Group>
            <Button disabled={!status.endpoint || !testKey} onClick={() => void copyClientConfig(true)}>Copy configuration with key</Button>
            <Button variant="default" disabled={!status.endpoint} onClick={() => void copyClientConfig()}>Copy client configuration</Button>
          </Group>
          <ActionNotice message={copyNote} title="MCP client" severity={copySeverity} revision={copyRevision} inlineSuccess />
        </Stack>
        <Text size="xs" c="dimmed" mt="xs">Configuration with a key contains a credential. Store it only in your client's private settings.</Text>
      </section>

      <Divider />

      <section aria-labelledby="mcp-test-heading">
        <Title order={3} id="mcp-test-heading">3. Verify access</Title>
        <Text size="sm" c="dimmed" mb="sm">This test runs from Tantalar. Connect from your MCP client to confirm access from its network.</Text>
        <Stack gap="sm" maw={720}>
          <PasswordInput
            label="Client API key"
            value={testKey}
            onChange={(event) => { setTestKey(event.currentTarget.value); dropTest(); }}
            autoComplete="off"
          />
          <Group gap="xs">
            <Button loading={testing} disabled={!testKey || saving} onClick={() => void testConnection()}>Run protocol test</Button>
            <Button variant="default" disabled={!testKey || testing} onClick={() => { setTestKey(""); setSecretOnce(null); dropTest(); }}>Clear key</Button>
          </Group>
          <ActionProgress>{testing && "Testing the MCP server with this key…"}</ActionProgress>
          <ActionNotice message={testNote} title="Protocol test" severity={testSeverity} revision={testRevision} />
          {testResult ? (
            <Alert
              role={testResult.ok ? "status" : "alert"}
              color={testResult.ok ? "green" : "red"}
              title={testResult.ok ? "Protocol test passed" : "Protocol test failed"}
              styles={{ title: { color: "var(--tantalar-color-text)" } }}
              data-testid="mcp-test-result"
            >
              {!testResult.ok ? (
                <Text size="sm">{mcpTestFailure(testResult.code)}</Text>
              ) : null}
              <Stack component="ul" gap={2} mt="xs">
                {MCP_TEST_METHODS.map((method) => {
                  const passed = testResult.checks.some((check) => check.name === method && check.ok);
                  return <Text component="li" size="sm" key={method}>{method}: {passed ? "Passed" : "Not completed"}</Text>;
                })}
              </Stack>
            </Alert>
          ) : null}
        </Stack>
      </section>

      <Divider />

      <Disclosure label="Available tools" headingLevel={3}>
      <section aria-label="Available tools">
        {status.tools.length === 0 ? <Text size="sm" c="dimmed">No tools reported by the module.</Text> : (
          <Stack gap="xs" mt="sm">
            {status.tools.map((tool) => (
              <Paper key={tool.name} p="sm" withBorder>
                <Group justify="space-between" align="flex-start" wrap="wrap">
                  <div>
                    <Text fw={600}>{tool.name}</Text>
                    <Text size="sm">{tool.purpose}</Text>
                  </div>
                  <Text size="sm">{tool.mutates ? "Mutation" : "Read"} · {tool.enabled ? "Enabled" : "Disabled"}</Text>
                </Group>
                <Text size="xs" c="dimmed" mt={4}>Required scopes: {tool.requiredScopes.join(", ") || "valid key only"}</Text>
              </Paper>
            ))}
          </Stack>
        )}
      </section>
      </Disclosure>

      <Text size="xs" c="dimmed">Keys remain in this page's memory until cleared or the page closes. Only “Copy configuration with key” includes the credential.</Text>
    </Stack>
  );
}

// ---- System: backup/restore + diagnostics + bundle -----------------------------

function SystemOpsSection({ isAdmin }: { isAdmin: boolean }) {
  const diag = useQuery({ queryKey: ["settings", "diagnostics"], queryFn: () => api.diagnostics(), retry: false, enabled: isAdmin });

  if (!isAdmin) return <AdminOnly isAdmin={false}>{null}</AdminOnly>;

  return (
    <Stack gap="md" data-testid="settings-system-ops">
      <ConfigurationBackup />

      <Stack gap="xs" data-testid="diagnostics-block">
        <Title order={5}>Diagnostics</Title>
        {diag.isPending ? <div aria-busy="true">Collecting diagnostics…</div> : null}
        {diag.isError ? <Alert role="alert" color="red">{(diag.error as Error).message}</Alert> : null}
        {diag.data ? (
          <Stack gap={4}>
            <Text size="sm">Node {diag.data.versions.node} on {diag.data.versions.platform}/{diag.data.versions.arch}.</Text>
            <Text size="sm">
              {diag.data.transcoder.ffmpegAvailable ? "FFmpeg is available." : ffmpegAdvice(diag.data.transcoder.ffmpegStatus)}
            </Text>
            <Text size="sm">
              VPN capability {diag.data.network.vpnCapabilityMounted ? "mounted" : "not mounted"}.
              {" "}Events in log: {diag.data.eventCount === null ? "unknown" : diag.data.eventCount}.
            </Text>
            {diag.data.plugins.filter((p) => p.state !== "healthy" && p.state !== "running").length > 0 ? (
              <Alert role="alert" color="yellow" title="Modules need attention">
                {diag.data.plugins
                  .filter((p) => p.state !== "healthy" && p.state !== "running")
                  .map((p) => `${p.id}: ${p.state}`)
                  .join(", ")}
              </Alert>
            ) : null}
          </Stack>
        ) : null}
      </Stack>

      <SupportBundle />
    </Stack>
  );
}

// ---- Page shell ------------------------------------------------------------------

export function SettingsPage({ adminId, isAdmin }: { adminId: string | null; isAdmin: boolean }) {
  return (
    <Stack gap="lg" data-testid="settings-page">
      <Title order={3}>Settings</Title>
      <Tabs defaultValue="general" keepMounted={false}>
        <Tabs.List role="tablist" style={{ flexWrap: "wrap" }}>
          <Tabs.Tab value="general">Appearance</Tabs.Tab>
          <Tabs.Tab value="libraries">Libraries</Tabs.Tab>
          <Tabs.Tab value="downloads">Downloads</Tabs.Tab>
          <Tabs.Tab value="indexers">Indexers</Tabs.Tab>
          <Tabs.Tab value="quality">Quality</Tabs.Tab>
          <Tabs.Tab value="import">Import</Tabs.Tab>
          <Tabs.Tab value="metadata">Metadata</Tabs.Tab>
          <Tabs.Tab value="playback">Playback</Tabs.Tab>
          <Tabs.Tab value="users">Users</Tabs.Tab>
          <Tabs.Tab value="integrations">Integrations</Tabs.Tab>
          <Tabs.Tab value="vpn">VPN</Tabs.Tab>
          <Tabs.Tab value="system">System</Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel value="general" pt="sm"><AppearanceSettings adminId={adminId} /></Tabs.Panel>
        <Tabs.Panel value="libraries" pt="sm">
          <AdminOnly isAdmin={isAdmin}><LibrariesSection /></AdminOnly>
        </Tabs.Panel>
        <Tabs.Panel value="downloads" pt="sm"><DownloadsSection isAdmin={isAdmin} /></Tabs.Panel>
        <Tabs.Panel value="indexers" pt="sm"><IndexersSection isAdmin={isAdmin} /></Tabs.Panel>
        <Tabs.Panel value="quality" pt="sm">
          <PlaceholderSection
            title="Quality"
            testId="settings-quality"
            description="Transcoding picks a quality ladder automatically when direct play is not possible. Custom profiles arrive with quality-profile management."
          />
        </Tabs.Panel>
        <Tabs.Panel value="import" pt="sm"><ImportSection isAdmin={isAdmin} /></Tabs.Panel>
        <Tabs.Panel value="metadata" pt="sm">
          <PlaceholderSection
            title="Metadata"
            testId="settings-metadata"
            description="Artwork and details come from TMDB through the metadata module when it is mounted."
          />
        </Tabs.Panel>
        <Tabs.Panel value="playback" pt="sm">
          <PlaceholderSection
            title="Playback"
            testId="settings-playback"
            description="Direct play is always attempted first. Transcoding starts only when your device cannot play the file."
          />
        </Tabs.Panel>
        <Tabs.Panel value="users" pt="sm">
          <AdminOnly isAdmin={isAdmin}><UsersSection /></AdminOnly>
        </Tabs.Panel>
        <Tabs.Panel value="integrations" pt="sm"><AdminOnly isAdmin={isAdmin}><IntegrationsSection /></AdminOnly></Tabs.Panel>
        <Tabs.Panel value="vpn" pt="sm">
          <AdminOnly isAdmin={isAdmin}>
            <PlaceholderSection
              title="VPN"
              testId="settings-vpn"
              description="Download traffic routes through a WireGuard tunnel. A kill switch halts downloads before any leak when the tunnel drops."
            />
          </AdminOnly>
        </Tabs.Panel>
        <Tabs.Panel value="system" pt="sm">
          <Stack gap="md">
            <SystemSection />
            <SystemOpsSection isAdmin={isAdmin} />
          </Stack>
        </Tabs.Panel>
      </Tabs>
    </Stack>
  );
}

function SystemSection() {
  const q = useQuery({ queryKey: ["settings", "health"], queryFn: () => api.systemHealth(), retry: false });
  if (q.isPending) return <div aria-busy="true">Loading system status…</div>;
  if (q.isError) return <Alert role="alert" color="red">{(q.error as Error).message}</Alert>;
  const degraded = !q.data.ready || q.data.eventCount === null;
  return (
    <Stack gap="sm" data-testid="settings-system">
      {degraded ? (
        <Alert color="yellow" title="Degraded service">
          <Text size="sm">Some subsystems did not report cleanly.</Text>
        </Alert>
      ) : (
        <Text c="var(--tantalar-color-success)">All systems ready.</Text>
      )}
      <Text size="sm">Events in log: {q.data.eventCount === null ? "unknown" : q.data.eventCount}</Text>
      <Stack gap={4}>
        {q.data.plugins.map((p) => (
          <Group key={p.id} justify="space-between">
            <Text size="sm">{p.id.replace("dev.tantalar.plugin.", "")}</Text>
            <Text size="sm" c={p.state === "running" ? "var(--tantalar-color-success)" : "var(--tantalar-color-warning)"}>
              {p.state}
            </Text>
          </Group>
        ))}
      </Stack>
    </Stack>
  );
}
