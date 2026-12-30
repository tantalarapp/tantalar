/** Lets at most `limit` holders in at the same time. Each entry gives a release function, which counts one time. */
export function createGate(limit: number): () => Promise<() => void> {
  let free = limit;
  const waiting: Array<() => void> = [];
  return async () => {
    if (free > 0) free--;
    else await new Promise<void>((enter) => waiting.push(enter));
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      // The place goes to the next one that waits, so nobody can take it in between.
      const next = waiting.shift();
      if (next) next();
      else free++;
    };
  };
}

/** Runs at most `limit` works at the same time. */
export function createLimit(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  const enter = createGate(limit);
  return async (work) => {
    const leave = await enter();
    try {
      return await work();
    } finally {
      leave();
    }
  };
}
