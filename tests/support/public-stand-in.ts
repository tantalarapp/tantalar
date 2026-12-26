/**
 * Stand-ins for tests of the public-address check without the internet: one address
 * of this computer counts as public, and example names have fixed addresses.
 */
import dns, { type LookupAddress, type LookupOptions } from "node:dns";
import { syncBuiltinESMExports } from "node:module";

/** Linux and Windows answer on all of 127.0.0.0/8. */
export const PUBLIC = "127.0.0.2";

/** This file must not import node:net itself, because its mock waits for this file. */
export async function publicStandIn(original: () => Promise<unknown>): Promise<object> {
  const net = await original() as typeof import("node:net");
  class BlockList extends net.BlockList {
    override check(address: never, family?: never): boolean {
      return address !== PUBLIC && super.check(address, family);
    }
  }
  return { ...net, default: { ...net, BlockList }, BlockList };
}

let changes = 0;
const NAMES: Record<string, () => string> = {
  "site.example": () => PUBLIC,
  "home.example": () => "127.0.0.1",
  "localhost": () => "127.0.0.1",
  // The first answer is public, and each later answer is private.
  "changing.example": () => (changes++ === 0 ? PUBLIC : "127.0.0.1"),
};

/** Node connects through the same function, so it also gives these addresses to requests without a check. */
export function standInNames(): () => void {
  const lookup = dns.lookup;
  const answer = (name: string, options: LookupOptions, done: (error: Error | null, address?: string | LookupAddress[], family?: number) => void) => {
    const address = NAMES[name]?.() ?? (/^[\d.]+$/.test(name) ? name : undefined);
    if (!address) done(new Error(`unexpected name ${name}`));
    else if (options.all) done(null, [{ address, family: 4 }]);
    else done(null, address, 4);
  };
  dns.lookup = answer as typeof lookup;
  syncBuiltinESMExports();
  return () => { dns.lookup = lookup; syncBuiltinESMExports(); };
}
