/** An update replaces the container. Files in /data stay only on a volume. */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it.each(["compose.sqlite.yml", "compose.postgres.yml"])("%s keeps /data in a named volume", (name) => {
  const [, services = "", volumes = ""] = /^services:\n([\s\S]*)^volumes:\n([\s\S]*)$/m.exec(readFileSync(new URL(`../docker/${name}`, import.meta.url), "utf8")) ?? [];
  const app = /^ {2}tantalar:\n((?: {4}.*\n|\n)*)/m.exec(services)?.[1] ?? "";
  expect(app).toMatch(/^ {4}volumes:\n {6}- tantalar-data:\/data$/m);
  expect(volumes).toMatch(/^ {2}tantalar-data:$/m);
});
