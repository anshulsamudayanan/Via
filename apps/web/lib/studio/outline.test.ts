import { describe, expect, it } from "vitest";

import type { Corner } from "./board-objects";
import { boardOutline } from "./outline";

const line = (a: Corner, b: Corner) => ({ kind: "line" as const, points: [a, b] });
/** 40 x 20 mm, drawn in no order, and not all of it the same way round. */
const board = [line([0, 0], [40, 0]), line([0, 20], [40, 20]), line([40, 20], [40, 0]), line([0, 0], [0, 20])];
const orders = [board, [...board].reverse(), [board[2]!, board[0]!, board[3]!, board[1]!], [board[1]!, board[3]!, board[2]!, board[0]!]];

describe("the board outline", () => {
  it.each(orders)("closes however its lines are drawn", (...lines) => {
    expect(boardOutline(lines)).toEqual({ closed: true, gaps: [], area: 800, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 20 } });
  });

  it("is less by its cut-outs", () => {
    // A circle counts as a ring of 36 corners, as in the engine: 18 sin(10°) = 3.125667 mm² for a radius of 1.
    const hole = { kind: "circle" as const, points: [[10, 10], [11, 10]] as Corner[] };
    const slot = { kind: "rect" as const, points: [[20, 5], [30, 8]] as Corner[] };
    expect(boardOutline([hole, ...board, slot]).area).toBe(766.874333);
  });

  it("has a round end where an arc is", () => {
    // Half of those 36 corners, with a radius of 10: 100 x 9 sin(10°).
    const points: Corner[] = [[40, 0], [50, 10], [40, 20]];
    for (const way of [points, [...points].reverse()]) {
      const arc = { kind: "arc" as const, points: way };
      const [a, b, c] = [board[0]!, board[1]!, board[3]!];
      for (const lines of [[a, b, c, arc], [arc, a, b, c], [a, arc, c, b], [c, b, arc, a], [b, a, arc, c], [arc, c, b, a]]) {
        const { area, closed, bounds } = boardOutline(lines);
        expect([area, closed, bounds?.maxX]).toEqual([956.28336, true, 50]);
      }
    }
  });

  it("says where it is open", () => {
    expect(boardOutline(board.slice(0, 3))).toEqual({ closed: false, gaps: expect.arrayContaining([[0, 0], [0, 20]]), area: null, bounds: { minX: 0, minY: 0, maxX: 40, maxY: 20 } });
    expect(boardOutline([...board.slice(0, 3), line([0, 0.0005], [0, 20])]).closed).toBe(true);
    expect(boardOutline([...board.slice(0, 3), line([0, 0.002], [0, 20])]).gaps).toHaveLength(2);
    expect(boardOutline([])).toEqual({ closed: false, gaps: [], area: null, bounds: null });
  });
});
