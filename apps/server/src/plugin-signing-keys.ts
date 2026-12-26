/** Trusted host configuration. Never load keys supplied by a plugin package. */
export type SignedPluginTier = "official" | "community";
export interface PluginSigningKey {
  readonly tier: SignedPluginTier;
  readonly publicKeyPem: string | null;
}

// Production public keys. The private halves are never in this repository.
// Never add test or private keys here.
export const PLUGIN_SIGNING_KEYS: Readonly<Record<string, PluginSigningKey>> = Object.freeze({
  "tantalar-official-v1": Object.freeze({ tier: "official", publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA5NpPHzjatlIjmr1vsJ4tgBTMmgJMnLP5PAHuggwavWg=
-----END PUBLIC KEY-----
` }),
  "tantalar-community-v1": Object.freeze({ tier: "community", publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA4gKThF2Ez9TWCMmkAGC6CRRyADIZ8PlakkEbQfWkETk=
-----END PUBLIC KEY-----
` }),
});
