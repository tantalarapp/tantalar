/**
 * Auth (ADR-0011): Argon2id hashes; opaque server-side session tokens in
 * Secure HttpOnly SameSite=Lax cookies; CSRF double-submit; scoped API keys
 * stored SHA-256-hashed.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import argon2 from "argon2";
import { uuidv7 } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";

export const API_KEY_PREFIX = "tantalar_";
export const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;
export const DEFAULT_REMEMBER_ME_TTL_SECONDS = 60 * 60 * 24 * 30;
export type Role = "admin" | "viewer";

export interface SessionInfo {
  userId: string;
  role: Role;
  csrfToken: string;
  expiresAt: string;
}

export interface NewSession {
  token: string;
  csrfToken: string;
  expiresAt: Date;
  ttlSeconds: number;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  scopes: string[];
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class AuthService {
  readonly #db: Kysely<Db>;
  readonly #sessionTtlSeconds: number;
  readonly #rememberMeTtlSeconds: number;

  constructor(
    db: Kysely<Db>,
    sessionTtlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    rememberMeTtlSeconds = Math.max(sessionTtlSeconds, DEFAULT_REMEMBER_ME_TTL_SECONDS),
  ) {
    this.#db = db;
    this.#sessionTtlSeconds = sessionTtlSeconds;
    this.#rememberMeTtlSeconds = rememberMeTtlSeconds;
  }

  /** Use the same account write lock as bootstrap. Two requests must not claim
   * different spellings of the same name between the check and the write. */
  async #usernameTaken(trx: Kysely<Db>, username: string, exceptId?: string): Promise<boolean> {
    await trx.updateTable("bootstrap_lock").set({ touchedAt: new Date().toISOString() }).where("id", "=", "global").execute();
    // Remote sign-in groups trimmed, lower-case names. SQLite lower() is ASCII-only.
    const key = (name: string) => name.trim().toLowerCase().normalize("NFKC");
    const requested = key(username);
    const users = await trx.selectFrom("users").select(["id", "username"]).execute();
    return users.some(user => user.id !== exceptId && key(user.username) === requested);
  }

  async createUser(username: string, password: string, role: Role): Promise<string> {
    if (password.length < 8) throw new Error("password must be at least 8 characters");
    const id = uuidv7();
    const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
    await this.#db.transaction().execute(async trx => {
      if (await this.#usernameTaken(trx, username)) throw Object.assign(new Error("That username is already in use."), { statusCode: 409 });
      await trx.insertInto("users")
        .values({ id, username, passwordHash, role, active: 1, createdAt: new Date().toISOString() })
        .execute();
    });
    return id;
  }

  /**
   * Secure one-time bootstrap. The "no users yet" check and
   * the insert run inside one database transaction, so concurrent bootstrap
   * requests serialize at the database level: exactly one initial
   * administrator can ever be created. Later calls fail closed with a
   * product-facing message — they never overwrite or add accounts.
   */
  async createInitialAdmin(
    username: string,
    password: string,
  ): Promise<{ ok: true; userId: string } | { ok: false; reason: "closed" | "invalid" }> {
    if (password.length < 8 || username.trim().length === 0) return { ok: false, reason: "invalid" };
    try {
      return await this.#db
        .transaction()
        .execute(async (trx) => {
          // Updating one singleton row acquires a database write lock before
          // the users-table check. This serializes different usernames on
          // both SQLite and PostgreSQL without storing bootstrap state here.
          await trx
            .updateTable("bootstrap_lock")
            .set({ touchedAt: new Date().toISOString() })
            .where("id", "=", "global")
            .execute();
          const [existing] = await trx.selectFrom("users").select("id").limit(1).execute();
          if (existing) return { ok: false as const, reason: "closed" as const };
          const id = uuidv7();
          const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
          await trx
            .insertInto("users")
            .values({ id, username, passwordHash, role: "admin", active: 1, createdAt: new Date().toISOString() })
            .execute();
          return { ok: true as const, userId: id };
        });
    } catch (err) {
      // A UNIQUE violation on username means the admin exists already.
      const msg = String((err as Error).message ?? "");
      if (/UNIQUE/i.test(msg)) return { ok: false, reason: "closed" };
      throw err;
    }
  }

  /** Public first-run probe. Bootstrap state derives only from the users table. */
  async isBootstrapRequired(): Promise<boolean> {
    const [existing] = await this.#db.selectFrom("users").select("id").limit(1).execute();
    return !existing;
  }

  async verifyPassword(username: string, password: string): Promise<{ userId: string; role: Role } | null> {
    const verified = await this.verifyPasswordWithHash(username, password);
    return verified ? { userId: verified.userId, role: verified.role } : null;
  }

  /**
   * Verify a username and password and return the verified password hash so
   * callers creating long-lived tokens can re-check it inside their write
   * transaction against concurrent password resets.
   */
  async verifyPasswordWithHash(
    username: string,
    password: string,
  ): Promise<{ userId: string; username: string; role: Role; passwordHash: string } | null> {
    if (username.includes("\0")) return null;
    const [user] = await this.#db
      .selectFrom("users")
      .selectAll()
      .where("username", "=", username)
      .execute();
    if (!user) return null;
    // Deactivated accounts fail closed.
    if (user.active === 0) return null;
    const ok = await argon2.verify(user.passwordHash, password);
    return ok ? { userId: user.id, username: user.username, role: user.role as Role, passwordHash: user.passwordHash } : null;
  }

  /** Create an opaque session. Only the SHA-256 of the token is persisted. */
  async createSession(
    userId: string,
    options?: { rememberMe?: boolean },
  ): Promise<NewSession> {
    return this.#insertSession(this.#db, userId, options);
  }

  /**
   * Create a session for a verified password. Locks the user row and proves
   * that the username, hash and active flag still match, so an in-flight sign-in
   * cannot outlive a concurrent rename, password change, reset or deactivation. Same
   * guard as DeviceTokenService.authenticateByName. Null when they changed.
   */
  async createVerifiedSession(
    verified: { userId: string; username: string; passwordHash: string },
    options?: { rememberMe?: boolean },
  ): Promise<NewSession | null> {
    return this.#db.transaction().execute(async (trx) => {
      const guard = await trx
        .updateTable("users")
        .set({ active: 1 })
        .where("id", "=", verified.userId)
        .where("username", "=", verified.username)
        .where("active", "=", 1)
        .where("passwordHash", "=", verified.passwordHash)
        .executeTakeFirst();
      if (Number(guard?.numUpdatedRows ?? 0n) !== 1) return null;
      return this.#insertSession(trx, verified.userId, options);
    });
  }

  async #insertSession(db: Kysely<Db>, userId: string, options?: { rememberMe?: boolean }): Promise<NewSession> {
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const now = new Date();
    const ttlSeconds = options?.rememberMe ? this.#rememberMeTtlSeconds : this.#sessionTtlSeconds;
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    await db
      .insertInto("sessions")
      .values({
        tokenHash: sha256(token),
        userId,
        csrfToken,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      })
      .execute();
    return { token, csrfToken, expiresAt, ttlSeconds };
  }

  async getSession(token: string): Promise<SessionInfo | null> {
    const [row] = await this.#db
      .selectFrom("sessions")
      .innerJoin("users", "users.id", "sessions.userId")
      .select(["sessions.csrfToken", "sessions.expiresAt", "sessions.userId", "users.role", "users.active"])
      .where("tokenHash", "=", sha256(token))
      .execute();
    if (!row) return null;
    if (row.active === 0) {
      // A deactivated user's sessions die immediately.
      await this.destroySession(token);
      return null;
    }
    if (new Date(row.expiresAt).getTime() < Date.now()) {
      await this.destroySession(token);
      return null;
    }
    return {
      userId: row.userId,
      role: row.role as Role,
      csrfToken: row.csrfToken,
      expiresAt: row.expiresAt,
    };
  }

  /** Opaque in-memory key of a sign-in session. It is the stored token hash, never the token. */
  static sessionKey(token: string): string {
    return sha256(token);
  }

  /** The live sign-in session for a key from sessionKey, or null when it ended, expired or its user is inactive. */
  async sessionByKey(key: string): Promise<{ userId: string; role: Role } | null> {
    const [row] = await this.#db
      .selectFrom("sessions")
      .innerJoin("users", "users.id", "sessions.userId")
      .select(["sessions.expiresAt", "sessions.userId", "users.role", "users.active"])
      .where("tokenHash", "=", key)
      .execute();
    if (!row || row.active === 0 || new Date(row.expiresAt).getTime() < Date.now()) return null;
    return { userId: row.userId, role: row.role as Role };
  }

  async destroySession(token: string): Promise<void> {
    await this.#db.deleteFrom("sessions").where("tokenHash", "=", sha256(token)).execute();
  }

  /**
   * Create a scoped API key. Returns the plaintext once; only the SHA-256
   * hash and scope list are stored. Optional expiry.
   */
  async createApiKey(name: string, scopes: string[], expiresAt?: string | null): Promise<{ id: string; key: string }> {
    const key = `${API_KEY_PREFIX}${randomBytes(24).toString("base64url")}`;
    const id = uuidv7();
    await this.#db
      .insertInto("api_keys")
      .values({
        id,
        name,
        keyHash: sha256(key),
        scopes: JSON.stringify(scopes),
        createdAt: new Date().toISOString(),
        revokedAt: null,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
      })
      .execute();
    return { id, key };
  }

  async verifyApiKey(
    key: string,
    requiredScope?: string,
  ): Promise<ApiKeyRecord | null> {
    if (!key.startsWith(API_KEY_PREFIX)) return null;
    const [row] = await this.#db
      .selectFrom("api_keys")
      .selectAll()
      .where("keyHash", "=", sha256(key))
      .execute();
    if (!row || row.revokedAt !== null) return null;
    // Expired keys fail closed.
    if (row.expiresAt !== null && row.expiresAt !== undefined && new Date(row.expiresAt).getTime() < Date.now()) {
      return null;
    }
    let scopes: string[];
    try {
      scopes = JSON.parse(row.scopes) as string[];
    } catch {
      return null;
    }
    if (requiredScope && !scopes.includes(requiredScope)) return null;
    return { id: row.id, name: row.name, scopes };
  }

  /**
   * Look up an active, unrevoked, unexpired API key by ID. Used by core
   * capability bridges to re-verify scopes without passing raw secrets.
   */
  async getApiKeyById(
    id: string,
    requiredScope?: string,
  ): Promise<ApiKeyRecord | null> {
    if (!id) return null;
    const [row] = await this.#db
      .selectFrom("api_keys")
      .selectAll()
      .where("id", "=", id)
      .execute();
    if (!row || row.revokedAt !== null) return null;
    if (row.expiresAt !== null && row.expiresAt !== undefined && new Date(row.expiresAt).getTime() < Date.now()) {
      return null;
    }
    let scopes: string[];
    try {
      scopes = JSON.parse(row.scopes) as string[];
    } catch {
      return null;
    }
    if (requiredScope && !scopes.includes(requiredScope)) return null;
    return { id: row.id, name: row.name, scopes };
  }

  /** False when no active key has this ID. */
  async revokeApiKey(id: string): Promise<boolean> {
    const result = await this.#db
      .updateTable("api_keys")
      .set({ revokedAt: new Date().toISOString() })
      .where("id", "=", id)
      .where("revokedAt", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  // ---- User management -------------------------------------------------

  /** Rename the signed-in user and keep sessions and device tokens tied to their ID. */
  async changeUsername(
    own: { userId: string; username: string; token: string },
    username: string,
    ip: string,
  ): Promise<"changed" | "taken" | "conflict"> {
    return this.#db.transaction().execute(async trx => {
      if (await this.#usernameTaken(trx, username, own.userId)) return "taken";
      const now = new Date().toISOString();
      const result = await trx.updateTable("users").set({ username })
        .where("id", "=", own.userId)
        .where("username", "=", own.username)
        .where("active", "=", 1)
        .where("id", "in", trx.selectFrom("sessions").select("userId")
          .where("tokenHash", "=", sha256(own.token)).where("expiresAt", ">", now))
        .executeTakeFirst();
      if (result.numUpdatedRows === 0n) return "conflict";
      await trx.insertInto("audit_log").values({
        id: uuidv7(), actorUserId: own.userId, actorUsername: own.username,
        action: "auth.username.changed", targetType: "user", targetId: own.userId,
        detail: JSON.stringify({ username, ip }), occurredAt: now,
      }).execute();
      return "changed";
    });
  }

  /** Count of active administrators — the last-admin safeguard input. */
  async countActiveAdmins(): Promise<number> {
    const [row] = await this.#db
      .selectFrom("users")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("role", "=", "admin")
      .where("active", "=", 1)
      .execute();
    return Number(row?.n ?? 0);
  }

  /** Change a user's role; refuses to demote the last active administrator. */
  async setUserRole(userId: string, role: Role, actor: { userId: string | null }): Promise<void> {
    const [user] = await this.#db.selectFrom("users").selectAll().where("id", "=", userId).execute();
    if (!user) throw new Error("unknown user");
    if (user.role === "admin" && role === "viewer" && user.active === 1) {
      const admins = await this.countActiveAdmins();
      if (admins <= 1) throw new Error("cannot remove the last administrator");
    }
    await this.#db.updateTable("users").set({ role }).where("id", "=", userId).execute();
    if (role === "viewer") {
      // Demotion takes effect on live sessions immediately.
      await this.#db.deleteFrom("sessions").where("userId", "=", userId).execute();
    }
    void actor;
  }

  /** Reset a password to a new value (Argon2id) and revoke every session. */
  async resetPassword(userId: string, newPassword: string): Promise<void> {
    if (newPassword.length < 8) throw new Error("password must be at least 8 characters");
    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
    const nowIso = new Date().toISOString();
    await this.#db.transaction().execute(async (trx) => {
      const result = await trx
        .updateTable("users")
        .set({ passwordHash })
        .where("id", "=", userId)
        .executeTakeFirst();
      if (Number(result?.numUpdatedRows ?? 0n) === 0) throw new Error("unknown user");
      await trx.deleteFrom("sessions").where("userId", "=", userId).execute();
      await this.#revokeDeviceTokens(userId, trx, nowIso);
    });
  }

  /**
   * Change a signed-in account's own password. The caller proves the current
   * password first. The write matches the verified hash, so a concurrent reset
   * or change wins. Every other session and device token ends, as in a reset.
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    keepToken: string,
  ): Promise<"changed" | "wrong-password" | "conflict"> {
    if (newPassword.length < 8) throw new Error("password must be at least 8 characters");
    const user = await this.#db.selectFrom("users").select(["passwordHash", "active"]).where("id", "=", userId).executeTakeFirst();
    if (!user || user.active === 0 || !(await argon2.verify(user.passwordHash, currentPassword))) return "wrong-password";
    const passwordHash = await argon2.hash(newPassword, { type: argon2.argon2id });
    return this.#db.transaction().execute(async (trx) => {
      const result = await trx
        .updateTable("users")
        .set({ passwordHash })
        .where("id", "=", userId)
        .where("active", "=", 1)
        .where("passwordHash", "=", user.passwordHash)
        .executeTakeFirst();
      if (Number(result?.numUpdatedRows ?? 0n) === 0) return "conflict";
      await this.#revokeSessions(userId, trx, keepToken);
      return "changed";
    });
  }

  /**
   * Deactivate or reactivate an account. Deactivation revokes sessions and
   * refuses to deactivate the last active administrator.
   */
  async setUserActive(userId: string, active: boolean): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.#db.transaction().execute(async (trx) => {
      const [user] = await trx.selectFrom("users").selectAll().where("id", "=", userId).execute();
      if (!user) throw new Error("unknown user");
      if (!active && user.role === "admin" && user.active === 1) {
        const [row] = await trx
          .selectFrom("users")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .where("role", "=", "admin")
          .where("active", "=", 1)
          .execute();
        if (Number(row?.n ?? 0) <= 1) throw new Error("cannot deactivate the last administrator");
      }
      await trx
        .updateTable("users")
        .set({ active: active ? 1 : 0 })
        .where("id", "=", userId)
        .execute();
      if (!active) {
        await trx.deleteFrom("sessions").where("userId", "=", userId).execute();
        await this.#revokeDeviceTokens(userId, trx, nowIso);
      }
    });
  }

  /** Revoke a user's sessions without touching the account. `keepToken` spares the caller's own session. */
  async revokeUserSessions(userId: string, keepToken?: string): Promise<number> {
    return this.#db.transaction().execute((trx) => this.#revokeSessions(userId, trx, keepToken));
  }

  async #revokeSessions(userId: string, trx: Kysely<Db>, keepToken?: string): Promise<number> {
    let others = trx.deleteFrom("sessions").where("userId", "=", userId);
    if (keepToken !== undefined) others = others.where("tokenHash", "!=", sha256(keepToken));
    const result = await others.executeTakeFirst();
    await this.#revokeDeviceTokens(userId, trx);
    return Number(result?.numDeletedRows ?? 0n);
  }

  /**
   * Jellyfin device tokens die with the account's sessions.
   * Mirrors DeviceTokenService.revokeAllForUser; kept here so AuthService
   * has no dependency on the Jellyfin module.
   */
  async #revokeDeviceTokens(userId: string, db: Kysely<Db> = this.#db, nowIso = new Date().toISOString()): Promise<number> {
    const result = await db
      .updateTable("device_tokens")
      .set({ revokedAt: nowIso })
      .where("userId", "=", userId)
      .where("revokedAt", "is", null)
      .executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0n);
  }

  /** CSRF double-submit check for cookie-authenticated mutations. */
  static verifyCsrf(cookieToken: string | undefined, headerToken: string | undefined): boolean {
    return (
      cookieToken !== undefined &&
      headerToken !== undefined &&
      safeEqual(cookieToken, headerToken)
    );
  }
}
