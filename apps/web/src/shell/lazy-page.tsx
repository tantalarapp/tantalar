import { useEffect, useState, type ComponentType, type ReactNode } from "react";

/**
 * A page in a file of its own. It shows as soon as its file is there, and at once when the file was loaded before.
 * `React.lazy` with `Suspense` does not: React then keeps a fallback for at least 0.3 seconds.
 */
export function lazyPage<P extends object>(load: () => Promise<ComponentType<P>>, fallback: ReactNode = null) {
  let loaded: ComponentType<P> | undefined;
  let loading: Promise<ComponentType<P>> | undefined;
  // One request for each file. After a failure, the next page that needs it asks again.
  const start = () => (loading ??= load().then(page => (loaded = page)).catch((error: unknown) => { loading = undefined; throw error; }));
  function LazyPage(props: P) {
    const [Page, setPage] = useState(() => loaded);
    useEffect(() => {
      if (Page) return;
      let open = true;
      start().then(
        page => { if (open) setPage(() => page); },
        // The error boundary around the page shows what to do.
        (error: unknown) => { if (open) setPage(() => { throw error; }); },
      );
      return () => { open = false; };
    }, [Page]);
    return Page ? <Page {...props} /> : fallback;
  }
  /** Loads the file before the page is necessary. An error shows when the page opens. */
  LazyPage.preload = () => void start().catch(() => {});
  return LazyPage;
}
