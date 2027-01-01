/**
 * Profile controls for opt-in Trakt and Simkl watch history sync.
 * Each viewer links their own account and approves it on the service, then syncs
 * on request. Nothing is shared until the viewer links and presses Sync now.
 */
import { useEffect, useRef, useState } from "react";
import { Button, Text } from "@mantine/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { IconArrowUpRight } from "symbols-react";
import { Disclosure } from "../../components/Disclosure";
import { watchSyncApi, type WatchSyncProvider, type WatchSyncStatus, type WatchSyncSummary } from "./watch-sync-api";
import "./watch-sync.css";

const syncKey = (userId: string) => ["watch-sync", userId] as const;

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
const hostOf = (url: string) => {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
};

/**
 * Open the approval page in the tab that the click created. A link inside that
 * tab keeps this server's address out of the referrer.
 */
function openApproval(tab: Window, url: string) {
  if (tab.closed) return;
  const link = tab.document.createElement("a");
  link.href = url;
  link.rel = "noreferrer";
  tab.document.body.append(link);
  link.click();
}

/** One line of what changed, then one line of what was left alone. */
function summaryLines(provider: string, summary: WatchSyncSummary): [string, string | null] {
  const changed = [
    summary.imported > 0 ? `${plural(summary.imported, "title")} marked watched here` : null,
    summary.exported > 0 ? `${plural(summary.exported, "title")} added to ${provider}` : null,
    summary.inSync > 0 ? `${summary.inSync.toLocaleString()} already matched` : null,
  ].filter(Boolean);
  const left = [
    summary.keptUnwatched > 0 ? `${summary.keptUnwatched.toLocaleString()} kept unwatched` : null,
    summary.skipped > 0 ? `${plural(summary.skipped, "title")} without metadata IDs skipped` : null,
    summary.notFound > 0 ? `${summary.notFound.toLocaleString()} not found on ${provider}` : null,
    summary.notInLibrary > 0 ? `${summary.notInLibrary.toLocaleString()} not in your libraries` : null,
    summary.failed > 0 ? `${summary.failed.toLocaleString()} failed` : null,
  ].filter(Boolean);
  return [changed.length > 0 ? changed.join(" · ") : "No changes", left.length > 0 ? left.join(" · ") : null];
}

function statusText(provider: WatchSyncProvider, isAdmin: boolean): string {
  const linked = provider.account ? `Linked as ${provider.account}` : "Linked";
  if (!provider.configured) {
    if (provider.connected) return `${linked}. Syncing is not available on this server`;
    return isAdmin ? "Not set up on this server" : "Not available on this server";
  }
  if (provider.pairing) return `Waiting for your approval on ${provider.name}`;
  if (provider.needsReconnect) return "Link again to keep syncing";
  if (provider.syncing) return "Syncing";
  if (provider.connected) return linked;
  return "Not linked";
}

function ProviderRow({ userId, provider, isAdmin }: { userId: string; provider: WatchSyncProvider; isAdmin: boolean }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<"link" | "cancel" | "sync" | "unlink" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const linkedHere = useRef(false);
  const cancelledHere = useRef(false);
  const linkButton = useRef<HTMLButtonElement>(null);
  const approvalLink = useRef<HTMLAnchorElement>(null);
  const apply = (status: WatchSyncStatus) => qc.setQueryData(syncKey(userId), status);

  const run = async (action: NonNullable<typeof busy>, request: () => Promise<WatchSyncStatus>) => {
    setBusy(action);
    setNotice(null);
    try {
      const status = await request();
      apply(status);
      return status;
    } catch (error) {
      setNotice((error as Error).message);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const link = async () => {
    // Browsers allow a new tab only during the click, before the code exists.
    const tab = window.open("", "_blank");
    if (tab) {
      tab.opener = null;
      tab.document.title = `Opening ${provider.name}`;
    }
    setCopied(null);
    linkedHere.current = true;
    const status = await run("link", () => watchSyncApi.pair(provider.id));
    const url = status?.providers.find((item) => item.id === provider.id)?.pairing?.verificationUrlComplete;
    // Without a prefilled link the viewer needs the code first, so keep this page in view.
    if (tab && url) openApproval(tab, url);
    else tab?.close();
  };

  const canCopy = typeof navigator.clipboard?.writeText === "function";
  const copyCode = (code: string) => {
    if (canCopy) void navigator.clipboard.writeText(code).then(() => setCopied("yes"), () => setCopied("failed"));
  };

  // While a code is shown, ask the server at the provider's interval, and once when the
  // viewer comes back to this tab. The server never asks the provider faster.
  const pairing = provider.pairing;
  useEffect(() => {
    if (!pairing) {
      if (cancelledHere.current) linkButton.current?.focus();
      cancelledHere.current = false;
      return;
    }
    let stopped = false;
    let checking = false;
    const check = () => {
      if (checking) return;
      checking = true;
      void watchSyncApi.check(provider.id).then((result) => {
        if (stopped) return;
        apply(result);
        setNotice(result.state === "expired" ? "The code expired. Link your account again to get a new code"
          : result.state === "denied" ? `The request was declined on ${provider.name}` : null);
      }).catch((error: Error) => {
        if (stopped) return;
        setNotice(error.message);
        // The server ends a request that cannot succeed. Show what it still has.
        void qc.invalidateQueries({ queryKey: syncKey(userId) });
      }).finally(() => { checking = false; });
    };
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    const timer = window.setInterval(check, Math.max(2, pairing.intervalSeconds) * 1000);
    document.addEventListener("visibilitychange", onVisible);
    // The Link account button is gone now. Move on to the next step for keyboard use.
    if (linkedHere.current) approvalLink.current?.focus();
    linkedHere.current = false;
    cancelledHere.current = false;
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.id, pairing?.userCode, pairing?.intervalSeconds]);

  const hintId = `watch-sync-${provider.id}-status`;
  const last = provider.lastSync;
  useEffect(() => {
    if (!last?.imported) return;
    for (const key of ["library", "resume", "watch-history"]) void qc.invalidateQueries({ queryKey: [key] });
  }, [qc, last?.finishedAt, last?.imported]);
  const [changed, left] = last ? summaryLines(provider.name, last) : [null, null];
  const envName = `TANTALAR_SECRET_${provider.id.toUpperCase()}_CLIENT_ID`;

  // Unlink is quiet beside another action, and a normal button when it is the only one.
  const unlink = (
    <Button {...(provider.configured ? { variant: "subtle", color: "gray" } : { variant: "default" })} disabled={provider.syncing} loading={busy === "unlink"} aria-label={`Unlink ${provider.name}`} onClick={() => void run("unlink", () => watchSyncApi.disconnect(provider.id))}>
      Unlink
    </Button>
  );

  return (
    <div className="tantalar-watch-sync__provider" data-testid={`watch-sync-${provider.id}`}>
      <div className="tantalar-profile-row">
        <span className="tantalar-profile-row__copy">
          <Text component="span" size="sm" fw={600}>{provider.name}</Text>
          <Text component="span" size="xs" id={hintId} className="tantalar-profile-row__hint" data-tone={provider.needsReconnect ? "danger" : undefined}>
            {statusText(provider, isAdmin)}
          </Text>
        </span>
        {!provider.pairing && (provider.configured || provider.connected) ? (
          <span className="tantalar-watch-sync__actions">
            {!provider.configured ? unlink : provider.connected && !provider.needsReconnect ? (
              <>
                {unlink}
                <Button variant="default" loading={busy === "sync" || provider.syncing} aria-describedby={hintId} onClick={() => void run("sync", () => watchSyncApi.sync(provider.id))}>
                  Sync now
                </Button>
              </>
            ) : (
              <>
                {provider.connected ? unlink : null}
                <Button ref={linkButton} variant="default" loading={busy === "link"} aria-label={`${provider.connected ? "Link again" : "Link account"}: ${provider.name}`} aria-describedby={hintId} onClick={() => void link()}>
                  {provider.connected ? "Link again" : "Link account"}
                </Button>
              </>
            )}
          </span>
        ) : null}
      </div>

      {provider.pairing ? (
        <div className="tantalar-watch-sync__pairing" aria-live="polite">
          <Text component="p" size="sm" className="tantalar-watch-sync__line">
            {provider.pairing.verificationUrlComplete
              ? `Approve Tantalar on ${provider.name}. The page must show this code`
              : `Enter this code at ${hostOf(provider.pairing.verificationUrl)} and approve Tantalar`}
          </Text>
          <span className="tantalar-watch-sync__code" aria-label={`Code ${provider.pairing.userCode.split("").join(" ")}`}>
            {provider.pairing.userCode.split("").map((character, index) => (
              <kbd key={index} className="tantalar-watch-sync__key" data-separator={character === "-" || undefined}>{character}</kbd>
            ))}
          </span>
          <span className="tantalar-watch-sync__pairing-meta">
            <Button
              component="a" ref={approvalLink} target="_blank" rel="noopener noreferrer"
              href={provider.pairing.verificationUrlComplete ?? provider.pairing.verificationUrl}
              rightSection={<IconArrowUpRight width={12} height={12} fill="currentColor" aria-hidden="true" />}
              onClick={provider.pairing.verificationUrlComplete ? undefined : () => copyCode(provider.pairing!.userCode)}
            >
              {provider.pairing.verificationUrlComplete || !canCopy ? `Open ${provider.name}` : `Copy code and open ${provider.name}`}
            </Button>
            <Button variant="subtle" color="gray" loading={busy === "cancel"} aria-label={`Cancel linking ${provider.name}`} onClick={() => { cancelledHere.current = true; void run("cancel", () => watchSyncApi.cancel(provider.id)); }}>
              Cancel
            </Button>
            <Text component="span" size="xs" className="tantalar-profile-row__hint">
              {copied === "yes" ? "Code copied. " : copied === "failed" ? "Could not copy the code. Type it instead. " : null}
              Expires {new Date(provider.pairing.expiresAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
            </Text>
          </span>
        </div>
      ) : null}

      {last && provider.connected ? (
        <div className="tantalar-watch-sync__summary" role="status">
          <Text component="p" size="xs" className="tantalar-profile-row__hint">
            Last sync {new Date(last.finishedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}: {changed}
          </Text>
          {left ? <Text component="p" size="xs" className="tantalar-profile-row__hint">{left}</Text> : null}
          {last.message ? <Text component="p" size="xs" className="tantalar-watch-sync__error">{last.message}</Text> : null}
        </div>
      ) : null}

      {!provider.configured && isAdmin ? (
        <Text component="p" size="xs" className="tantalar-profile-row__hint tantalar-watch-sync__setup">
          One {provider.name} application serves every account. Set its client ID as <code>{envName}</code> and restart
          Tantalar. The <a href="https://docs.tantalar.app/use/watch-history/" target="_blank" rel="noopener noreferrer">watch history guide</a> lists the steps.
        </Text>
      ) : null}

      {notice ? <Text component="p" size="xs" role="alert" className="tantalar-watch-sync__error">{notice}</Text> : null}
    </div>
  );
}

/** The Watch history panel of the Media profile page. */
export function WatchSyncSection({ userId, isAdmin }: { userId: string; isAdmin: boolean }) {
  const status = useQuery({
    queryKey: syncKey(userId),
    queryFn: watchSyncApi.status,
    refetchInterval: (query) => query.state.data?.providers.some((provider) => provider.syncing) ? 2_000 : false,
  });
  if (status.isPending) return <Text size="sm" className="tantalar-profile-row__hint">Loading connections</Text>;
  if (status.isError) {
    return (
      <div className="tantalar-profile-row">
        <Text size="sm" role="alert">Could not load your connections</Text>
        <Button variant="default" onClick={() => void status.refetch()}>Try again</Button>
      </div>
    );
  }
  return (
    <div className="tantalar-watch-sync">
      {status.data.providers.map((provider) => <ProviderRow key={userId + ":" + provider.id} userId={userId} provider={provider} isAdmin={isAdmin} />)}
      <Disclosure label="What Tantalar shares" className="tantalar-watch-sync__shared">
        <ul>
          <li>Sent: movies and episodes you finish, with their TMDB, IMDb or TVDB ID and the time you finished them</li>
          <li>Received: completions that match titles in your libraries. They are marked watched here</li>
          <li>Never sent: files, playback progress, ratings, other accounts and titles without metadata IDs</li>
          <li>Never removed: your history on the service. A title you mark unwatched here stays unwatched here</li>
          <li>Sync runs only when you press Sync now</li>
        </ul>
        <p>Tantalar uses Trakt but is not endorsed or certified by Trakt</p>
      </Disclosure>
    </div>
  );
}
