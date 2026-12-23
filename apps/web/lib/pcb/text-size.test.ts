import { describe, expect, it } from "vitest";

import { placeLines, textBox, type TextPlace } from "./text-size";

const text = (value: string, o: Partial<TextPlace> = {}): TextPlace => ({ text: value, x: 0, y: 0, width: 1, height: 1, thickness: 0.15, bold: false, italic: false, rotation: 0, align: "left", valign: "top", mirrored: false, ...o });
const around = (t: TextPlace) => {
  const [xs, ys] = [textBox(t).map((p) => p[0]), textBox(t).map((p) => p[1])];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const lines = "one\ntwo lines\n3";
const middle = { align: "center", valign: "center" } as const;

/** What GetBoundingBox() and the strokes of GetEffectiveTextShape() are in KiCad 9.0.6. */
describe("text sizes", () => {
  it.each<[string, TextPlace, number[]]>([
    ["left and top", text("VIA"), [0, -0.2465, 2.4405, 1.45]],
    ["in the middle", text("VIA", middle), [-1.2202, -0.8482, 1.2202, 0.8482]],
    ["right and bottom", text("VIA", { align: "right", valign: "bottom" }), [-2.4405, -1.45, 0, 0.2465]],
    ["with a pen that is too thick", text("VIA", { thickness: 0.3 }), [0, -0.2975, 2.7405, 1.75]],
    ["twice as high", text("VIA", { height: 2 }), [0, -0.4165, 2.4405, 2.45]],
    ["twice as wide", text("VIA", { width: 2 }), [0, -0.2465, 4.431, 1.45]],
    ["several lines", text(lines), [0, -0.2465, 7.1071, 4.6699]],
    ["several lines in the middle", text(lines, middle), [-3.5536, -2.4582, 3.5536, 2.4582]],
    ["mirrored", text("VIA", { mirrored: true }), [-2.4405, -0.2465, 0, 1.45]],
    ["mirrored and right", text("VIA", { mirrored: true, align: "right" }), [0, -0.2465, 2.4405, 1.45]],
    ["a quarter turn", text("VIA", { rotation: 90, x: 10, y: 20 }), [9.7535, 17.5595, 11.45, 20]],
    ["turned", text("VIA", { rotation: 30, x: 10, y: 20, ...middle }), [8.5191, 18.6553, 11.4809, 21.3447]],
    ["turned and mirrored", text("VIA", { rotation: 30, x: 10, y: 20, mirrored: true }), [7.7632, 19.7865, 10.725, 22.476]],
  ])("knows the box of a text: %s", (_, t, kicad) => {
    around(t).forEach((v, k) => expect(v).toBeCloseTo(kicad[k]!, 3));
  });

  it("writes where KiCad does", () => {
    // The foot of the letters is half a pen above the lowest stroke.
    const foot = (o: Partial<TextPlace>) => placeLines(text("VIA", o))[0]!.y;
    expect(foot({})).toBeCloseTo(1.1148 - 0.075, 3);
    expect(foot({ height: 2 })).toBeCloseTo(2.1624 - 0.075, 3);
    expect(foot(middle)).toBeCloseTo(0.5298 - 0.075, 3);
    expect(foot({ valign: "bottom" })).toBeCloseTo(-0.0552 - 0.075, 3);
    expect(placeLines(text(lines, middle)).at(-1)!.y).toBeCloseTo(2.1398 - 0.075, 3);
  });

  it("reads the marks for bars and small letters", () => {
    expect(placeLines(text("~{RESET} x^{2}")).map((l) => l.text)).toEqual(["RESET x2"]);
    expect(placeLines(text("${TITLE}")).map((l) => l.text)).toEqual(["${TITLE}"]);
  });
});
