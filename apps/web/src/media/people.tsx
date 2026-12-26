/**
 * People in Media: a round headshot with an initials fallback, the cast rail
 * on a title page and links to a person's titles (`#/people/<name>`).
 * Headshots load only from this server's authorized proxy; the browser never
 * contacts the metadata provider.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionIcon } from "@mantine/core";
import { IconChevronLeft, IconChevronRight } from "symbols-react";
import "./people.css";

export const personHref = (name: string) => `#/people/${encodeURIComponent(name)}`;

/** Authorized headshot of a billed cast member. The server never sends the name to another service. */
export function headshotUrl(fileId: string, name: string): string {
  return `/api/v1/library/${encodeURIComponent(fileId)}/headshot?name=${encodeURIComponent(name)}`;
}

/** Up to two initials, from the first and last words of a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0]!, words.at(-1)!] : words;
  return letters.map((word) => [...word][0]!.toLocaleUpperCase()).join("");
}

/**
 * Ends the request of an image that leaves the page. Without this, slow images can keep all six
 * connections that a browser opens to one server, and the next API request waits behind them.
 * StrictMode detaches and attaches each new element one time, so an attached image gets its source back.
 */
export function cancelOnRemove(image: HTMLImageElement) {
  const cancelled = image.dataset.cancelled;
  if (cancelled) { image.src = cancelled; delete image.dataset.cancelled; }
  return () => {
    const src = image.getAttribute("src");
    if (image.complete || !src) return;
    image.dataset.cancelled = src;
    image.removeAttribute("src");
  };
}

/**
 * A decorative portrait: the headshot when the title's saved cast has one,
 * the person's initials otherwise. The initials stay under the image, so a
 * missing or slow headshot never shifts the layout. `paused` stops one that did not load yet.
 */
export function PersonAvatar({ fileId, name, size = "md", paused = false }: { fileId?: string; name: string; size?: "md" | "lg"; paused?: boolean }) {
  const src = fileId ? headshotUrl(fileId, name) : undefined;
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  return (
    <span className="tantalar-person-avatar" data-size={size} data-state={src ? state : "failed"} aria-hidden="true">
      <span className="tantalar-person-avatar__initials">{initials(name)}</span>
      {src && state !== "failed" && !(paused && state === "loading") ? (
        <img ref={cancelOnRemove} src={src} alt="" loading="lazy" decoding="async" onLoad={() => setState("ready")} onError={() => setState("failed")} />
      ) : null}
    </span>
  );
}

/** Scroll position of a horizontal rail, for the back and forward buttons. */
function useRailEdges() {
  const ref = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  const update = useCallback(() => {
    const rail = ref.current;
    if (!rail) return;
    const max = rail.scrollWidth - rail.clientWidth;
    // Logical start and end, so a right-to-left page reads the same.
    const position = Math.abs(rail.scrollLeft);
    setEdges({ start: position <= 1, end: position >= max - 1 });
  }, []);
  useEffect(() => {
    const rail = ref.current;
    if (!rail) return;
    update();
    rail.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(rail);
    return () => { rail.removeEventListener("scroll", update); observer?.disconnect(); };
  }, [update]);
  const page = (direction: 1 | -1) => {
    const rail = ref.current;
    if (!rail) return;
    const rtl = getComputedStyle(rail).direction === "rtl" ? -1 : 1;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    rail.scrollBy({ left: direction * rtl * rail.clientWidth * 0.8, behavior: reduced ? "auto" : "smooth" });
  };
  return { ref, edges, page };
}

/**
 * The billed cast as a horizontal rail of portraits. Each person opens the
 * films and shows in this library that credit them. Keyboard users tab
 * through the people; the arrow buttons are a pointer shortcut and stay out
 * of the tab order.
 */
export function CastRail({ fileId, names, label }: { fileId: string; names: readonly string[]; label: string }) {
  const { ref, edges, page } = useRailEdges();
  const scrollable = !(edges.start && edges.end);
  return (
    <div className="tantalar-cast" data-scrollable={scrollable || undefined}>
      <ul ref={ref} className="tantalar-cast__rail" aria-label={label}>
        {names.map((name) => (
          <li key={name}>
            <a className="tantalar-cast__person" href={personHref(name)}>
              <PersonAvatar fileId={fileId} name={name} />
              <span className="tantalar-cast__name">{name}</span>
            </a>
          </li>
        ))}
      </ul>
      {scrollable ? (
        <div className="tantalar-cast__controls">
          <ActionIcon variant="default" radius="xl" size={36} className="tantalar-cast__step" tabIndex={-1}
            aria-label="Earlier cast members" disabled={edges.start} onClick={() => page(-1)}>
            <IconChevronLeft aria-hidden="true" width={14} height={14} />
          </ActionIcon>
          <ActionIcon variant="default" radius="xl" size={36} className="tantalar-cast__step" tabIndex={-1}
            aria-label="Later cast members" disabled={edges.end} onClick={() => page(1)}>
            <IconChevronRight aria-hidden="true" width={14} height={14} />
          </ActionIcon>
        </div>
      ) : null}
    </div>
  );
}
