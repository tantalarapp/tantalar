/**
 * AirPlay receiver grants. An AirPlay receiver (for example an Apple TV)
 * fetches media itself and has no browser cookie. A signed-in Safari session
 * can ask for one grant per playback session. The grant is an unguessable
 * token in the receiver URL path. It names one playback session, one viewer,
 * one file, one mode and the browser sign-in that asked for it. The server
 * keeps only a hash of the token, and each use re-checks the sign-in, the
 * live session state and the viewer's access before any byte is sent.
 */
import { createHash, randomBytes } from "node:crypto";

/** Request header with which an eligible Safari page asks for a receiver URL. */
export const AIRPLAY_REQUEST_HEADER = "x-tantalar-airplay";
/** A grant ends after this long without a receiver request or player heartbeat. */
export const AIRPLAY_GRANT_IDLE_MS = 30 * 60_000;
/** No grant lives longer than this, in use or not. */
export const AIRPLAY_GRANT_MAX_MS = 12 * 60 * 60_000;
/** The most grants kept at one time. The oldest goes first. */
export const AIRPLAY_GRANT_LIMIT = 512;

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface AirPlayGrant {
  readonly sessionId: string;
  readonly userId: string;
  readonly fileId: string;
  readonly mode: "direct" | "hls";
  /** Opaque key of the browser sign-in that asked for the grant. */
  readonly authSession: string;
}

interface Entry extends AirPlayGrant {
  readonly issuedAt: number;
  usedAt: number;
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export class AirPlayGrants {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Issue a grant and return its token. Only the token's hash is stored. */
  issue(grant: AirPlayGrant): string {
    const now = this.now();
    for (const [key, entry] of this.entries) if (this.expired(entry, now)) this.entries.delete(key);
    while (this.entries.size >= AIRPLAY_GRANT_LIMIT) this.entries.delete(this.entries.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    const { sessionId, userId, fileId, mode, authSession } = grant;
    this.entries.set(digest(token), { sessionId, userId, fileId, mode, authSession, issuedAt: now, usedAt: now });
    return token;
  }

  /** Look up the grant without renewing it. The caller must first authorize the request. */
  resolve(token: string): AirPlayGrant | null {
    if (!TOKEN_RE.test(token)) return null;
    const key = digest(token);
    const entry = this.entries.get(key);
    if (!entry) return null;
    const now = this.now();
    if (this.expired(entry, now)) {
      this.entries.delete(key);
      return null;
    }
    const { sessionId, userId, fileId, mode, authSession } = entry;
    return { sessionId, userId, fileId, mode, authSession };
  }

  /** A viewer can start AirPlay late in a movie. Never revive an expired grant. */
  touch(sessionId: string, authSession: string): void {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && entry.authSession === authSession && !this.expired(entry, now)) {
        entry.usedAt = now;
      }
    }
  }

  revokeSession(sessionId: string): void {
    for (const [key, entry] of this.entries) if (entry.sessionId === sessionId) this.entries.delete(key);
  }

  private expired(entry: Entry, now: number): boolean {
    return now - entry.usedAt > AIRPLAY_GRANT_IDLE_MS || now - entry.issuedAt > AIRPLAY_GRANT_MAX_MS;
  }
}
