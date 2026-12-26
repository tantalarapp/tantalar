import { isIP } from "node:net";
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import type { NntpArticle, NntpServerConfig, NntpTransport } from "./engine.js";
import type { SpeedLimiter } from "./speed-limit.js";

export type NntpErrorCode =
  | "NNTP_AUTH_FAILED"
  | "NNTP_BAD_RESPONSE"
  | "NNTP_CERTIFICATE"
  | "NNTP_CLOSED"
  | "NNTP_CONNECT_TIMEOUT"
  | "NNTP_RESPONSE_TOO_LARGE"
  | "NNTP_RESPONSE_TIMEOUT"
  | "NNTP_STAT_REFUSED"
  | "ARTICLE_MISSING";

export class NntpError extends Error {
  readonly code: NntpErrorCode;

  constructor(code: NntpErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = "NntpError";
  }
}

export interface TlsNntpServerConfig extends NntpServerConfig {
  readonly tls: true;
  readonly ca?: string;
  readonly connectTimeoutMs?: number;
  readonly responseTimeoutMs?: number;
  readonly maxArticleBytes?: number;
  /** Called with the byte count of each chunk this server sends, including fill and failed responses. */
  readonly onReceived?: (bytes: number) => void;
  /** Shared by all connections to this server. Its limit can change while they are open. */
  readonly limiter?: SpeedLimiter;
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new NntpError("NNTP_BAD_RESPONSE", `NNTP limit must be an integer from ${min} to ${max}`);
  }
  return value;
}

function safeMessageId(value: string): string {
  const id = value.trim();
  if (id.length === 0 || id.length > 998 || /[\r\n\0]/.test(id)) {
    throw new NntpError("NNTP_BAD_RESPONSE", "invalid NNTP message id");
  }
  return id.startsWith("<") && id.endsWith(">") ? id : `<${id}>`;
}

/** 430 is the standard reply. Some providers send 451 for an article that they removed. */
const MISSING_ARTICLE = new Set([430, 451]);

const CRLF = Buffer.from("\r\n");
const CRLF_DOT = Buffer.from("\r\n.");

type PendingRead =
  | {
      readonly kind: "line";
      readonly resolve: (line: string) => void;
      readonly reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  | {
      readonly kind: "article";
      readonly resolve: (body: Buffer) => void;
      readonly reject: (error: Error) => void;
      timer: NodeJS.Timeout;
      chunks: Buffer[];
      totalOutBytes: number;
      /** True once the first empty line separating NNTP headers from body has been passed. */
      inBody: boolean;
      /** True when the next byte to consume is at column 0 of a line (used in body fast path). */
      atLineStart: boolean;
      received: number;
    };

class NntpConnection {
  readonly #server: TlsNntpServerConfig;
  readonly #connectTimeoutMs: number;
  readonly #responseTimeoutMs: number;
  readonly #maxArticleBytes: number;
  #socket: TLSSocket | null = null;
  /** Unconsumed raw bytes from the TLS socket. Kept as a single tail buffer between chunks (typically < 1 line). */
  #tail: Buffer = Buffer.alloc(0);
  #pending: PendingRead | null = null;
  /** Set while the speed limit stops this connection from reading. */
  #waiting: NodeJS.Timeout | null = null;
  /** The time at which the limiter has paid the bytes of this connection. */
  #paidAt = 0;
  #closed = false;

  constructor(server: TlsNntpServerConfig) {
    this.#server = server;
    this.#connectTimeoutMs = boundedInteger(server.connectTimeoutMs, 8_000, 250, 60_000);
    this.#responseTimeoutMs = boundedInteger(server.responseTimeoutMs, 12_000, 250, 120_000);
    this.#maxArticleBytes = boundedInteger(server.maxArticleBytes, 64 * 1024 * 1024, 1_024, 512 * 1024 * 1024);
  }

  get usable(): boolean {
    return !this.#closed && this.#socket !== null && !this.#socket.destroyed;
  }

  /** An idle connection has no unread bytes. A server can send a 400 line before it closes one. */
  get reusable(): boolean {
    return this.usable && this.#tail.length === 0;
  }

  async connect(): Promise<void> {
    if (this.usable) return;
    if (this.#closed) throw new NntpError("NNTP_CLOSED", "NNTP connection is closed");

    const options: ConnectionOptions = {
      host: this.#server.host,
      port: this.#server.port,
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      ...(this.#server.ca ? { ca: this.#server.ca } : {}),
      ...(isIP(this.#server.host) === 0 ? { servername: this.#server.host } : {}),
    };
    const socket = connectTls(options);
    this.#socket = socket;
    socket.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk;
      this.#onData(buf);
    });
    socket.on("error", (error) => this.#fail(error));
    socket.on("close", () => this.#fail(new NntpError("NNTP_CLOSED", "NNTP connection closed")));

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new NntpError("NNTP_CONNECT_TIMEOUT", "NNTP TLS connection timed out"));
      }, this.#connectTimeoutMs);
      const onSecure = () => {
        clearTimeout(timer);
        socket.off("error", onInitialError);
        resolve();
      };
      const onInitialError = (error: Error) => {
        clearTimeout(timer);
        socket.off("secureConnect", onSecure);
        const certificateFailure = /certificate|self[- ]signed|hostname|issuer|altname/i.test(error.message);
        reject(new NntpError(certificateFailure ? "NNTP_CERTIFICATE" : "NNTP_CLOSED", certificateFailure
          ? "NNTP TLS certificate validation failed"
          : "NNTP TLS connection failed"));
      };
      socket.once("secureConnect", onSecure);
      socket.once("error", onInitialError);
    });

    const greeting = await this.#readResponseLine();
    const greetingCode = this.#statusCode(greeting);
    if (greetingCode !== 200 && greetingCode !== 201) {
      this.destroy();
      throw new NntpError("NNTP_BAD_RESPONSE", `NNTP server rejected the connection (${greetingCode || "invalid response"})`);
    }
    await this.#authenticate();
  }

  async articleBuffer(messageId: string): Promise<{ messageId: string; body: Buffer }> {
    await this.connect();
    const id = safeMessageId(messageId);
    this.#write(`ARTICLE ${id}`);
    const status = await this.#readResponseLine();
    const code = this.#statusCode(status);
    if (MISSING_ARTICLE.has(code)) throw new NntpError("ARTICLE_MISSING", `article ${id} is unavailable on ${this.#server.name}`);
    // 400 closes the session, for example an idle time limit. It is not an answer about the article.
    if (code === 400) throw new NntpError("NNTP_CLOSED", "NNTP server closed the connection (400)");
    if (code !== 220) throw new NntpError("NNTP_BAD_RESPONSE", `NNTP ARTICLE failed (${code || "invalid response"})`);
    const body = await this.#readArticleBody();
    return { messageId: id, body };
  }

  async article(messageId: string): Promise<NntpArticle> {
    const { messageId: id, body } = await this.articleBuffer(messageId);
    return { messageId: id, body: body.toString("latin1") };
  }

  async stat(messageId: string): Promise<boolean> {
    await this.connect();
    this.#write(`STAT ${safeMessageId(messageId)}`);
    const code = this.#statusCode(await this.#readResponseLine());
    if (code === 223) return true;
    if (MISSING_ARTICLE.has(code)) return false;
    throw new NntpError(code >= 500 ? "NNTP_STAT_REFUSED" : "NNTP_BAD_RESPONSE", `NNTP STAT failed (${code || "invalid response"})`);
  }

  async close(): Promise<void> {
    if (this.usable) {
      try {
        this.#write("QUIT");
      } catch {
        // The connection is already unusable. destroy() below is authoritative.
      }
    }
    this.destroy();
  }

  destroy(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#waiting) clearTimeout(this.#waiting);
    this.#waiting = null;
    this.#socket?.destroy();
    this.#socket = null;
    this.#tail = Buffer.alloc(0);
    this.#fail(new NntpError("NNTP_CLOSED", "NNTP connection closed"));
  }

  async #authenticate(): Promise<void> {
    if (!this.#server.username) return;
    if (!this.#server.password) {
      this.destroy();
      throw new NntpError("NNTP_AUTH_FAILED", "NNTP password is not configured");
    }
    this.#write(`AUTHINFO USER ${this.#server.username}`);
    const userResponse = await this.#readResponseLine();
    const userCode = this.#statusCode(userResponse);
    if (userCode === 281) return;
    if (userCode !== 381) {
      this.destroy();
      throw this.#authenticationError(userResponse);
    }
    this.#write(`AUTHINFO PASS ${this.#server.password}`);
    const passResponse = await this.#readResponseLine();
    const passCode = this.#statusCode(passResponse);
    if (passCode !== 281) {
      this.destroy();
      throw this.#authenticationError(passResponse);
    }
  }

  #authenticationError(response: string): NntpError {
    // Keep provider credentials and arbitrary server text out of operational events.
    const reason = /too many connections|connection limit|maximum.*connections|simultaneous/i.test(response)
      ? "connection limit reached"
      : /quota|download limit|bandwidth limit|traffic limit/i.test(response) ? "account download limit reached"
      : /expired|disabled|suspended|inactive/i.test(response) ? "account inactive"
      : /invalid.*(?:user|pass|credential)|incorrect.*(?:user|pass|credential)/i.test(response) ? "credentials rejected"
      : "access rejected";
    return new NntpError("NNTP_AUTH_FAILED", `NNTP authentication failed (${this.#statusCode(response) || "invalid response"}): ${reason}`);
  }

  #write(line: string): void {
    if (!this.usable || !this.#socket) throw new NntpError("NNTP_CLOSED", "NNTP connection is not open");
    if (/[\r\n\0]/.test(line)) throw new NntpError("NNTP_BAD_RESPONSE", "invalid NNTP command");
    this.#socket.write(`${line}\r\n`, "latin1");
  }

  #statusCode(line: string): number {
    return /^\d{3}(?:\s|-)/.test(line) ? Number(line.slice(0, 3)) : 0;
  }

  #armTimeout(pending: PendingRead): void {
    // The server is not late while this side does not read. The time starts when it reads again.
    if (this.#waiting) return;
    pending.timer = setTimeout(() => {
      if (this.#pending !== pending) return;
      this.#pending = null;
      this.destroy();
      pending.reject(new NntpError("NNTP_RESPONSE_TIMEOUT", "NNTP server response timed out"));
    }, this.#responseTimeoutMs);
  }

  #readResponseLine(): Promise<string> {
    if (this.#tail.length > 0) {
      const end = this.#tail.indexOf(CRLF);
      if (end >= 0) {
        const line = this.#tail.toString("latin1", 0, end);
        this.#tail = end + 2 < this.#tail.length ? this.#tail.subarray(end + 2) : Buffer.alloc(0);
        return Promise.resolve(line);
      }
    }
    if (this.#closed) return Promise.reject(new NntpError("NNTP_CLOSED", "NNTP connection closed"));
    return new Promise<string>((resolve, reject) => {
      const pending: PendingRead = { kind: "line", resolve, reject, timer: null as unknown as NodeJS.Timeout };
      this.#pending = pending;
      this.#armTimeout(pending);
    });
  }

  #readArticleBody(): Promise<Buffer> {
    if (this.#closed) return Promise.reject(new NntpError("NNTP_CLOSED", "NNTP connection closed"));
    return new Promise<Buffer>((resolve, reject) => {
      const pending: PendingRead = {
        kind: "article",
        resolve,
        reject,
        timer: null as unknown as NodeJS.Timeout,
        chunks: [],
        totalOutBytes: 0,
        inBody: false,
        atLineStart: true,
        received: 0,
      };
      this.#pending = pending;
      this.#armTimeout(pending);
      if (this.#tail.length > 0) {
        const buf = this.#tail;
        this.#tail = Buffer.alloc(0);
        this.#consume(buf);
      }
    });
  }

  #onData(chunk: Buffer): void {
    this.#server.onReceived?.(chunk.length);
    if (chunk.length === 0) return;
    const data = this.#tail.length > 0 ? Buffer.concat([this.#tail, chunk]) : chunk;
    this.#tail = Buffer.alloc(0);
    this.#consume(data);
    const { limiter } = this.#server;
    const paidAt = limiter?.received(chunk.length);
    if (!limiter || !paidAt || this.#closed) return;
    this.#paidAt = paidAt;
    if (this.#waiting) return;
    this.#socket?.pause();
    if (this.#pending) clearTimeout(this.#pending.timer);
    this.#waitForLimit(limiter);
  }

  #waitForLimit(limiter: SpeedLimiter): void {
    const wait = limiter.waitMs(this.#paidAt);
    // The server can close a connection that waits. Then nobody reads it again.
    if (wait > 0 && !this.#socket?.destroyed) {
      this.#waiting = setTimeout(() => this.#waitForLimit(limiter), wait);
      return;
    }
    this.#waiting = null;
    if (this.#pending) this.#armTimeout(this.#pending);
    this.#socket?.resume();
  }

  #consume(data: Buffer): void {
    let pos = 0;
    const len = data.length;
    const pending = this.#pending;

    if (!pending) {
      this.#tail = data;
      if (this.#tail.length > this.#maxArticleBytes) this.destroy();
      return;
    }

    if (pending.kind === "line") {
      const end = data.indexOf(CRLF, pos);
      if (end < 0) {
        this.#tail = data;
        if (this.#tail.length > this.#maxArticleBytes) {
          this.#pending = null;
          clearTimeout(pending.timer);
          this.destroy();
          pending.reject(new NntpError("NNTP_RESPONSE_TOO_LARGE", `NNTP article exceeds ${this.#maxArticleBytes} bytes`));
        }
        return;
      }
      const line = data.toString("latin1", 0, end);
      this.#tail = end + 2 < len ? data.subarray(end + 2) : Buffer.alloc(0);
      this.#pending = null;
      clearTimeout(pending.timer);
      pending.resolve(line);
      return;
    }

    // Article mode: scan header lines until the first empty line, then switch to
    // fast CRLF_DOT ("\r\n.") scanning so body lines are transferred in large
    // zero-copy slices with ~300x fewer boundary scans.
    clearTimeout(pending.timer);

    const tooLarge = (): void => {
      this.#pending = null;
      this.destroy();
      pending.reject(new NntpError("NNTP_RESPONSE_TOO_LARGE", `NNTP article exceeds ${this.#maxArticleBytes} bytes`));
    };

    const pushBodySlice = (start: number, end: number): boolean => {
      const sliceLen = end - start;
      if (sliceLen <= 0) return true;
      pending.received += sliceLen;
      if (pending.received > this.#maxArticleBytes) {
        tooLarge();
        return false;
      }
      pending.chunks.push(data.subarray(start, end));
      pending.totalOutBytes += sliceLen;
      return true;
    };

    // Step 1: Headers (typically a few hundred bytes before the first empty line).
    while (!pending.inBody && pos < len) {
      const crlf = data.indexOf(CRLF, pos);
      if (crlf < 0) break;
      const lineLen = crlf - pos;
      if (lineLen === 1 && data[pos] === 0x2e) {
        this.#tail = crlf + 2 < len ? data.subarray(crlf + 2) : Buffer.alloc(0);
        this.#finishArticle(pending);
        return;
      }
      const dotStuffed = lineLen >= 2 && data[pos] === 0x2e && data[pos + 1] === 0x2e;
      const sliceStart = dotStuffed ? pos + 1 : pos;
      const sliceEnd = crlf + 2;
      pending.received += sliceEnd - sliceStart;
      if (pending.received > this.#maxArticleBytes) {
        tooLarge();
        return;
      }
      if (lineLen === 0) {
        // First empty line marks end of headers: discard accumulated header chunks.
        pending.chunks.length = 0;
        pending.totalOutBytes = 0;
        pending.inBody = true;
        pending.atLineStart = true;
        pos = sliceEnd;
        break;
      }
      pending.chunks.push(data.subarray(sliceStart, sliceEnd));
      pending.totalOutBytes += sliceEnd - sliceStart;
      pos = sliceEnd;
    }

    // Step 2: Body fast path — jump directly between "\r\n." occurrences.
    if (pending.inBody) {
      while (pos < len) {
        if (pending.atLineStart && data[pos] === 0x2e) {
          // Need up to 3 bytes (".\r\n") to classify terminator vs dot-stuffing vs normal line.
          if (pos + 1 >= len) break;
          const next = data[pos + 1]!;
          if (next === 0x2e) {
            // Dot-stuffed "..": drop the first '.' and continue inside the line.
            pos += 1;
            pending.atLineStart = false;
            continue;
          }
          if (next === 0x0d) {
            if (pos + 2 >= len) break;
            if (data[pos + 2] === 0x0a) {
              // End-of-article ".\r\n" terminator.
              this.#tail = pos + 3 < len ? data.subarray(pos + 3) : Buffer.alloc(0);
              this.#finishArticle(pending);
              return;
            }
          }
          pending.atLineStart = false;
        }

        const hit = data.indexOf(CRLF_DOT, pos);
        if (hit >= 0) {
          // Everything up to and including "\r\n" before "." is literal body data.
          if (!pushBodySlice(pos, hit + 2)) return;
          pos = hit + 2;
          pending.atLineStart = true;
          continue;
        }

        // No "\r\n." in the remainder; hold back a trailing "\r" or "\r\n" that
        // could start "\r\n." on the next TLS chunk.
        let safeEnd = len;
        if (safeEnd >= pos + 2 && data[safeEnd - 2] === 0x0d && data[safeEnd - 1] === 0x0a) {
          safeEnd -= 2;
        } else if (safeEnd >= pos + 1 && data[safeEnd - 1] === 0x0d) {
          safeEnd -= 1;
        }
        if (safeEnd > pos) {
          if (!pushBodySlice(pos, safeEnd)) return;
          pos = safeEnd;
          pending.atLineStart = false;
        }
        break;
      }
    }

    this.#tail = pos < len ? Buffer.from(data.subarray(pos)) : Buffer.alloc(0);
    // At line start in the body, "." or ".\r" may be a split ".\r\n" terminator
    // rather than body data; exclude those bytes from the article size limit.
    const terminatorPrefix = pending.inBody && pending.atLineStart
      && ((this.#tail.length === 1 && this.#tail[0] === 0x2e)
        || (this.#tail.length === 2 && this.#tail[0] === 0x2e && this.#tail[1] === 0x0d))
      ? this.#tail.length
      : 0;
    if (pending.received + this.#tail.length - terminatorPrefix > this.#maxArticleBytes) {
      tooLarge();
      return;
    }
    this.#armTimeout(pending);
  }

  #finishArticle(pending: Extract<PendingRead, { kind: "article" }>): void {
    this.#pending = null;
    clearTimeout(pending.timer);
    if (pending.chunks.length === 0) {
      pending.resolve(CRLF);
      return;
    }
    const body = pending.chunks.length === 1 ? pending.chunks[0]! : Buffer.concat(pending.chunks, pending.totalOutBytes);
    pending.resolve(body.length > 0 ? body : CRLF);
  }

  #fail(error: Error): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }
}

interface PoolWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Small bounded pool for one configured Usenet server. A connection handles
 * one ARTICLE command at a time and is reused after a successful response.
 */
export class TlsNntpTransport implements NntpTransport {
  readonly #server: TlsNntpServerConfig;
  readonly #maxConnections: number;
  readonly #connections = new Set<NntpConnection>();
  readonly #idle: NntpConnection[] = [];
  readonly #waiters: PoolWaiter[] = [];
  #active = 0;
  #closed = false;

  constructor(server: TlsNntpServerConfig) {
    if (!server.tls) throw new NntpError("NNTP_BAD_RESPONSE", "implicit TLS is required");
    if (!server.host || /[\r\n\0]/.test(server.host)) throw new NntpError("NNTP_BAD_RESPONSE", "invalid NNTP host");
    if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65_535) {
      throw new NntpError("NNTP_BAD_RESPONSE", "invalid NNTP port");
    }
    this.#server = server;
    this.#maxConnections = boundedInteger(server.maxConnections, 2, 1, 32);
  }

  async connect(): Promise<void> {
    await this.#withConnection(async () => undefined);
  }

  async article(messageId: string): Promise<NntpArticle> {
    const { messageId: id, body } = await this.articleBuffer(messageId);
    return { messageId: id, body: body.toString("latin1") };
  }

  async articleBuffer(messageId: string): Promise<{ messageId: string; body: Buffer }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#withConnection((connection) => connection.articleBuffer(messageId));
      } catch (error) {
        const code = (error as { code?: string }).code ?? "";
        if (this.#closed || attempt >= 2 || !["NNTP_CLOSED", "NNTP_CONNECT_TIMEOUT", "NNTP_RESPONSE_TIMEOUT", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED"].includes(code)) throw error;
        await delay(250 * 2 ** attempt);
      }
    }
  }

  /** One attempt: the caller treats an error as unknown. */
  async stat(messageId: string): Promise<boolean> {
    return this.#withConnection((connection) => connection.stat(messageId));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(new NntpError("NNTP_CLOSED", "NNTP transport closed"));
    }
    await Promise.allSettled([...this.#connections].map((connection) => connection.close()));
    this.#connections.clear();
    this.#idle.length = 0;
  }

  async #withConnection<T>(run: (connection: NntpConnection) => Promise<T>): Promise<T> {
    await this.#acquirePermit();
    let connection = this.#idle.pop();
    // The server closed this connection while it was idle. Its last line is not the greeting of a new one.
    while (connection && !connection.reusable) {
      connection.destroy();
      this.#connections.delete(connection);
      connection = this.#idle.pop();
    }
    if (!connection) {
      connection = new NntpConnection(this.#server);
      this.#connections.add(connection);
    }
    try {
      await connection.connect();
      return await run(connection);
    } catch (error) {
      // A complete 430 response leaves the session usable. Reconnecting for every
      // missing article can hit provider connection limits during PAR2 recovery.
      // A server without STAT also sends a complete reply.
      if (!["ARTICLE_MISSING", "NNTP_STAT_REFUSED"].includes((error as { code?: string }).code ?? "")) {
        connection.destroy();
        this.#connections.delete(connection);
      }
      throw error;
    } finally {
      if (connection.usable && !this.#closed) this.#idle.push(connection);
      this.#releasePermit();
    }
  }

  #acquirePermit(): Promise<void> {
    if (this.#closed) return Promise.reject(new NntpError("NNTP_CLOSED", "NNTP transport closed"));
    if (this.#active < this.#maxConnections) {
      this.#active += 1;
      return Promise.resolve();
    }
    const timeoutMs = boundedInteger(this.#server.responseTimeoutMs, 12_000, 250, 120_000);
    return new Promise<void>((resolve, reject) => {
      const expire = () => {
        // With a speed limit the other requests are slow on purpose. Each of them still has its own time limit.
        if (this.#server.limiter?.active) {
          waiter.timer = setTimeout(expire, timeoutMs);
          return;
        }
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(new NntpError("NNTP_RESPONSE_TIMEOUT", "NNTP connection pool wait timed out"));
      };
      const waiter: PoolWaiter = { resolve, reject, timer: setTimeout(expire, timeoutMs) };
      this.#waiters.push(waiter);
    });
  }

  #releasePermit(): void {
    const waiter = this.#waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve();
      return;
    }
    this.#active = Math.max(0, this.#active - 1);
  }
}
