import { describe, expect, it } from "vitest";
import { dragPlace, dragShifts, type RowBox } from "../src/admin/queue-drag";

/** Rows under each other, with 8px between them. */
const list = (...heights: number[]): RowBox[] => { let top = 0; return heights.map(height => { const box = { top, left: 0, width: 100, height }; top += height + 8; return box; }); };

describe("the place of a dragged row", () => {
  const rows = list(80, 40, 120, 40);

  it("changes at the middle of a neighbour, for rows of all heights", () => {
    const at = (top: number, current = 0) => dragPlace(rows, 0, { top, left: 0 }, current);
    expect(at(0)).toBe(0);
    expect(at(35)).toBe(1); // The lower edge is past the middle of the 40px row.
    expect(at(120, 1)).toBe(1);
    expect(at(125, 1)).toBe(2);
    expect(at(224, 2)).toBe(3);
  });

  it("goes back by the same path when the drag turns around", () => {
    let place = 0;
    const seen: number[] = [];
    for (const top of [40, 130, 224, 130, 40, 0]) seen.push(place = dragPlace(rows, 0, { top, left: 0 }, place));
    expect(seen).toEqual([1, 2, 3, 2, 1, 0]);
  });

  it("does not switch back and forth on a border", () => {
    let place = 0;
    const seen = new Set<number>();
    for (let i = 0; i < 20; i++) { place = dragPlace(rows, 0, { top: 28 + (i % 2 ? 5 : -5), left: 0 }, place); seen.add(place); }
    expect(seen.size).toBe(1);
  });

  it("shifts the neighbours by the size of the dragged row and ends in a list without gaps", () => {
    const shifts = dragShifts(rows, 0, 2);
    expect(shifts.map(shift => shift.y)).toEqual([176, -88, -88, 0]);
    const tops = [1, 2, 0].map(index => rows[index]!.top + shifts[index]!.y);
    expect(tops).toEqual([0, 48, 176]);
    expect(dragShifts(rows, 3, 1).map(shift => shift.y)).toEqual([0, 48, 48, -176]);
  });

  it("uses the nearest place in a grid of tiles", () => {
    const tiles = [0, 1, 2, 3].map(index => ({ left: (index % 2) * 110, top: Math.floor(index / 2) * 90, width: 100, height: 80 }));
    expect(dragPlace(tiles, 0, { top: 5, left: 108 }, 0)).toBe(1);
    expect(dragPlace(tiles, 0, { top: 88, left: 2 }, 1)).toBe(2);
    expect(dragShifts(tiles, 0, 2)).toEqual([{ x: 0, y: 90 }, { x: -110, y: 0 }, { x: 110, y: -90 }, { x: 0, y: 0 }]);
    // Two tiles on different lines, beside a tile of another queue.
    expect(dragShifts([tiles[1]!, tiles[2]!], 0, 1)).toEqual([{ x: -110, y: 90 }, { x: 110, y: -90 }]);
  });
});
