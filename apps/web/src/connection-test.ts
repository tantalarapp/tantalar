/** Plain text for a failed connection test. The service text is only read here, never shown. */
import { formatUpcomingTime } from "./date";

type TestFailure = { readonly code?: unknown; readonly status?: unknown; readonly message?: unknown; readonly detail?: unknown; readonly error?: unknown };

/** Failures of the request to Tantalar itself. No provider answered in these cases. */
function requestFailure({ code, status }: TestFailure): string | null {
  if (code === "network") return "Could not reach Tantalar. Check that it is running, then test again.";
  if (status === 401 || status === 403) return "Your session ended. Reload the page and sign in, then test again.";
  return null;
}

const text = (failure: TestFailure) => [failure.message, failure.error, failure.detail].filter(value => typeof value === "string").join(" ");

const USENET_FAILURES: ReadonlyArray<readonly [RegExp, string]> = [
  [/unexpected reply/i, "Tantalar got an unexpected reply. Test again."],
  [/temporary test password/i, "The temporary test password could not be removed. Check the server secret store."],
  [/secret store is unavailable/i, "The server secret store is unavailable. Check the Tantalar server, then test again."],
  [/save the server to remove its password/i, "Save the server to remove its password."],
  [/kill switch/i, "The VPN is not connected, so no test was sent. Check the VPN in Acquisition, then test again."],
  [/connection limit/i, "The account is at its connection limit. Close other apps that use it, or lower Connections, then test again."],
  [/download limit/i, "The account reached its download limit. Check it with your provider."],
  [/account inactive/i, "The account is not active. Check it with your provider."],
  [/secret environment/i, "The password environment variable is not set on the server, or its value is not valid. Correct it, then test again."],
  [/one password source/i, "Choose one password option, then test again."],
  [/password is not configured|password or deployment secret/i, "This server has no password. Enter one, then test again."],
  [/authentication/i, "The server did not accept the sign-in. Check the username and password."],
  [/certificate/i, "The server certificate is not valid for this host. Check the host name."],
  [/timed out/i, "The server did not answer in time. Check the host and TLS port, then test again."],
  [/TLS connection failed/i, "Could not open a secure connection. Check the host and TLS port. The port is usually 563."],
  [/rejected the connection/i, "The server refused the connection. Check your account with the provider, or test again later."],
];

export function usenetTestFailure(error: unknown): string {
  const failure = (error ?? {}) as TestFailure;
  if (failure.code === "timeout") return "The test took too long. Check the host and TLS port, then test again.";
  const raw = text(failure);
  return requestFailure(failure)
    ?? USENET_FAILURES.find(([pattern]) => pattern.test(raw))?.[1]
    ?? "Could not connect. Check the host, TLS port and sign-in details, then test again.";
}

/** A refused test of settings that are not saved. No request left Tantalar. */
function draftProblem(raw: string): string {
  if (/different server/i.test(raw)) return "Enter the API key to test this address. Tantalar sends the saved key only to the saved server.";
  if (/user name and password/i.test(raw)) return "Remove the user name and password from the address, then test again.";
  if (/site file/i.test(raw)) return "Tantalar cannot use this site file. Choose another file, then test again.";
  return "Check the address. It must start with http:// or https://.";
}

/** `draft` is a test of settings that are not saved. */
export function indexerTestFailure(name: string, error: unknown, draft = false): string {
  const failure = (error ?? {}) as TestFailure;
  const raw = text(failure);
  const own = requestFailure(failure);
  if (own) return own;
  if (draft && failure.status === 400) return draftProblem(raw);
  if (failure.code === "timeout") return draft ? "The test took too long. Test again later." : `The test of ${name} took too long. Test it again later.`;
  if (failure.status === 404 || /changed or was removed|indexer was removed/i.test(raw)) return `${name} changed or was removed during the test. Reload the page, then test again.`;
  const time = formatUpcomingTime(/until (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(raw)?.[1]);
  if (/between requests/i.test(raw)) return `Tantalar waits between requests to ${name}, so no test was sent. Test again ${time ? `after ${time}` : "later"}.`;
  // A pause comes from the request limit. The address and the API key can still be correct.
  if (failure.code === "rate_limited" || /request limit|download limit|rate limit|paused until/i.test(raw)) {
    if (draft && !time) return `${name} reached its request limit. Test again later.`;
    return `${name} reached its request limit. Tantalar paused it${time ? ` until ${time}` : ""}, and it starts again automatically. Test again after the pause.`;
  }
  if (failure.code === "auth_failed") return `${name} did not accept the API key. ${draft ? "Correct" : "Save"} the ${draft ? "" : "correct "}key, then test again.`;
  if (/browser check/i.test(raw)) return `${name} asks for a browser check that Tantalar cannot pass. Use another indexer.`;
  if (failure.code === "parse_error") {
    return /site/i.test(raw)
      ? `${name} answered, but its site file does not match the site. Get a newer site file.`
      : `${name} answered, but not as an indexer. Check its address, then test again.`;
  }
  if (/HTTP 404/.test(raw)) return `${name} answered, but there is no indexer at this address (HTTP 404). Check the address, then test again.`;
  if (/HTTP 5\d\d/.test(raw)) return `${name} has a problem at its end. Test again later.`;
  const refused = /HTTP ([1-4]\d\d)/.exec(raw)?.[1];
  if (refused) return `${name} answered with an error (HTTP ${refused}). Check its address, then test again.`;
  return `${name} did not respond. Check its address, then test again.`;
}
