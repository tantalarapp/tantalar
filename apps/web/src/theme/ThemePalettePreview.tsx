/**
 * Miniature sample of a theme palette for the built-in and saved theme
 * galleries in Control and on the Media profile page.
 */
import type { TokenMap } from "./tokens";

/** The Modular A symbol geometry from the brand kit (100 x 96 units). */
function ModularMark({ color }: { color: string }) {
  return (
    <svg className="tantalar-preset__mark" viewBox="0 0 100 96" fill={color}>
      <rect width="65" height="28" />
      <rect x="71" width="29" height="28" />
      <rect x="34" y="34" width="32" height="62" />
    </svg>
  );
}

export function ThemePalettePreview({ tokens, active, brand = false }: { tokens: TokenMap; active: boolean; brand?: boolean }) {
  return (
    <span className="tantalar-preset__mock" data-brand={brand || undefined} style={{ background: tokens["color-bg"] }} aria-hidden="true">
      <span className="tantalar-preset__mock-rail" style={{ background: tokens["color-surface"] }}>
        {brand ? <ModularMark color={tokens["color-primary"]!} /> : <span style={{ background: tokens["color-primary"] }} />}
        <span style={{ background: tokens["color-text-dimmed"] }} />
        <span style={{ background: tokens["color-text-dimmed"] }} />
      </span>
      <span className="tantalar-preset__mock-page">
        <span className="tantalar-preset__mock-title" style={{ background: tokens["color-text"] }} />
        <span
          className="tantalar-preset__mock-card"
          style={{ background: tokens["color-surface-raised"], borderColor: tokens["color-border"] }}
        >
          <span style={{ background: tokens["color-text-dimmed"] }} />
          <span style={{ background: tokens["color-primary"] }} />
        </span>
      </span>
      {active ? (
        <span
          className="tantalar-preset__check"
          style={{ background: tokens["color-primary"], color: tokens["color-primary-contrast"] }}
        >
          <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.5 6.5 5 9l4.5-5.5" />
          </svg>
        </span>
      ) : null}
    </span>
  );
}
