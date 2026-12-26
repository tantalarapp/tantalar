/** `RecordSaves` writes only the changed records. After each stop, the saved documents must still give the complete list. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COMPLETE_AFTER_MS, RecordSaves } from "@tantalar/plugin-sdk";

type Fault = "none" | "refused" | "saved without an answer";
let documents: Map<string, string>, puts: string[], fault: Fault;
const storage = {
  get: async (key: string) => documents.has(key) ? { doc: JSON.parse(documents.get(key)!) as unknown, updatedAt: "" } : null,
  put: async (key: string, doc: unknown) => {
    // The message is written when the plugin sends it. The answer comes later.
    const text = JSON.stringify(doc);
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    if (fault === "refused") throw new Error("disk full");
    documents.set(key, text);
    puts.push(key);
    if (fault !== "none") throw new Error("core request timed out (15000ms)");
  },
};
const open = (records: Map<string, { value: number }>, list?: string) => new RecordSaves({
  storage, key: "state", ...(list ? { list } : {}), size: () => records.size,
  record: id => { const record = records.get(id); return record ? { ...(list ? { id } : {}), ...record } : null; },
  document: () => list ? { [list]: [...records].map(([id, record]) => ({ id, ...record })), removed: [] } : Object.fromEntries(records),
});
/** The records that a new process reads. */
const reload = async (list?: string) => {
  const reader = open(new Map(), list), saved = await reader.load();
  reader.stop();
  const entries = list ? ((saved?.[list] ?? []) as Array<{ id: string; value: number }>).map(({ id, ...record }) => [id, record] as const) : Object.entries(saved ?? {});
  return new Map(entries as Array<[string, { value: number }]>);
};
const sorted = (records: Map<string, { value: number }>) => [...records].sort(([a], [b]) => a.localeCompare(b));

beforeEach(() => { vi.useFakeTimers(); documents = new Map(); puts = []; fault = "none"; });
afterEach(() => { vi.useRealTimers(); });

it("writes one record for one change, and the complete document after a quiet time", async () => {
  const records = new Map(Array.from({ length: 500 }, (_, index) => [`r${index}`, { value: index }] as const)) as Map<string, { value: number }>;
  const saves = open(records, "rows");
  await saves.save("r1");
  expect(puts.splice(0)).toEqual(["state"]);
  records.set("r2", { value: -2 });
  records.delete("r3");
  await Promise.all([saves.save("r2"), saves.save("r3")]);
  expect(JSON.parse(documents.get("state-changes")!).records).toEqual([{ id: "r2", record: { id: "r2", value: -2 } }, { id: "r3", record: null }]);
  expect(sorted(await reload("rows"))).toEqual(sorted(records));
  // An older release reads only the complete document.
  expect(JSON.parse(documents.get("state")!).rows).toHaveLength(500);
  await vi.advanceTimersByTimeAsync(COMPLETE_AFTER_MS);
  expect(JSON.parse(documents.get("state")!).rows).toHaveLength(499);
  expect(sorted(await reload("rows"))).toEqual(sorted(records));
  puts = [];
  await vi.advanceTimersByTimeAsync(COMPLETE_AFTER_MS * 3);
  expect(puts).toEqual([]);
});

it("ignores changes beside a document that another release or another process wrote", async () => {
  const records = new Map([["a", { value: 1 }], ["b", { value: 1 }]]);
  const saves = open(records, "rows");
  await saves.save();
  records.set("a", { value: 2 });
  await saves.save("a");
  expect((await reload("rows")).get("a")).toEqual({ value: 2 });
  documents.set("state", JSON.stringify({ rows: [{ id: "a", value: 9 }], removed: [] }));
  expect([...await reload("rows")]).toEqual([["a", { value: 9 }]]);
  documents.set("state", JSON.stringify({ rows: [{ id: "a", value: 7 }], removed: [], revision: "other" }));
  expect([...await reload("rows")]).toEqual([["a", { value: 7 }]]);
});

it("rejects a failed read, and gives nothing for a missing or damaged document", async () => {
  expect(await open(new Map()).load()).toBeNull();
  documents.set("state", "[1]");
  expect(await open(new Map()).load()).toBeNull();
  const broken = new RecordSaves({ storage: { ...storage, get: async () => { throw new Error("no answer"); } }, key: "state", record: () => null, document: () => ({}), size: () => 0 });
  await expect(broken.load()).rejects.toThrow("no answer");
});

it("tries a failed save again without a new change", async () => {
  const records = new Map([["a", { value: 1 }]]);
  const saves = open(records);
  await saves.save();
  records.set("a", { value: 2 });
  fault = "refused";
  await expect(saves.save("a")).rejects.toThrow("disk full");
  expect(saves.unsaved).toBe(true);
  fault = "none";
  await vi.advanceTimersByTimeAsync(COMPLETE_AFTER_MS);
  expect(saves.unsaved).toBe(false);
  expect(await reload()).toEqual(records);
});

// A small generator with a seed, so a failure can be repeated.
const generator = (seed: number) => () => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed / 2_147_483_648; };

it.each([undefined, "rows"])("keeps every confirmed change over random changes, faults and restarts (list %s)", async list => {
  for (let seed = 1; seed <= 25; seed++) {
    const random = generator(seed);
    documents = new Map(); fault = "none";
    let records = new Map<string, { value: number }>(), saves = open(records, list), next = 0;
    /** The values that each record had since its last confirmed save. A stop can show any of them. */
    const possible = new Map<string, Array<{ step: number; value: string }>>();
    const seen = (id: string) => JSON.stringify(records.get(id) ?? null);
    const waiting: Array<Promise<void>> = [];
    for (let step = 0; step < 120; step++) {
      const id = `r${Math.floor(random() * 60)}`;
      const known = possible.get(id) ?? [{ step: -1, value: seen(id) }];
      if (random() < 0.2) records.delete(id); else records.set(id, { value: next++ });
      known.push({ step, value: seen(id) });
      possible.set(id, known);
      fault = random() < 0.1 ? "refused" : random() < 0.1 ? "saved without an answer" : "none";
      // A confirmed save holds every change until its start, also those of earlier saves that failed.
      const save = saves.save(random() < 0.05 ? undefined : id).then(() => {
        for (const [key, values] of possible) {
          const last = values.findLast(value => value.step <= step);
          if (last) possible.set(key, values.slice(values.indexOf(last)));
        }
      }, () => undefined);
      waiting.push(save);
      if (random() < 0.5) await Promise.all(waiting.splice(0));
      // Or the next change comes while a save runs.
      else for (let turn = random() * 8; turn > 0; turn--) await Promise.resolve();
      if (random() < 0.05) { fault = "none"; await vi.advanceTimersByTimeAsync(COMPLETE_AFTER_MS); }
      if (random() < 0.1) {
        await Promise.all(waiting.splice(0));
        const saved = await reload(list);
        for (const [key, values] of possible) expect(values.map(entry => entry.value), `seed ${seed}, step ${step}, ${key}`).toContain(JSON.stringify(saved.get(key) ?? null));
        if (random() < 0.5) {
          // The process stops here, and a new one continues with the saved records.
          saves.stop();
          records = saved;
          saves = open(records, list);
          possible.clear();
        }
      }
    }
    await Promise.all(waiting);
    fault = "none";
    await saves.save();
    expect(sorted(await reload(list)), `seed ${seed}`).toEqual(sorted(records));
    saves.stop();
  }
});
