import http from "node:http";
import { connect, type LookupFunction, type NetConnectOpts } from "node:net";
import { connect as connectTls } from "node:tls";
import { isPrivateLiteral, notPublic, publicLookup } from "./public-address.js";

/** Sentinel defaultPort so Node's ClientRequest keeps omitted ports distinct from explicit `:80`. */
const UNSET_PORT = -1;

type AgentRequestOptions = http.ClientRequestArgs & { protocol?: string | null };

function schemeDefaultPort(protocol: string | null | undefined): number {
  return protocol === "https:" ? 443 : 80;
}

function parseTargetPort(raw: string | number | null | undefined, protocol: string | null | undefined): number | null {
  if (raw === undefined || raw === null || raw === "" || raw === UNSET_PORT) {
    return schemeDefaultPort(protocol);
  }
  const value = typeof raw === "number" ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
}

/**
 * An agent for a library that follows redirects by itself. The library keeps one
 * agent for all of them, so this one serves http and https. `lookup` changes only in tests.
 */
export class PublicAgent extends http.Agent {
  /** Node compares this with the scheme of each request. Without a value it accepts both. */
  protocol: string | undefined = undefined;
  /** Distinguish an omitted port from an explicit `:80` on https:// requests. */
  defaultPort: number = UNSET_PORT;
  readonly #lookup: LookupFunction;

  constructor(lookup: LookupFunction = publicLookup()) {
    super();
    this.#lookup = lookup;
  }

  override getName(options: http.RequestOptions = {}): string {
    const protocol = (options as AgentRequestOptions).protocol ?? "";
    return `${protocol}:${super.getName(options)}`;
  }

  addRequest(req: http.ClientRequest, options: AgentRequestOptions, ...rest: unknown[]): void {
    const base = http.Agent.prototype as unknown as {
      addRequest(request: http.ClientRequest, opts: unknown, ...extra: unknown[]): void;
    };
    if (options && typeof options === "object") {
      const schemeDefault = schemeDefaultPort(options.protocol);
      if (options.port === UNSET_PORT) {
        options = { ...options, port: schemeDefault };
      } else if (!req.headersSent && Number(options.port) === schemeDefault) {
        const host = req.getHeader("host");
        const suffix = `:${schemeDefault}`;
        if (typeof host === "string" && host.endsWith(suffix)) {
          req.setHeader("Host", host.slice(0, -suffix.length));
        }
      }
    }
    base.addRequest.call(this, req, options, ...rest);
  }

  override createConnection(options: http.ClientRequestArgs, done?: (error: Error | null, socket: import("node:stream").Duplex) => void): import("node:stream").Duplex | undefined {
    // An error that is thrown here would end the process when it comes after a redirect.
    if (isPrivateLiteral(options.host ?? "")) {
      done?.(notPublic(), undefined as never);
      return undefined;
    }
    const port = parseTargetPort(options.port, options.protocol);
    if (port === null) {
      done?.(new Error(`invalid port: ${String(options.port)}`), undefined as never);
      return undefined;
    }
    const target = { ...options, port, lookup: this.#lookup } as NetConnectOpts & { port: number };
    try {
      return options.protocol === "https:" ? connectTls(target) : connect(target);
    } catch (error) {
      done?.(error instanceof Error ? error : new Error(String(error)), undefined as never);
      return undefined;
    }
  }
}
