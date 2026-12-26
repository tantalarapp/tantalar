/**
 * Device tokens of the Jellyfin and Emby listeners.
 *
 * Each listener has its own service. It issues, accepts, lists and revokes only
 * tokens of its own protocol, so a sign-in on one listener never ends or opens
 * a session on the other.
 *
 * Device tokens are opaque 32-byte random values. Only their SHA-256 hash is
 * stored in `device_tokens`. A new login from the same (user, device)
 * revokes the earlier active token for that device. Tokens die with the
 * account: deactivation, password reset and "revoke sessions" revoke them
 * (see AuthService), and a deactivated user's token fails closed here too.
 *
 * Control session tokens and `tantalar_*` API keys are not device tokens and
 * never resolve here, because they are not in `device_tokens`.
 */
import { createHash, randomBytes } from "node:crypto";
import { uuidv7 } from "@tantalar/contracts";
import type { Kysely } from "kysely";
import type { Db } from "@tantalar/db";
import type { ClientProtocol } from "@tantalar/config";
import type { AuthService, Role } from "../auth.js";
import { MAX_FIELD_LENGTH, MAX_TOKEN_LENGTH } from "./auth-header.js";

/** `last_seen_at` is rewritten at most once per this interval per token. */
export const LAST_SEEN_THROTTLE_MS = 60_000;

export interface DeviceTokenRecord {
  id: string;
  userId: string;
  deviceId: string;
  deviceName: string;
  client: string;
  clientVersion: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface DeviceTokenUser {
  userId: string;
  username: string;
  role: Role;
}

export interface AuthenticateByNameInput {
  username: string;
  password: string;
  client: string;
  deviceName: string;
  deviceId: string;
  clientVersion: string;
}

export interface AuditActor {
  userId: string | null;
  username: string | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Bound and sanitize client-supplied metadata before it is stored. */
function field(value: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const out = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, MAX_FIELD_LENGTH);
  return out.length > 0 ? out : fallback;
}

const RECORD_COLUMNS = [
  "device_tokens.id",
  "device_tokens.userId",
  "device_tokens.deviceId",
  "device_tokens.deviceName",
  "device_tokens.client",
  "device_tokens.clientVersion",
  "device_tokens.createdAt",
  "device_tokens.lastSeenAt",
  "device_tokens.revokedAt",
] as const;

export class DeviceTokenService {
  readonly #db: Kysely<Db>;
  readonly #auth: AuthService;
  readonly #now: () => Date;
  readonly #protocol: ClientProtocol;

  constructor(db: Kysely<Db>, auth: AuthService, opts: { now?: () => Date; protocol?: ClientProtocol } = {}) {
    this.#db = db;
    this.#auth = auth;
    this.#now = opts.now ?? (() => new Date());
    this.#protocol = opts.protocol ?? "jellyfin";
  }

  async #audit(
    actor: AuditActor,
    action: string,
    targetType: string,
    targetId: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.#db
      .insertInto("audit_log")
      .values({
        id: uuidv7(),
        actorUserId: actor.userId,
        actorUsername: actor.username === null ? null : actor.username.replace(/\0/g, "").slice(0, MAX_FIELD_LENGTH),
        action,
        targetType,
        targetId: targetId.replace(/\0/g, "").slice(0, MAX_FIELD_LENGTH),
        detail: JSON.stringify(detail),
        occurredAt: this.#now().toISOString(),
      })
      .execute();
  }

  /**
   * Password login for a client app. On success returns the plaintext
   * token once; only its SHA-256 is stored. Both outcomes are audited
   * without the password or the token.
   */
  async authenticateByName(
    input: AuthenticateByNameInput,
  ): Promise<{ token: string; record: DeviceTokenRecord; user: DeviceTokenUser } | null> {
    const username = typeof input.username === "string" ? input.username : "";
    const safeAuditUsername = username.replace(/\0/g, "").slice(0, MAX_FIELD_LENGTH);
    const password = typeof input.password === "string" ? input.password : "";
    const deviceId = field(input.deviceId, "");
    const client = field(input.client, "Unknown client");
    const deviceName = field(input.deviceName, "Unknown device");
    const clientVersion = field(input.clientVersion, "unknown");
    const auditDevice = { client, deviceName, deviceId, clientVersion };

    const verified =
      username.length > 0 && !username.includes("\0") && password.length > 0 && deviceId.length > 0
        ? await this.#auth.verifyPasswordWithHash(username, password)
        : null;
    if (!verified) {
      await this.#audit(
        { userId: null, username: safeAuditUsername || null },
        `${this.#protocol}.auth.failed`,
        "user",
        safeAuditUsername,
        { ...auditDevice, reason: deviceId.length === 0 ? "missing_device_id" : "invalid_credentials" },
      );
      return null;
    }

    const user: DeviceTokenUser = {
      userId: verified.userId,
      username: verified.username,
      role: verified.role,
    };

    const token = randomBytes(32).toString("base64url");
    const nowIso = this.#now().toISOString();
    const record: DeviceTokenRecord = {
      id: uuidv7(),
      userId: user.userId,
      deviceId,
      deviceName,
      client,
      clientVersion,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      revokedAt: null,
    };
    const replaced = await this.#db.transaction().execute(async (trx) => {
      // Lock the user row and prove the verified password hash and active flag
      // still match so an in-flight login cannot outlive a concurrent resetPassword.
      const guard = await trx
        .updateTable("users")
        .set({ active: 1 })
        .where("id", "=", user.userId)
        .where("active", "=", 1)
        .where("passwordHash", "=", verified.passwordHash)
        .executeTakeFirst();
      if (Number(guard?.numUpdatedRows ?? 0n) !== 1) return null;

      const result = await trx
        .updateTable("device_tokens")
        .set({ revokedAt: nowIso })
        .where("userId", "=", user.userId)
        .where("deviceId", "=", deviceId)
        .where("protocol", "=", this.#protocol)
        .where("revokedAt", "is", null)
        .executeTakeFirst();
      await trx
        .insertInto("device_tokens")
        .values({ ...record, protocol: this.#protocol, tokenHash: sha256(token) })
        .execute();
      return Number(result?.numUpdatedRows ?? 0n);
    });
    if (replaced === null) {
      await this.#audit(
        { userId: user.userId, username: user.username },
        `${this.#protocol}.auth.failed`,
        "user",
        user.username,
        { ...auditDevice, reason: "credentials_changed" },
      );
      return null;
    }

    await this.#audit(
      { userId: user.userId, username: user.username },
      `${this.#protocol}.auth.succeeded`,
      "device_token",
      record.id,
      { ...auditDevice, replacedTokens: replaced },
    );
    return { token, record, user };
  }

  /**
   * Resolve a raw device token to its user. Returns null for unknown,
   * revoked, or deactivated-user tokens. A deactivated user's token is
   * revoked on sight.
   */
  async authenticateToken(
    rawToken: string,
  ): Promise<{ record: DeviceTokenRecord; user: DeviceTokenUser } | null> {
    if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > MAX_TOKEN_LENGTH) {
      return null;
    }
    const tokenHash = sha256(rawToken);
    const [row] = await this.#db
      .selectFrom("device_tokens")
      .innerJoin("users", "users.id", "device_tokens.userId")
      .select([...RECORD_COLUMNS, "users.username", "users.role", "users.active"])
      .where("device_tokens.tokenHash", "=", tokenHash)
      .where("device_tokens.protocol", "=", this.#protocol)
      .execute();
    if (!row || row.revokedAt !== null) return null;
    const now = this.#now();
    if (row.active === 0) {
      await this.#db
        .updateTable("device_tokens")
        .set({ revokedAt: now.toISOString() })
        .where("tokenHash", "=", tokenHash)
        .where("revokedAt", "is", null)
        .execute();
      return null;
    }

    let lastSeenAt = row.lastSeenAt;
    const staleBefore = new Date(now.getTime() - LAST_SEEN_THROTTLE_MS).toISOString();
    if (row.lastSeenAt < staleBefore) {
      lastSeenAt = now.toISOString();
      // Conditional write: concurrent requests on one token write at most once.
      await this.#db
        .updateTable("device_tokens")
        .set({ lastSeenAt })
        .where("tokenHash", "=", tokenHash)
        .where("lastSeenAt", "<", staleBefore)
        .execute();
    }

    return {
      record: {
        id: row.id,
        userId: row.userId,
        deviceId: row.deviceId,
        deviceName: row.deviceName,
        client: row.client,
        clientVersion: row.clientVersion,
        createdAt: row.createdAt,
        lastSeenAt,
        revokedAt: null,
      },
      user: { userId: row.userId, username: row.username, role: row.role as Role },
    };
  }

  /** Logout: revoke the presented token. Returns true when a row changed. */
  async revokeByToken(rawToken: string): Promise<boolean> {
    if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > MAX_TOKEN_LENGTH) {
      return false;
    }
    const tokenHash = sha256(rawToken);
    const [row] = await this.#db
      .selectFrom("device_tokens")
      .innerJoin("users", "users.id", "device_tokens.userId")
      .select(["device_tokens.id", "device_tokens.userId", "users.username"])
      .where("device_tokens.tokenHash", "=", tokenHash)
      .where("device_tokens.revokedAt", "is", null)
      .where("device_tokens.protocol", "=", this.#protocol)
      .execute();
    if (!row) return false;
    const changed = await this.#revokeRow(row.id);
    if (changed) {
      await this.#audit({ userId: row.userId, username: row.username }, `${this.#protocol}.device_token.revoked`, "device_token", row.id, {
        reason: "logout",
      });
    }
    return changed;
  }

  /** Administrative or self-service revoke by record id. */
  async revokeById(id: string, actor?: AuditActor): Promise<boolean> {
    const changed = await this.#revokeRow(id);
    if (changed) {
      await this.#audit(actor ?? { userId: null, username: null }, `${this.#protocol}.device_token.revoked`, "device_token", id, {
        reason: "revoked",
      });
    }
    return changed;
  }

  /** Revoke every active device token for one user. Returns the count. */
  async revokeAllForUser(userId: string): Promise<number> {
    const result = await this.#db
      .updateTable("device_tokens")
      .set({ revokedAt: this.#now().toISOString() })
      .where("userId", "=", userId)
      .where("protocol", "=", this.#protocol)
      .where("revokedAt", "is", null)
      .executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0n);
  }

  /** Device token records for one user, newest first. Never includes the token hash. */
  async listForUser(userId: string): Promise<DeviceTokenRecord[]> {
    return this.#db
      .selectFrom("device_tokens")
      .select(RECORD_COLUMNS)
      .where("device_tokens.userId", "=", userId)
      .where("device_tokens.protocol", "=", this.#protocol)
      .orderBy("device_tokens.createdAt", "desc")
      .orderBy("device_tokens.id", "desc")
      .execute();
  }

  /** All device token records across users (admin view), newest first. Never includes the token hash. */
  async listAll(): Promise<DeviceTokenRecord[]> {
    return this.#db
      .selectFrom("device_tokens")
      .select(RECORD_COLUMNS)
      .where("device_tokens.protocol", "=", this.#protocol)
      .orderBy("device_tokens.createdAt", "desc")
      .orderBy("device_tokens.id", "desc")
      .execute();
  }

  async #revokeRow(id: string): Promise<boolean> {
    const result = await this.#db
      .updateTable("device_tokens")
      .set({ revokedAt: this.#now().toISOString() })
      .where("id", "=", id)
      .where("protocol", "=", this.#protocol)
      .where("revokedAt", "is", null)
      .executeTakeFirst();
    return Number(result?.numUpdatedRows ?? 0n) > 0;
  }
}
