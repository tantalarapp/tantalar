import { useTheme } from "../theme/engine";
import { readableTextOn } from "../theme/tokens";
import "./BrandLogo.css";

/** Supplied artwork; the active application scheme selects the treatment. */
export function BrandLogo() {
  return (
    <span className="tantalar-logo" role="img" aria-label="Tantalar">
      <img className="tantalar-logo__dark" src="/brand/logo-dark.svg" width="874" height="220" alt="" />
      <img className="tantalar-logo__light" src="/brand/logo-light.svg" width="874" height="220" alt="" />
    </span>
  );
}

/** A saved palette can override the background independently of the base scheme. */
export function MediaBrandLogo() {
  const { saved, preview } = useTheme();
  const background = preview?.["color-bg"] ?? saved?.["color-bg"];
  if (!background || !/^#[0-9a-f]{6}$/i.test(background)) return <BrandLogo />;
  const scheme = readableTextOn(background) === "#ffffff" ? "dark" : "light";
  return (
    <span className="tantalar-logo" role="img" aria-label="Tantalar">
      <img src={`/brand/logo-${scheme}.svg`} width="890" height="220" alt="" />
    </span>
  );
}
