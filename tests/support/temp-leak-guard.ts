import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Isolate the run so parallel runs and browser fixtures cannot look like leaks. */
export default function setup() {
  const keys = ["TMPDIR", "TEMP", "TMP"] as const;
  const previous = keys.map(key => process.env[key]);
  const run = mkdtempSync(join(tmpdir(), "tantalar-run-"));
  for (const key of keys) process.env[key] = run;
  return () => {
    try {
      const leaked = readdirSync(run).map(name => join(run, name));
      console.log(`Tantalar temporary entries: run=${run}, before=0, after=${leaked.length}, new=${leaked.length}`);
      if (leaked.length) throw new Error(`Tests leaked temporary entries:\n${leaked.join("\n")}`);
    } finally {
      rmSync(run, { recursive: true, force: true });
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }
  };
}
