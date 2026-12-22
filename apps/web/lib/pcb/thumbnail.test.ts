import { describe, expect, it } from "vitest";

import { type LayerPrims, NO_PARTS, type RenderModel } from "./render-model";
import { renderThumbnail, THUMBNAIL_VERSION } from "./thumbnail";
import { getThumbnail, putThumbnail } from "./thumbnail-cache";

const layer = (o: Partial<LayerPrims>): LayerPrims => ({
  name: "L", kind: "copper", side: "top", order: 0, innerIndex: 0, visibleByDefault: true,
  tracks: [], zones: [], drawings: { strokes: [], fills: [], circles: [] }, parts: NO_PARTS, ...o,
});

/** A 20 x 10 mm board: one top track, one bottom track, one top pad, one via, an outline. */
const model = (): RenderModel => ({
  bounds: { minX: 0, minY: 0, maxX: 20, maxY: 10 },
  layers: [
    layer({ name: "F.Cu", tracks: [{ width: 0.25, segments: [2, 2, 12, 2], polylines: [] }], parts: { ...NO_PARTS, padPolygons: [[3, 3, 4, 3, 4, 4, 3, 4]] } }),
    layer({ name: "B.Cu", side: "bottom", tracks: [{ width: 0.25, segments: [5, 5, 15, 5], polylines: [] }] }),
    layer({ name: "Edge.Cuts", kind: "edge", side: "none", drawings: { strokes: [{ width: 0.1, segments: [0, 0, 20, 0], polylines: [] }], fills: [], circles: [] } }),
  ],
  vias: [{ x: 8, y: 8, r: 0.4, width: 0 }],
  holes: { polygons: [], circles: [] },
  components: [],
  counts: { tracks: 2, pads: 1, vias: 1, zones: 0, components: 0 },
});

describe("renderThumbnail", () => {
  it("draws the board's own geometry, top and bottom separately", () => {
    const t = renderThumbnail(model())!;
    expect(t.version).toBe(THUMBNAIL_VERSION);
    expect(t.top).toContain("M2 2L12 2");
    expect(t.top).not.toContain("M5 5L15 5");
    expect(t.top).toContain('<circle cx="8" cy="8" r="0.4"');
    expect(t.top).toContain("M3 3L4 3L4 4L3 4Z");
    expect(t.bottom).toContain("M5 5L15 5");
    expect(t.bottom).not.toContain("M2 2L12 2");
    // The outline appears on both sides.
    expect(t.top).toContain("M0 0L20 0");
    expect(t.bottom).toContain("M0 0L20 0");
  });

  it("mirrors the bottom as if the board were flipped, and frames the board with a margin", () => {
    const t = renderThumbnail(model())!;
    expect(t.bottom.startsWith('<g transform="translate(')).toBe(true);
    expect(t.bottom).toContain("scale(-1 1)");
    const [x, y, w, h] = t.viewBox.split(" ").map(Number);
    expect(x).toBeLessThan(0);
    expect(y).toBeLessThan(0);
    expect(w).toBeGreaterThan(20);
    expect(h).toBeGreaterThan(10);
    expect(t.aspect).toBeCloseTo(w! / h!, 5);
  });

  it("keeps hairline strokes visible", () => {
    const m = model();
    m.layers[0]!.tracks = [{ width: 0.01, segments: [1, 1, 2, 1], polylines: [] }];
    expect(renderThumbnail(m)!.top).toContain('stroke-width="0.12"');
  });

  it("returns null for a board with no extent, so cards show their fallback", () => {
    const m = model();
    m.bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    expect(renderThumbnail(m)).toBeNull();
  });
});

describe("thumbnail cache", () => {
  it("returns what was stored for a revision, and nothing for another", async () => {
    const t = renderThumbnail(model())!;
    expect(await getThumbnail("rev-a")).toBeNull();
    await putThumbnail("rev-a", t);
    expect(await getThumbnail("rev-a")).toEqual(t);
    expect(await getThumbnail("rev-b")).toBeNull();
  });
});
