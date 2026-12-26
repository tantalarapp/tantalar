# Watch history sync with Trakt and Simkl

Each Tantalar account can link its own Trakt or Simkl account on
**Your account → Watch history** in Control or Media. Sync is off until the viewer links an
account. A sync runs only when the viewer selects **Sync now**.

## Link an account

1. Select **Link account** beside the service. Its approval page opens in a new
   tab with the code filled in. If the browser blocks the tab, select **Open
   Trakt** or **Open Simkl**.
2. Sign in on the service, check that it shows the same code, and approve
   Tantalar. If the page asks for a code, enter the one that Tantalar shows.
3. Return to Tantalar. The account page shows the linked account within seconds.

**Unlink** removes the account's tokens from the server.

## What a sync does

| Direction | What moves | Rule |
| --- | --- | --- |
| Tantalar to the service | Movies and episodes the viewer finished, with the completion time | Sent only when the service has no completion for that title, so repeat syncs add no duplicate plays |
| Service to Tantalar | Completions that match a title in a library the viewer can see | Marked watched in Tantalar for that viewer only |
| Not sent | Files, paths, playback progress, ratings, other accounts | Never |
| Not removed | Remote history | Tantalar never deletes history on the service |

- Matching uses only TMDB, IMDb and TVDB IDs from TMDB or TVDB metadata. Titles
  without these IDs (for example imported files without metadata) are skipped.
- A title that the viewer marked unwatched in Tantalar stays unwatched when the
  service's last completion is at or before that time. A later completion on the
  service imports.
- A movie counts once for all its versions. An episode counts by show, season and
  episode number. A file that holds several episodes is marked watched only when
  the service has all of them.
- Simkl anime episodes can use Simkl's own numbering. They prevent duplicate
  uploads, but they do not import.
- The result shows how many titles changed, were skipped or failed. A failed step
  keeps the results of the steps before it.

## Server setup

Viewers never register anything, enter an ID or restart Tantalar. They select
**Link account**. One application on each service serves every account of a
server. Tantalar takes its client ID from the first of these sources:

1. The operator's environment variables in the table below
2. The public client ID that the Tantalar release contains

This release contains no client IDs yet, because the project has not registered
its applications. Until it does, the operator sets the variables once for the
whole server. [Set an environment variable](https://docs.tantalar.app/install/manage/#set-an-environment-variable)
on the website shows how.

| Variable | Required | Value |
| --- | --- | --- |
| `TANTALAR_SECRET_TRAKT_CLIENT_ID` | For Trakt | Trakt application Client ID |
| `TANTALAR_SECRET_TRAKT_CLIENT_SECRET` | No | Trakt application Client Secret. Trakt marks it as deprecated and optional |
| `TANTALAR_SECRET_SIMKL_CLIENT_ID` | For Simkl | Simkl application client ID (AUTH V2) |
| `TANTALAR_SECRET_SIMKL_CLIENT_SECRET` | Only for a Simkl "Server apps & services" application | Simkl client secret |

Restart Tantalar after you change these variables. Without a client ID, a service
shows **Not available on this server** to viewers and **Not set up on this
server** to administrators. An account that was linked before can still unlink.

A client secret stays in the operator's environment. A release never contains
one, and Tantalar never sends an operator's secret with the client ID of the
release.

If the client ID of a server changes, each viewer sees **Link again**. The
service issues tokens for one application only.

### Trakt

1. Sign in at <https://developer.trakt.tv/apps> and connect a verified GitHub
   account. Trakt requires one for every application.
2. Create a new application. Use the Redirect URI `urn:ietf:wg:oauth:2.0:oob`.
   Tantalar uses the device flow and sends this URI when it renews a token.
3. Copy the **Client ID** into `TANTALAR_SECRET_TRAKT_CLIENT_ID`.

A new Trakt application is a Development application. Its owner and up to 16
invited people can sign in. Request Production access for a larger server.
Trakt deletes an application after 30 days without use.

Trakt access tokens last 7 days. Tantalar renews a token before a sync when it
expires within one day, and stores the new single-use refresh token at once.

### Simkl

1. Sign in at <https://simkl.com> and open <https://simkl.com/settings/developer/>.
2. Create an application for **AUTH V2**. Choose **TV, devices & command line**,
   which needs no client secret. An AUTH V1 application cannot use the device flow.
3. Copy the client ID into `TANTALAR_SECRET_SIMKL_CLIENT_ID`.

Tantalar asks for the `media:read media:write` scopes. Write access is needed to
add completions to Simkl. A viewer who allowed read access only sees a request to
link again.

## Docker example

```yaml
services:
  tantalar:
    environment:
      TANTALAR_SECRET_TRAKT_CLIENT_ID: ${TRAKT_CLIENT_ID}
      TANTALAR_SECRET_SIMKL_CLIENT_ID: ${SIMKL_CLIENT_ID}
```

Keep the values in an `.env` file or a secret manager, not in the compose file.

## Security

- Only a signed-in account can link, sync or unlink, and only for itself.
  API keys and requests that name another viewer are refused.
- The server runs the device flow. The browser sees only the short user code and
  the service's approval page. The device code and the tokens stay on the server.
- Tokens are stored per account in the server secret file (`.secrets.json`,
  mode `0600`) in the runtime data directory. Unlink deletes the local tokens.
  Tantalar also asks the service to revoke access. That request can fail, and it
  cannot work after the server's client ID was removed or changed. In those cases, or if
  you link again, remove the old grant in the list of connected applications on the service.
- The browser opens an approval page only on the service's own HTTPS domain.
- Events in the event log (`dev.tantalar.event.watch-sync.connected`,
  `.disconnected` and `.synced`) hold the provider and counts only.

## Client IDs in a release

This section is for Tantalar maintainers. A client ID in the release makes **Link
account** work on every server without setup.

1. Register one application for Tantalar on each service. For Trakt, request
   Production access. For Simkl, choose **TV, devices & command line** and request
   verification.
2. Add the two public client IDs to `RELEASE_CLIENT_IDS` in
   `apps/server/src/watch-sync/providers.ts`. Never add a client secret.
3. Update **Server setup** in this guide.

Simkl documents its client ID as public and safe to commit. Both services count
signed-in requests for each user, so servers that share a client ID do not share
an allowance. Simkl can suspend a client ID after sustained overuse.

Tantalar uses Trakt but is not endorsed or certified by Trakt.

## Limits

- Imported completions keep the service's date. If the service omits the date, Tantalar uses the sync time. A newer local resume point stays available.
- Sync reads the viewer's full history on the service each time. Simkl asks apps
  not to do this on a timer, so Tantalar has no scheduled sync.
- Trakt history is read in pages of 250 items, up to 100,000 items per type.
