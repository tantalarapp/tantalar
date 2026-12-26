#!/usr/bin/env node
// Runs only the tests that a change can affect, with two workers.
// Usage: pnpm test:changed [base]   (default base: origin/main)
//
// `vitest --changed` follows source imports only. Many tests also start built
// plugins in child processes, or read a script or a Docker file. This selects
// those tests too. It can select too many tests, but it must not miss one.
import { execFileSync, spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean);
const run = (command, args) => {
  const { status } = spawnSync(command, args, { stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
};

process.chdir(git("rev-parse", "--show-toplevel")[0]);
const [from] = git("merge-base", process.argv[2] ?? "origin/main", "HEAD");
const changed = [...git("diff", "--name-only", from), ...git("ls-files", "--others", "--exclude-standard")];
if (!changed.length) {
  console.log(`No change since ${from.slice(0, 7)}.`);
  process.exit(0);
}

const plugins = [...new Set(changed.flatMap(file => /^plugins\/[^/]+/.exec(file)?.[0] ?? []))];
const shared = changed.some(file => file.startsWith("packages/"));
const server = changed.some(file => file.startsWith("apps/server/"));
// Tests name these files, for example docker/entrypoint.sh or scripts/version.mjs.
const named = changed.filter(file => !/\.tsx?$/.test(file)).map(file => basename(file));
// A test with this marker in its text runs for each change.
const ALWAYS = "test-changed: always";
const canRun = file => {
  const text = readFileSync(file, "utf8");
  return text.includes(ALWAYS) || named.some(name => text.includes(name))
    // The built server, and a booted kernel, start the built plugins.
    || ((shared || server || plugins.length > 0) && text.includes("apps/server/dist"))
    || ((shared || plugins.length > 0) && text.includes("apps/server/src/kernel"))
    || (shared ? /\bplugins\/[\w-]/.test(text) : plugins.some(plugin => text.includes(plugin)));
};
// The server imports some plugins from dist, so follow the built files too.
const built = changed.filter(file => /^plugins\/[^/]+\/src\/.*\.ts$/.test(file))
  .map(file => file.replace("/src/", "/dist/").replace(/\.ts$/, ".js"));

// The child processes run dist, so build first.
run("pnpm", ["run", "typecheck"]);
const vitest = ["vitest", "related", "--run", "--passWithNoTests", "--maxWorkers=2"];
run("pnpm", ["exec", ...vitest, ...new Set([...changed, ...built, ...globSync("tests/**/*.ts").filter(canRun)])]);

const web = changed.filter(file => file.startsWith("apps/web/") || file.startsWith("packages/"));
if (web.length) {
  run("pnpm", ["--filter", "@tantalar/web", "exec", ...vitest, ...web.map(file => `../../${file}`)]);
}

console.log("The browser specs in e2e/ did not run. Select them by path.");
if (changed.some(file => /(^|\/)(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig.*\.json|vitest\.config\.ts)$/.test(file))) {
  console.log("A dependency, compiler or test setting changed: run the full suite too.");
}
