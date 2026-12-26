/**
 * Media's visible light/dark switch. It selects the built-in Light or Dark
 * theme through the theme engine, exactly like Control's Mode setting. The
 * engine drops custom colours on a scheme change, so a custom theme is only
 * replaced after the user confirms.
 *
 * The change itself is animated: the new colours spread in a circle from the
 * control that was used (View Transitions). Reduced motion and browsers
 * without View Transitions get an instant swap with no colour smear.
 */
import { useId, useState, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { ActionIcon, Button, Group, Modal, Stack, Text } from "@mantine/core";
import { IconMoonFill, IconSunMaxFill } from "symbols-react";
import { useTheme } from "./engine";
import { resolveThemeTokens, type ThemeScheme } from "./tokens";

/** True when the account uses a palette that the switch would replace. */
export function usesCustomTheme(theme: Pick<ReturnType<typeof useTheme>, "scheme" | "saved" | "activeThemeId">): boolean {
  if (theme.activeThemeId) return true;
  const active = resolveThemeTokens(theme.scheme, theme.saved);
  const builtIn = resolveThemeTokens(theme.scheme);
  return Object.keys(active).some((key) => active[key]?.toLowerCase() !== builtIn[key]?.toLowerCase());
}

type Origin = { readonly x: number; readonly y: number };

/** The centre of the control that started the change. */
function originOf(element: Element | null): Origin | null {
  if (!element) return null;
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { finished: Promise<unknown> };
};

/** Apply a scheme change, with a circular reveal from `origin` when motion is allowed. */
export function animateSchemeChange(update: () => void, origin: Origin | null) {
  const doc = document as ViewTransitionDocument;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const swap = () => flushSync(update);
  if (reduced || !origin || typeof doc.startViewTransition !== "function") {
    swap();
    return;
  }
  const root = document.documentElement;
  const radius = Math.hypot(Math.max(origin.x, window.innerWidth - origin.x), Math.max(origin.y, window.innerHeight - origin.y));
  root.style.setProperty("--tantalar-scheme-x", `${origin.x}px`);
  root.style.setProperty("--tantalar-scheme-y", `${origin.y}px`);
  root.style.setProperty("--tantalar-scheme-r", `${Math.ceil(radius)}px`);
  root.dataset.schemeChange = "";
  const transition = doc.startViewTransition.call(doc, swap);
  void transition.finished.catch(() => undefined).finally(() => {
    delete root.dataset.schemeChange;
    root.style.removeProperty("--tantalar-scheme-x");
    root.style.removeProperty("--tantalar-scheme-y");
    root.style.removeProperty("--tantalar-scheme-r");
  });
}

const LABEL: Record<ThemeScheme, string> = { light: "Light", dark: "Dark" };

/** The question before a light/dark change drops the theme of the account. */
export function ReplaceThemeDialog({ scheme, onCancel, onConfirm }: { scheme: ThemeScheme | null; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Modal
      opened={scheme !== null}
      onClose={onCancel}
      title="Replace your current theme?"
      closeButtonProps={{ "aria-label": "Close theme confirmation" }}
      centered
      size="sm"
    >
      <Stack>
        <Text size="sm">
          This will switch your account to the default {scheme ? LABEL[scheme] : ""} theme.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onCancel}>Keep current theme</Button>
          <Button onClick={onConfirm}>Use {scheme ? LABEL[scheme] : ""}</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function ColourModeSwitch({ compact = false, describedBy }: { compact?: boolean; describedBy?: string }) {
  const theme = useTheme();
  const name = useId();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<{ scheme: ThemeScheme; origin: Origin | null } | null>(null);
  const apply = (next: ThemeScheme, origin: Origin | null) => {
    setPending(null);
    setFailed(false);
    animateSchemeChange(() => {
      // The engine restores the saved scheme when the save fails.
      void Promise.resolve(theme.setScheme(next)).catch(() => setFailed(true));
    }, origin);
  };
  const choose = (next: ThemeScheme, origin: Origin | null) => {
    if (next === theme.scheme) return;
    if (usesCustomTheme(theme)) setPending({ scheme: next, origin });
    else apply(next, origin);
  };
  const target: ThemeScheme = theme.scheme === "dark" ? "light" : "dark";
  const label = `Switch to ${target} mode`;
  return (
    <>
      {compact ? (
        <ActionIcon
          variant="subtle"
          size="lg"
          className="tantalar-mode-toggle"
          data-scheme={theme.scheme}
          aria-label={label}
          title={label}
          onClick={(event: MouseEvent<HTMLButtonElement>) => choose(target, originOf(event.currentTarget))}
        >
          {/* Both symbols stay mounted so the change can cross-fade. The visible one names the next mode. */}
          <span className="tantalar-mode-toggle__icons" aria-hidden="true">
            <IconSunMaxFill className="tantalar-nav-icon tantalar-mode-toggle__sun" fill="currentColor" />
            <IconMoonFill className="tantalar-nav-icon tantalar-mode-toggle__moon" fill="currentColor" />
          </span>
        </ActionIcon>
      ) : (
        <span className="tantalar-colour-mode">
          <span className="tantalar-mode-switch" role="radiogroup" aria-label="Colour mode" aria-describedby={describedBy} data-scheme={theme.scheme}>
            <span className="tantalar-mode-switch__thumb" aria-hidden="true">
              <IconSunMaxFill className="tantalar-mode-switch__thumb-sun" />
              <IconMoonFill className="tantalar-mode-switch__thumb-moon" />
            </span>
            {(["light", "dark"] as const).map((scheme) => {
              const Icon = scheme === "light" ? IconSunMaxFill : IconMoonFill;
              return (
                <label key={scheme} className="tantalar-mode-switch__option" data-scheme={scheme} title={LABEL[scheme]}>
                  <input
                    type="radio"
                    name={name}
                    value={scheme}
                    checked={theme.scheme === scheme}
                    onChange={(event) => choose(scheme, originOf(event.currentTarget.closest(".tantalar-mode-switch")?.querySelector(".tantalar-mode-switch__thumb") ?? null))}
                  />
                  <Icon className="tantalar-mode-switch__icon" aria-hidden="true" />
                  <span className="tantalar-mode-switch__label">{LABEL[scheme]}</span>
                </label>
              );
            })}
          </span>
        </span>
      )}
      <ReplaceThemeDialog scheme={pending?.scheme ?? null} onCancel={() => setPending(null)} onConfirm={() => pending && apply(pending.scheme, pending.origin)} />
      {failed ? (
        <Text component="span" size="xs" role="alert" className="tantalar-colour-mode__error">Could not save your colour mode. Try again.</Text>
      ) : null}
    </>
  );
}
