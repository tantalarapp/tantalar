import http from "node:http";
import { connect, type LookupFunction, type NetConnectOpts } from "node:net";
import { connect as connectTls } from "node:tls";
import { isPrivateLiteral, notPublic, publicLookup } from "./public-address.js";

/**
 * An agent for a library that follows redirects by itself. The library keeps one
 * agent for all of them, so this one serves http and https. `lookup` changes only in tests.
 */
export class PublicAgent extends http.Agent {
  /** Node compares this with the scheme of each request. Without a value it accepts both. */
  protocol: string | undefined = undefined;
  readonly #lookup: LookupFunction;

  constructor(lookup: LookupFunction = publicLookup()) {
    super();
    this.#lookup = lookup;
  }

  override createConnection(options: http.ClientRequestArgs, done?: (error: Error | null, socket: import("node:stream").Duplex) => void): import("node:stream").Duplex | undefined {
    // An error that is thrown here would end the process when it comes after a redirect.
    if (isPrivateLiteral(options.host ?? "")) {
      done?.(notPublic(), undefined as never);
      return undefined;
    }
    const target = { ...options, lookup: this.#lookup } as NetConnectOpts & { port: number };
    if (options.protocol !== "https:") return connect(target);
    // The agent gives the port of http when the address has no port.
    return connectTls({ ...target, port: Number(target.port) === 80 ? 443 : target.port });
  }
}
