export * from "./runtime.js";
export * from "./record-saves.js";
export * from "./packaging.js";
export { isPrivateLiteral, isPublicAddress, publicLookup } from "./public-address.js";

// node:http takes longer to load than all other parts of a plugin together, and most plugins do not need it.
// So `PublicAgent` is a separate entry of this package (`/public-agent`), and this function loads its file at the first call.
export const cacheReleaseSource: typeof import("./release-source.js").cacheReleaseSource = async (...request) =>
  (await import("./release-source.js")).cacheReleaseSource(...request);
