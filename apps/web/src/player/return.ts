/**
 * The way back from the player. The player's history entry records the page
 * that opened it, so Back is a real history step: a title page keeps its own
 * way back, its season and its link to the list before it. The reading
 * position comes back when the page has rendered enough rows.
 *
 * An entry without a recorded page (a direct link) has no Media page before
 * it. Back then opens a page instead of leaving Tantalar.
 */
const isPlayer = (hash: string) => /^#\/?watch\//.test(hash);
const hashOf = (url: string) => { const at = url.indexOf("#"); return at < 0 ? "" : url.slice(at); };

interface Visit { hash: string; fileId: string; scroll: number }
let visit: Visit | null = null;
let lastScroll = 0;

/** Replace the current history entry's state and keep what other pages stored there. */
export function patchHistoryState(patch: Record<string, unknown>) {
  window.history.replaceState({ ...window.history.state, ...patch }, "");
}

/** The route name of the page that opened the player, or null after a direct link. */
export function playerOrigin(): string | null {
  return isPlayer(window.location.hash) ? window.history.state?.playerFrom ?? null : null;
}

/** The next title takes the place of the one that ended, so Back still leaves the player. */
export function replacePlayer(fileId: string, playlistId?: string) {
  const oldURL = window.location.href;
  window.history.replaceState(window.history.state, "",
    `#/watch/${encodeURIComponent(fileId)}${playlistId ? `?playlist=${encodeURIComponent(playlistId)}` : ""}`);
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: window.location.href }));
}

/** The chosen version stays in the address, so a reload plays it again. The player itself does not restart. */
export function keepVersion(versionId: string) {
  if (!isPlayer(window.location.hash)) return;
  const [path, query] = window.location.hash.split("?");
  const params = new URLSearchParams(query);
  params.set("version", versionId);
  window.history.replaceState(window.history.state, "", `${path}?${params}`);
}

/** Mark a player entry that the browser opened directly. */
export function markDirectPlayer() {
  if (isPlayer(window.location.hash) && window.history.state?.playerFrom === undefined) patchHistoryState({ playerFrom: null });
}

/**
 * Follow one navigation. Entering the player records the page behind it.
 * Leaving it for that page restores the reading position and the focus.
 */
export function trackPlayer(oldURL: string, routeName: (hash: string) => string | null, fileId: string | null) {
  const from = hashOf(oldURL);
  const to = window.location.hash;
  if (isPlayer(to)) {
    if (isPlayer(from)) { markDirectPlayer(); return; }
    if (window.history.state?.playerFrom === undefined) patchHistoryState({ playerFrom: routeName(from) });
    visit = fileId ? { hash: from, fileId, scroll: lastScroll } : null;
    return;
  }
  if (isPlayer(from) && visit?.hash === to) restore(visit);
  visit = null;
}

/** Remember how far the current page is scrolled. The player itself does not scroll. */
export function trackScroll(): () => void {
  const onScroll = () => { if (!isPlayer(window.location.hash)) lastScroll = window.scrollY; };
  window.addEventListener("scroll", onScroll, { passive: true });
  return () => window.removeEventListener("scroll", onScroll);
}

const RESTORE_LIMIT_MS = 4000;

function restore({ hash, fileId, scroll }: Visit) {
  // Movies and Series return to their own row, because they hold only a window of pages.
  const ownScroll = /^#\/?(movies|series|library)$/.test(hash);
  const stop = new AbortController();
  // The viewer's own input always wins.
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown", "hashchange"])
    window.addEventListener(type, () => stop.abort(), { signal: stop.signal, passive: true });
  const deadline = performance.now() + RESTORE_LIMIT_MS;
  const step = () => {
    if (stop.signal.aborted) return;
    const reach = document.documentElement.scrollHeight - window.innerHeight;
    if (!ownScroll && window.scrollY !== Math.min(scroll, reach)) window.scrollTo({ top: Math.min(scroll, reach), behavior: "instant" });
    const targets = [...document.querySelectorAll<HTMLElement>(`[data-watch="${CSS.escape(fileId)}"]`)];
    const late = performance.now() > deadline;
    if ((targets.length && (ownScroll || reach >= scroll)) || late) {
      stop.abort();
      const onScreen = targets.find(element => { const box = element.getBoundingClientRect(); return box.top >= 0 && box.bottom <= window.innerHeight; });
      const target = onScreen ?? targets[0];
      target?.focus({ preventScroll: true });
      if (target && !late) target.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
