/** The address of a guide for one indexer. A person types it, the server saves it, and a page shows it as a link. */

const MAX_LENGTH = 500;
/** Names of address fields that hold a secret, for example `apikey`, `access_token` or `passkey[]`. */
const SECRET_NAME = /^(?:.*[-_.])?(?:api[-_]?key|key|pass(?:key|word|wd)?|pwd|auth|secret|sig(?:nature)?|session(?:id)?|sid|rsskey|authkey)$|token$/i;

export type DocumentationLink = { readonly href: string; readonly host: string } | { readonly problem: string };

/**
 * Read the address of a guide. It must open a page with HTTPS and hold no sign-in.
 * Nothing here contacts the address.
 */
export function readDocumentationLink(value: unknown): DocumentationLink {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > MAX_LENGTH) return { problem: `Enter a documentation address of at most ${MAX_LENGTH} characters.` };
  // The URL parser drops or changes these characters, so the saved address would not be the typed one.
  if (!/^https:\/\/[^/\\]/i.test(text) || /[\s\\\p{Cc}\p{Cf}]/u.test(text)) return { problem: "Enter a full documentation address that starts with https://." };
  let url: URL;
  try { url = new URL(text); } catch { return { problem: "Enter a full documentation address that starts with https://." }; }
  if (url.protocol !== "https:" || !url.hostname) return { problem: "Enter a full documentation address that starts with https://." };
  if (url.username || url.password) return { problem: "Remove the user name and password from the documentation address." };
  const fields = `${url.search}${url.hash}`.split(/[?#&;]/).flatMap((field) => [...new URLSearchParams(field)]);
  if (fields.some(([name, content]) => content !== "" && SECRET_NAME.test(name.replace(/\[.*\]$/, "")))) return { problem: "Remove the key or token from the documentation address." };
  const parts = url.pathname.split("/").filter(Boolean);
  if (url.searchParams.has("t") && parts.at(-1)?.toLowerCase() === "api" || /\/results\/torznab(?:\/|$)/i.test(url.pathname)) {
    return { problem: "Enter the page of a guide, not the address of the indexer API." };
  }
  return { href: url.href, host: url.host };
}
