/**
 * Bulk actions for selected list rows. Each row runs through the same API
 * call as its own row button, one at a time, so the server sees the same
 * requests in the same order. A failure stops nothing: every row runs and
 * the summary names the rows that failed and why.
 */

export interface BulkResult<T> {
  readonly done: readonly T[];
  readonly failed: readonly { readonly item: T; readonly message: string }[];
}

export async function runBulk<T>(items: readonly T[], run: (item: T) => Promise<unknown>): Promise<BulkResult<T>> {
  const done: T[] = [];
  const failed: { item: T; message: string }[] = [];
  for (const item of items) {
    try {
      await run(item);
      done.push(item);
    } catch (error) {
      // Server messages end with a full stop; the summary adds its own punctuation.
      failed.push({ item, message: (error instanceof Error && error.message ? error.message : "The action failed").replace(/\.+$/, "") });
    }
  }
  return { done, failed };
}

export const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** Names at most three rows, then counts the rest: "A", "A and B", "A, B, C and 2 more". */
export function nameRows(names: readonly string[], separator = ", "): string {
  const shown = names.slice(0, 3);
  const rest = names.length - shown.length;
  if (rest) return `${shown.join(separator)} and ${rest} more`;
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(separator)} and ${shown.at(-1)}`;
}

/**
 * One notice for a bulk run. `verb` is past tense ("Removed"), `noun` is
 * singular ("download"). Partial success is a warning, total failure an error.
 */
export function bulkSummary<T>(
  verb: string,
  noun: string,
  result: BulkResult<T>,
  title: (item: T) => string,
  successDetail = "",
): { message: string; severity: "success" | "warning" | "error" } {
  const total = result.done.length + result.failed.length;
  if (!result.failed.length) {
    return { severity: "success", message: `${verb} ${plural(total, noun)}.${successDetail ? ` ${successDetail}` : ""}` };
  }
  // Each failure carries its own message, so semicolons separate them.
  const failures = nameRows(result.failed.map(({ item, message }) => `${title(item)}: ${message}`), "; ");
  return {
    severity: result.done.length ? "warning" : "error",
    message: `${verb} ${result.done.length} of ${plural(total, noun)}. Failed: ${failures}. The failed rows stay selected.`,
  };
}
