import { expect, it } from "vitest";
import { readDocumentationLink } from "@tantalar/contracts";

it.each([
  ["https://help.example/limits", "https://help.example/limits", "help.example"],
  ["  HTTPS://Help.Example:8443/a?page=2#daily-limit ", "https://help.example:8443/a?page=2#daily-limit", "help.example:8443"],
  // Another alphabet can copy a known name, so the shown host is the technical one.
  ["https:" + "//\u0430bc.example/", "https://xn--bc-6kc.example/", "xn--bc-6kc.example"],
  ["https://help.example/api", "https://help.example/api", "help.example"],
  ["https://help.example/?q=api+key&key=", "https://help.example/?q=api+key&key=", "help.example"],
])("accepts %s", (value, href, host) => {
  expect(readDocumentationLink(value)).toEqual({ href, host });
});

it.each([
  undefined, null, 4, "", "   ", "help.example/limits", "//help.example", "/limits", "http://help.example", "ftp://help.example",
  "javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "blob:https://help.example/1", "vbscript:x", "file:///etc/hosts",
  "https:help.example", "https:/help.example", "https:///help.example", "https:\\\\help.example", "https://help.example\\@other.example",
  "https://", "https:" + "//help .example", "https://help.example/a\tb", "https://help.example/\u202Egpj", "https://help.example/a\u0000",
  "https://user@help.example", "https://user:word@help.example", "https://help.example@other.example/",
  "https://help.example/?apikey=1", "https://help.example/?API_KEY=1", "https://help.example/?x=1&access_token=1", "https://help.example/?passkey=1",
  "https://help.example/?x=1;apikey=1", "https://help.example/?apikey%5B%5D=1", "https://help.example/?sessionToken=1", "https://help.example/?pwd=1", "https://help.example/#/p?x=1#token=1",
  "https://help.example/#token=1", "https://help.example/#/page?api-key=1", "https://help.example/api?t=caps", "https://help.example/api/?t=search&q=x",
  "https://proxy.example/api/v2.0/indexers/all/results/torznab", "https://proxy.example/api/v2.0/indexers/all/results/torznab/api", `https://help.example/${"a".repeat(500)}`,
])("refuses %j", (value) => {
  const result = readDocumentationLink(value);
  expect(result).toHaveProperty("problem");
  if (typeof value === "string" && value.trim().length > 8) expect((result as { problem: string }).problem).not.toContain(value.trim());
});
