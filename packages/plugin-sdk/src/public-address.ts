/**
 * Requests to an address that a site or a torrent gives go only to the public
 * internet: never to this server, the home network or a VPN network.
 */
import { lookup as resolveName } from "node:dns";
import http from "node:http";
import { BlockList, connect, isIP, type LookupFunction, type NetConnectOpts } from "node:net";
import { connect as connectTls } from "node:tls";

const closed = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
  // The shared range of carriers and VPN networks. Any address in it names the range.
  ["100.101.102.103", 10],
] as const) closed.addSubnet(network, bits, "ipv4");
const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");
// Teredo and 6to4 addresses carry an IPv4 address.
for (const [network, bits] of [["2001::", 32], ["2002::", 16]] as const) closed.addSubnet(network, bits, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !closed.check(address, "ipv4");
  return family === 6 && publicIpv6.check(address, "ipv6") && !closed.check(address, "ipv6");
}

/** Node does not resolve an address in numbers, so the lookup below never sees it. */
export function isPrivateLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return isIP(host) !== 0 && !isPublicAddress(host);
}

const notPublic = () => new Error("the address is not on the public internet");

/** The socket connects to the address that was checked, so a second DNS answer cannot change it. */
export function publicLookup(refused: () => Error = notPublic): LookupFunction {
  return (hostname, options, done) => {
    resolveName(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return done(error, "", 0);
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) return done(refused(), "", 0);
      if (options.all) return done(null, addresses);
      return done(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
}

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
