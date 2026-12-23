import type { PCBDesign, PcbLayerDef } from "@via/types";
import { describe, expect, it } from "vitest";

import { copperCountProblem, layerNameProblem } from "./board-objects";

const layer = (name: string, side: PcbLayerDef["side"], user_name: string | null = null): PcbLayerDef => ({ index: 0, name, kind: "copper", side, user_name, source_type: "signal" });
/** Copper and dielectrics from the front: a number is a dielectric's thickness, null one that isn't known. */
const board = (...stack: (string | number | null)[]) => {
  const names = stack.filter((s) => typeof s === "string");
  return {
    layers: names.map((n, k) => layer(n, k === 0 ? "top" : n === "B.Cu" ? "bottom" : "inner")),
    stackup: {
      layers: stack.map((s, k) => ({ name: typeof s === "string" ? s : `dielectric ${k}`, type: typeof s === "string" ? "copper" : "core", thickness: typeof s === "string" ? 0.035 : s, material: null, epsilon_r: null, loss_tangent: null })),
    } as unknown as PCBDesign["stackup"],
  };
};

// The same rules as `split` and `_joined` in via_pcb/layer_edit.py.
describe("the number of copper layers", () => {
  it("can change as long as the last sheet of the stackup has room for it", () => {
    const two = board("F.Cu", 1.51, "B.Cu");
    expect([2, 4, 32].map((n) => copperCountProblem(two, n))).toEqual([null, null, null]); // (1.51 - 30 x 0.035) / 31 = 0.015
    const thin = board("F.Cu", 0.1, "B.Cu");
    expect(copperCountProblem(thin, 4)).toBeNull(); // (0.1 - 0.07) / 3 = 0.01
    expect(copperCountProblem(thin, 6)).toMatch(/too thin/); // 4 x 0.035 = 0.14
    expect(copperCountProblem({ ...thin, stackup: null }, 6)).toBeNull();
  });

  it("can't change where the stackup doesn't say enough", () => {
    expect(copperCountProblem(board("F.Cu", 0.2, "In1.Cu", 0.5, 0.5, "B.Cu"), 6)).toMatch(/several sheets/);
    expect(copperCountProblem(board("F.Cu", null, "B.Cu"), 4)).toMatch(/last dielectric/);
    const four = board("F.Cu", 0.2, "In1.Cu", null, "In2.Cu", 0.2, "B.Cu");
    expect(copperCountProblem(four, 6)).toBeNull();
    expect(copperCountProblem(four, 2)).toMatch(/how thick its layers are/);
    expect(copperCountProblem(board("F.Cu", 0.2, "In1.Cu", 1, "In2.Cu", 0.2, "B.Cu"), 2)).toBeNull();
    expect(copperCountProblem(board("F.Cu", 1.51), 4)).toBe("The board has no back copper layer.");
  });
});

it("gives layers names that KiCad takes, and each its own", () => {
  const layers = [layer("F.Cu", "top"), layer("In1.Cu", "inner", "Ground"), layer("B.Cu", "bottom", "F")];
  const problem = (of: string, name: string) => layerNameProblem(layers, of, name);
  expect([problem("F.Cu", "Signals 1"), problem("In1.Cu", "Ground"), problem("B.Cu", "")]).toEqual([null, null, null]);
  expect([problem("F.Cu", "Ground"), problem("F.Cu", "F")]).toEqual(["Another layer is called Ground already.", "Another layer is called F already."]);
  expect(problem("In1.Cu", "F.Cu")).toBe("Another layer is called F.Cu already."); // which has no name of its own
  for (const bad of ["a/b", "a\\b", "50%", "a:b", 'a"', "a*"]) expect(problem("F.Cu", bad)).toMatch(/^KiCad doesn't allow/);
  expect(problem("F.Cu", "signal")).toMatch(/for itself/);
  expect(problem("F.Cu", "x".repeat(65))).toMatch(/64/);
});
