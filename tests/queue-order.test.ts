import { describe, expect, it } from "vitest";
import { moveInQueue, parseQueueMove, queueOrder, type QueueEntry } from "@tantalar/contracts";

const entry = (id: string, position: number, kind: QueueEntry["kind"] = "waiting"): QueueEntry => ({ id, position, kind });
const order = (entries: readonly QueueEntry[], move: Parameters<typeof moveInQueue>[1]) => {
  const { positions, result } = moveInQueue(entries, move);
  return { result, order: [...positions].sort((a, b) => a[1] - b[1]).map(([id]) => id) };
};

describe("queue moves", () => {
  const queue = [entry("run", 5, "started"), entry("a", 1), entry("b", 2), entry("hold", 3, "other"), entry("c", 7)];

  it("puts started downloads first and keeps paused ones in their place", () => {
    expect(order(queue, { downloadId: "c", step: "first" })).toEqual({
      result: { moved: true, started: ["run"], waiting: ["c", "a", "b"] }, order: ["run", "c", "a", "hold", "b"],
    });
  });

  it("moves by step and beside another download", () => {
    const waiting = (move: Partial<Parameters<typeof moveInQueue>[1]>) => {
      const { result } = moveInQueue(queue, { downloadId: "b", ...move });
      return result.moved ? result.waiting : result.reason;
    };
    expect(waiting({ step: "earlier" })).toEqual(["b", "a", "c"]);
    expect(waiting({ step: "later" })).toEqual(["a", "c", "b"]);
    expect(waiting({ step: "last" })).toEqual(["a", "c", "b"]);
    expect(waiting({ before: "a" })).toEqual(["b", "a", "c"]);
    expect(waiting({ after: "c" })).toEqual(["a", "c", "b"]);
    expect(waiting({ after: "b" })).toEqual(["a", "b", "c"]);
  });

  it("refuses started and paused downloads, and an order that changed", () => {
    const reason = (move: Parameters<typeof moveInQueue>[1]) => { const { result, positions } = moveInQueue(queue, move); expect(positions.size).toBe(0); return !result.moved && result.reason; };
    expect(reason({ downloadId: "run", step: "last" })).toBe("not_waiting");
    expect(reason({ downloadId: "gone", step: "last" })).toBe("not_waiting");
    expect(reason({ downloadId: "a", before: "run" })).toBe("target_not_waiting");
    expect(reason({ downloadId: "a", after: "hold" })).toBe("target_not_waiting");
    expect(reason({ downloadId: "a", step: "last", seen: ["b", "a", "c"] })).toBe("order_changed");
  });

  it("accepts the move when other downloads only started, left or arrived", () => {
    expect(moveInQueue(queue, { downloadId: "c", step: "first", seen: ["run", "gone", "a", "c"] }).result.moved).toBe(true);
  });

  it("orders equal positions by ID, so a reload keeps the order", () => {
    expect(queueOrder([entry("b", 1), entry("a", 1)]).waiting).toEqual(["a", "b"]);
    expect(queueOrder([entry("a", 1), entry("b", 1)]).waiting).toEqual(["a", "b"]);
  });

  it("reads only a move with one destination", () => {
    expect(parseQueueMove({ downloadId: "a", step: "first" })).toEqual({ downloadId: "a", step: "first" });
    for (const bad of [{ downloadId: "a" }, { step: "first" }, { downloadId: "a", step: "top" }, { downloadId: "a", before: "b", after: "c" },
      { downloadId: "a", before: "" }, { downloadId: "a", step: "first", seen: "b" }, { downloadId: "a", step: "first", seen: [1] }]) {
      expect(parseQueueMove(bad)).toBeNull();
    }
  });
});
