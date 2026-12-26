import { mkdtempSync as createDirectory, rmSync } from "node:fs";

const directories = new Set<string>();

/** Track every directory immediately, including when fixture setup later fails. */
export function mkdtempSync(prefix: string): string {
  const directory = createDirectory(prefix);
  directories.add(directory);
  return directory;
}

export function cleanupTempDirectories(): void {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
  directories.clear();
}
