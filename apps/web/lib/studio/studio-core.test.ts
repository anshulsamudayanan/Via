import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import { roundRectPolygon } from "@/lib/pcb/geometry";
import { buildRenderModel } from "@/lib/pcb/render-model";
import { screenToWorld, worldToScreen, zoomAt } from "@/lib/pcb/viewport";
import board from "@/test/fixtures/reference-board.json";

import { exactLength, formatLength, gridLabel, parseAngle, parseLength, snap, visibleStep } from "./grid";
import { distanceTo, objectsAt, objectsIn, touchesRect } from "./hit-test";
import { buildScene, KIND, netObjects, type Scene } from "./scene";
import { SpatialIndex } from "./spatial-index";

/*
 * Expected values are worked out by hand from tests/engineering/fixtures/via_reference_v8.kicad_pcb:
 *   R1 at (110, 110), pads 0.8 x 0.95 roundrect (ratio 0.25) at x = 109.175 (VCC) and 110.825 (SIG)
 *   C1 at (120, 115) rotated 90 degrees on B.Cu, pads 0.9 x 0.95 at y = 115.775 (SIG) and 114.225 (GND)
 *   J1 at (140, 115), two 1.7 mm through-hole pads; via at (118, 110), 0.6 mm (SIG)
 *   VCC tracks 0.25 mm: (109.175,110)-(109.175,105)-(140,105)-(140,115)
 *   SIG arc on B.Cu 0.3 mm: (120,112) through (121,113) to (120,114)
 *   GND zone border (101,101)-(149,129); board outline (100,100)-(150,130), 0.05 mm line
 */
const design = board as unknown as PCBDesign;
const make = (d: PCBDesign) => {
  const scene = buildScene(d, buildRenderModel(d));
  return { scene, index: new SpatialIndex(scene) };
};
const { scene, index } = make(design);
const any = () => true;
const label = (s: Scene, i: number | undefined) => (i === undefined ? null : `${Object.keys(KIND)[s.kind[i]!]}:${s.labels[i]}`);
const pick = (x: number, y: number, tol = 0, ok: (i: number) => boolean = any) => label(scene, objectsAt(scene, index, x, y, tol, ok)[0]);
const find = (l: string) => {
  for (let i = 0; i < scene.count; i++) if (label(scene, i) === l) return i;
  throw new Error(`no ${l}`);
};
const only = (...kinds: (keyof typeof KIND)[]) => (i: number) => kinds.some((k) => KIND[k] === scene.kind[i]);

describe("scene", () => {
  it("has one object per component, pad, track, via, zone and drawing, with the design's ids", () => {
    const count = (k: keyof typeof KIND) => scene.kind.filter((v) => v === KIND[k]).length;
    expect([count("component"), count("pad"), count("track"), count("via"), count("zone")]).toEqual([4, 7, 8, 1, 1]);
    expect(count("graphic")).toBe(5); // 4 outline lines and the silkscreen circle
    expect(scene.stableIds).toBe(true);
    expect(scene.ids[find("component:R1")]).toBe("a1f0b6a4-0000-4000-8000-000000000001");
    expect(new Set(scene.ids).size).toBe(scene.count);
  });

  it("links pads to their component and objects to their net", () => {
    const pad = find("pad:R1.2");
    expect(scene.labels[scene.parent[pad]!]).toBe("R1");
    const sig = scene.nets.findIndex((n) => n.name === "SIG");
    expect(scene.net[pad]).toBe(sig);
    // SIG: 2 pads, 1 via, and the tracks (110.825,110)-(118,110), (118,110)-(120,112), the arc, (120,114)-(120,115.775)
    expect(scene.nets[sig]).toMatchObject({ pads: 2, vias: 1, tracks: 4, zones: 0 });
    expect(scene.nets[sig]!.length).toBeCloseTo(7.175 + Math.SQRT2 * 2 + Math.PI + 1.775, 5);
    expect(netObjects(scene, sig)).toHaveLength(7);
  });

  it("says when a design has no object ids (schema 1.0) and still gives every object a distinct key", () => {
    const old = structuredClone(design);
    for (const c of old.components) {
      delete c.id;
      for (const p of c.pads) delete p.id;
    }
    const s = make(old).scene;
    expect(s.stableIds).toBe(false);
    expect(new Set(s.ids).size).toBe(s.count);
  });
});

describe("picking", () => {
  it("hits a track up to its true edge", () => {
    // The VCC track along y = 105 is 0.25 wide: its edge is at 105.125.
    expect(pick(125, 105.124, 0, only("track"))).toBe("track:VCC");
    expect(pick(125, 105.126, 0, only("track"))).toBeNull();
    expect(distanceTo(scene, objectsAt(scene, index, 125, 105, 0, only("track"))[0]!, 125, 105.325)).toBeCloseTo(0.2, 9);
  });

  it("uses the tolerance for near misses only", () => {
    expect(pick(125, 105.2, 0.1, only("track"))).toBe("track:VCC");
    expect(pick(125, 105.3, 0.1, only("track"))).toBeNull();
  });

  it("follows the rounded corner of a roundrect pad", () => {
    // R1.1 spans x 108.775 to 109.575, y 109.525 to 110.475; corner radius 0.25 * 0.8 = 0.2.
    const pad = find("pad:R1.1");
    expect(distanceTo(scene, pad, 108.78, 110)).toBe(0);
    // The square corner is outside: 0.2 * (sqrt(2) - 1) = 0.0828 mm from the arc (sampled at 22.5 degrees).
    expect(distanceTo(scene, pad, 108.775, 109.525)).toBeCloseTo(0.2 * (Math.SQRT2 - 1), 2);
  });

  it("rotates pads with their footprint", () => {
    // C1 is turned 90 degrees: pad 2 (local x 0.775) sits at y = 114.225 and is 0.95 wide in x.
    expect(pick(120.4, 114.225, 0, only("pad"))).toBe("pad:C1.2");
    expect(pick(120.46, 114.225, 0, only("pad"))).toBe("pad:C1.2");
    expect(pick(120.48, 114.225, 0, only("pad"))).toBeNull();
  });

  it("hits an arc on its curve, not on its chord", () => {
    expect(pick(121, 113, 0, only("track"))).toBe("track:SIG");
    expect(pick(120, 113, 0, only("track"))).toBeNull();
  });

  it("prefers pad, then via, then track, and lists what is underneath", () => {
    expect(pick(109.175, 110)).toBe("pad:R1.1");
    expect(objectsAt(scene, index, 109.175, 110, 0, any).map((i) => label(scene, i))).toEqual(["pad:R1.1", "track:VCC", "component:R1"]);
    expect(pick(118, 110)).toBe("via:SIG");
    expect(pick(118.35, 110)).toBeNull(); // 0.3 radius
  });

  it("prefers the active layer among objects of one kind", () => {
    // At the via, SIG has a track on F.Cu and one on B.Cu.
    const onLayer = (l: string) => (i: number) => scene.layerSets[scene.layers[i]!]!.includes(l);
    const at = (l: string) => scene.layerSets[scene.layers[objectsAt(scene, index, 118, 110, 0, only("track"), onLayer(l))[0]!]!];
    expect(at("F.Cu")).toEqual(["F.Cu"]);
    expect(at("B.Cu")).toEqual(["B.Cu"]);
  });

  it("picks a zone by its border only", () => {
    expect(pick(101, 120, 0.05)).toBe("zone:GND");
    expect(pick(105, 120)).toBeNull();
  });

  it("picks the board edge", () => {
    expect(pick(130, 100.02)).toBe("graphic:Edge.Cuts");
  });
});

describe("box selection", () => {
  const labels = (box: [number, number, number, number], enclosed: boolean, ok = any as (i: number) => boolean) =>
    objectsIn(scene, index, { minX: box[0], minY: box[1], maxX: box[2], maxY: box[3] }, enclosed, ok).map((i) => label(scene, i));

  it("takes only what is fully inside when enclosing", () => {
    // Around the via and nothing else: tracks reach outside.
    expect(labels([117.6, 109.6, 118.4, 110.4], true)).toEqual(["via:SIG"]);
  });
  it("takes everything it touches when crossing", () => {
    expect(labels([117.6, 109.6, 118.4, 110.4], false)).toEqual(["via:SIG", "track:SIG", "track:SIG"]);
  });
  it("selects the part, not its pads, unless parts are filtered out", () => {
    const box: [number, number, number, number] = [107, 108, 113, 112];
    expect(labels(box, true)).toEqual(["component:R1"]);
    expect(labels(box, true, only("pad"))).toEqual(["pad:R1.1", "pad:R1.2"]);
  });
  it("tests the real shape, not the bounding box", () => {
    // The box is inside the bounding box of the diagonal (118,110)-(120,112) but away from the copper.
    const diagonal = objectsAt(scene, index, 119, 111, 0, only("track"))[0]!;
    expect(touchesRect(scene, diagonal, { minX: 119.5, minY: 110, maxX: 119.9, maxY: 110.5 })).toBe(false);
    expect(touchesRect(scene, diagonal, { minX: 118.9, minY: 110.9, maxX: 119.1, maxY: 111.1 })).toBe(true);
  });
  it("finds a pad when the box is entirely inside it", () => {
    expect(labels([109.1, 109.9, 109.2, 110.1], false, only("pad"))).toEqual(["pad:R1.1"]);
  });
});

describe("spatial index", () => {
  it("returns exactly what a full scan returns, once each", () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let n = 0; n < 200; n++) {
      const x = 95 + rnd() * 60;
      const y = 95 + rnd() * 40;
      const box = { minX: x, minY: y, maxX: x + rnd() * 20, maxY: y + rnd() * 20 };
      const got: number[] = [];
      index.each(box, (i) => got.push(i));
      const want = Array.from({ length: scene.count }, (_, i) => i).filter(
        (i) => scene.bounds[4 * i]! <= box.maxX && scene.bounds[4 * i + 2]! >= box.minX && scene.bounds[4 * i + 1]! <= box.maxY && scene.bounds[4 * i + 3]! >= box.minY,
      );
      expect(got.sort((a, b) => a - b)).toEqual(want);
    }
  });
  it("handles an empty board", () => {
    const empty = { ...design, components: [], tracks: [], vias: [], zones: [], graphics: [], texts: [], outline: { ...design.outline, graphics: [] } };
    const e = make(empty);
    expect(e.scene.count).toBe(0);
    expect(objectsAt(e.scene, e.index, 0, 0, 1, any)).toEqual([]);
  });
});

describe("grid and coordinates", () => {
  it("snaps to the nearest grid point, on both sides of the origin", () => {
    expect(snap(1.26, 0.5)).toBe(1.5);
    expect(snap(-1.26, 0.5)).toBe(-1.5);
    expect(snap(0.3000001, 0.1)).toBe(0.3); // no 0.30000000000000004
    expect(snap(3.9, 1.27)).toBe(3.81);
    expect(Object.is(snap(-0.01, 0.5), 0)).toBe(true);
  });
  it("converts units for display only", () => {
    expect(formatLength(2.54, "mil")).toBe("100.0");
    expect(formatLength(2.54, "mm")).toBe("2.540");
    expect(gridLabel(1.27, "mil")).toBe("50 mil");
  });
  it("reads lengths as people type them, and writes them without losing anything", () => {
    expect([" 12.5 ", "12,5 mm", "-.5", "+3.", "100 mil", "100mils", "0.1in", '0.1"'].map((t) => parseLength(t, "mm"))).toEqual([12.5, 12.5, -0.5, 3, 2.54, 2.54, 2.54, 2.54]);
    expect([parseLength("100", "mil"), parseLength("2.54mm", "mil"), parseLength("-0", "mm")]).toEqual([2.54, 2.54, 0]);
    expect(["", "mm", "1.2.3", "1 200", "1e3", "12 furlongs", "R1"].map((t) => parseLength(t, "mm"))).toEqual(Array(7).fill(null));
    expect(["45", "-90°", "22,5 deg"].map(parseAngle)).toEqual([45, -90, 22.5]);
    expect(parseAngle("north")).toBeNull();
    expect([exactLength(110, "mm"), exactLength(63.123456, "mm"), exactLength(2.54, "mil"), exactLength(0.1 + 0.2, "mm")]).toEqual(["110", "63.123456", "100", "0.3"]);
  });
  it("thins the drawn grid as 1, 2, 5, 10 so lines never crowd", () => {
    expect(visibleStep(1, 20)).toBe(1);
    expect(visibleStep(1, 5)).toBe(2); // 10 px
    expect(visibleStep(1, 2)).toBe(5); // 10 px
    expect(visibleStep(0.1, 1)).toBeCloseTo(10, 9);
  });
  it("keeps the point under the cursor fixed while zooming, at any scale", () => {
    let vp = { scale: 12, tx: -900, ty: -1100 };
    for (const f of [1.5, 8, 0.2, 40, 0.01]) {
      const before = screenToWorld(vp, 333, 222);
      vp = zoomAt(vp, f, 333, 222, 0.5);
      const [sx, sy] = worldToScreen(vp, ...before);
      expect(sx).toBeCloseTo(333, 6);
      expect(sy).toBeCloseTo(222, 6);
    }
  });
});

describe("roundRectPolygon", () => {
  it("stays inside the pad size and falls back to a rectangle at ratio 0", () => {
    const p = roundRectPolygon(0, 0, 2, 1, 0.25, 0);
    const xs = p.filter((_, i) => i % 2 === 0);
    const ys = p.filter((_, i) => i % 2 === 1);
    expect([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)].map((v) => Number(v.toFixed(9)))).toEqual([-1, 1, -0.5, 0.5]);
    expect(roundRectPolygon(0, 0, 2, 1, 0, 0)).toHaveLength(8);
  });
});
