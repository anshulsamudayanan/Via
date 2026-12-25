/**
 * Render model: the viewer's own, draw-ready representation of a parsed board.
 *
 * It is derived from VIA's normalized `PCBDesign` (the API contract) and owns
 * every rendering concern: resolved pad outlines, sampled arcs, per-layer and
 * per-width grouping, draw order, default visibility and component bounding
 * boxes for selection. Renderers (Canvas today, possibly WebGL later) consume
 * only this model, so the data model never has to change for rendering.
 *
 * Arrays of coordinates are flat: [x0, y0, x1, y1, ...] (millimetres).
 *
 * What components draw is kept apart from what the board draws, so that Studio can replace the first
 * without touching the second. Containers of shapes are never changed in place: an edit puts a new one
 * in the model, which is how the renderer knows what to trace again.
 */

import type { Footprint, Graphic, LayerKind, Pad, PCBDesign, PcbLayerDef, Side, YAxis, ZoneFill } from "@via/types";

import { arcPolyline, type Bounds, emptyBounds, extend, extendFlat, isEmpty, octagonPolygon, rectPolygon, rotate, roundRectPolygon, stadiumPolygon } from "./geometry";
import type { TextPlace } from "./text-size";

export interface StrokeGroup {
  width: number;
  /** Independent segments: x1, y1, x2, y2 per segment. */
  segments: number[];
  /** Open polylines (arcs, multi-point graphics). */
  polylines: number[][];
}

export interface Circle {
  x: number;
  y: number;
  r: number;
  /** Stroke width; 0 means filled. */
  width: number;
}

export interface Drawings {
  strokes: StrokeGroup[];
  fills: number[][];
  circles: Circle[];
}

/** What the components have on one layer. */
export interface PartShapes extends Drawings {
  padPolygons: number[][];
  padCircles: Circle[];
}

export interface Holes {
  polygons: number[][];
  circles: Circle[];
}

/** An island of copper that a zone is filled with. */
export interface Pour {
  /** The zone it belongs to, by its place in the design. */
  zone: number;
  /** x and y of every corner, the first one again at the end. */
  corners: Float64Array;
  /** How far copper reaches beyond the corners. */
  reach: number;
}

/** Zones by their borders. Those of cut-outs go the other way round, so that a path of all of them leaves the cut-outs free. */
export interface ZoneShapes {
  filled: number[][];
  /** What isn't filled yet, or isn't known to be. */
  empty: number[][];
  keepouts: number[][];
}

export interface LayerPrims {
  name: string;
  kind: LayerKind;
  side: Side;
  /** Draw order: lower first. */
  order: number;
  /** Index among inner copper layers (for colouring). */
  innerIndex: number;
  visibleByDefault: boolean;
  tracks: StrokeGroup[];
  zones: ZoneShapes;
  pours: readonly Pick<Pour, "zone" | "corners" | "reach">[];
  /** Drawn on the board itself, outside any component. */
  drawings: Drawings;
  /** Written on the board itself. */
  texts: readonly TextPlace[];
  parts: PartShapes;
}

/** A pad's copper: one of the two. */
export interface PadOutline {
  polygon?: number[];
  circle?: Circle;
}

export interface RenderComponent {
  index: number;
  reference: string;
  value: string | null;
  footprint: string;
  side: Side;
  x: number;
  y: number;
  rotation: number;
  bbox: Bounds;
  /** Copper of each pad, in the footprint's order. */
  pads: PadOutline[];
  source: Footprint;
}

export interface RenderModel {
  bounds: Bounds;
  layers: LayerPrims[];
  vias: Circle[];
  /** Plated and non-plated holes (drawn last, in the background colour). */
  holes: Holes;
  components: RenderComponent[];
  counts: { tracks: number; pads: number; vias: number; zones: number; components: number };
  /** Which way Y counts in the board's own tool. Everything drawn counts it down. */
  yAxis: YAxis;
}

// ------------------------------------------------------------------ layer order

const DEFAULT_VISIBLE: Partial<Record<LayerKind, boolean>> = { copper: true, silkscreen: true, edge: true };

function layerOrder(kind: LayerKind, side: Side, innerIndex: number): number {
  if (side === "bottom") return kind === "copper" ? 20 : kind === "silkscreen" ? 12 : 5;
  if (side === "inner") return 30 + (16 - innerIndex) * 0.1;
  if (side === "top") {
    if (kind === "copper") return 50;
    if (kind === "solder_mask" || kind === "solder_paste" || kind === "adhesive") return 55;
    if (kind === "silkscreen") return 60;
    return 62;
  }
  if (kind === "edge") return 80;
  return 70;
}

// ------------------------------------------------------------------ builders

/** Strokes are grouped by width to a micrometre. */
export const strokeWidth = (width: number): number => Math.round(width * 1000) / 1000;

export function addStroke(groups: Map<number, StrokeGroup>, width: number, seg?: number[], poly?: number[]): void {
  const key = strokeWidth(width);
  let g = groups.get(key);
  if (!g) {
    g = { width: key, segments: [], polylines: [] };
    groups.set(key, g);
  }
  if (seg) g.segments.push(...seg);
  if (poly) g.polylines.push(poly);
}

interface LayerBuild {
  prims: LayerPrims;
  tracks: Map<number, StrokeGroup>;
  drawings: Sheet;
  zones: ZoneShapes;
  pours: Pour[];
  texts: TextPlace[];
}

/** A pad's copper outline as VIA's model describes it (shared by drawing and picking). */
export function padOutline(pad: Pad): PadOutline {
  // KiCad's drill offset moves the copper, along the pad's own axes; the hole stays at the pad's position.
  const [dx, dy] = rotate([pad.drill?.offset?.x ?? 0, pad.drill?.offset?.y ?? 0], pad.rotation);
  const [x, y] = [pad.position.x + dx, pad.position.y + dy];
  const { x: w, y: h } = pad.size;
  // KiCad writes many round pads as an oval with equal sides.
  if (pad.shape === "circle" || (pad.shape === "oval" && Math.abs(w - h) < 1e-9)) return { circle: { x, y, r: w / 2, width: 0 } };
  if (pad.shape === "oval") return { polygon: stadiumPolygon(x, y, w, h, pad.rotation) };
  if (pad.shape === "roundrect" && pad.roundrect_ratio) return { polygon: roundRectPolygon(x, y, w, h, pad.roundrect_ratio, pad.rotation) };
  if (pad.shape === "octagon") return { polygon: octagonPolygon(x, y, w, pad.rotation) };
  // rect; and trapezoid, chamfered_rect, custom: drawn as their (rotated) bounding rectangle.
  return { polygon: rectPolygon(x, y, w, h, pad.rotation) };
}

/** Drawings while they are collected, with the strokes found by width. */
type Sheet<T extends Drawings = Drawings> = Omit<T, "strokes"> & { strokes: Map<number, StrokeGroup> };

export const sheet = (): Sheet => ({ strokes: new Map(), fills: [], circles: [] });
const partSheet = (): Sheet<PartShapes> => ({ ...sheet(), padPolygons: [], padCircles: [] });
export const finished = <T extends Drawings>(s: Sheet<T>): T => ({ ...s, strokes: [...s.strokes.values()] }) as unknown as T;

/** KiCad draws the edge of a shape with a pen, whether it is filled or not. */
export function addGraphic(p: Sheet, g: Graphic): void {
  const pts = g.points;
  const area = (corners: number[]) => {
    if (g.filled) p.fills.push(corners);
    if (!g.filled || g.width > 0) addStroke(p.strokes, g.width, undefined, [...corners, corners[0]!, corners[1]!]);
  };
  switch (g.kind) {
    case "line":
      if (pts.length >= 2) addStroke(p.strokes, g.width, [pts[0]!.x, pts[0]!.y, pts[1]!.x, pts[1]!.y]);
      break;
    case "arc":
      if (pts.length >= 3) {
        addStroke(p.strokes, g.width, undefined, arcPolyline([pts[0]!.x, pts[0]!.y], [pts[1]!.x, pts[1]!.y], [pts[2]!.x, pts[2]!.y]));
      }
      break;
    case "circle":
      if (pts.length >= 2) {
        const r = Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
        p.circles.push({ x: pts[0]!.x, y: pts[0]!.y, r: g.filled ? r + Math.max(g.width, 0) / 2 : r, width: g.filled ? 0 : Math.max(g.width, 0) });
      }
      break;
    case "rect":
      if (pts.length >= 2) {
        const [a, b] = [pts[0]!, pts[1]!];
        area([a.x, a.y, b.x, a.y, b.x, b.y, a.x, b.y]);
      }
      break;
    case "polygon":
      if (pts.length >= 2) area(pts.flatMap((q) => [q.x, q.y]));
  }
}

/** The corners of an island in mm, the first one again at the end. */
export function fillCorners({ path }: ZoneFill): Float64Array {
  const out = new Float64Array(path.length + 2);
  let [x, y] = [0, 0];
  for (let k = 0; k + 1 < path.length; k += 2) {
    out[k] = (x += path[k]!) / 10_000;
    out[k + 1] = (y += path[k + 1]!) / 10_000;
  }
  out.set(out.subarray(0, 2), path.length);
  return out;
}

/** The borders of a zone: its outline one way round, its cut-outs the other. */
export const zoneBorders = (outline: readonly (readonly [number, number])[], holes: readonly (readonly (readonly [number, number])[])[]): number[][] =>
  [outline, ...holes].map((ring, k) => {
    const turn = ring.reduce((sum, [x, y], i) => sum + (x - ring[0]![0]) * (ring[(i + 1) % ring.length]![1] - ring[0]![1]) - (ring[(i + 1) % ring.length]![0] - ring[0]![0]) * (y - ring[0]![1]), 0);
    return (turn > 0 === (k === 0) ? ring : ring.toReversed()).flat();
  });

export const NO_ZONES: ZoneShapes = { filled: [], empty: [], keepouts: [] };

function graphicBounds(b: Bounds, g: Graphic): void {
  if (g.kind === "circle" && g.points.length >= 2) {
    const c = g.points[0]!;
    const r = Math.hypot(g.points[1]!.x - c.x, g.points[1]!.y - c.y);
    extend(b, c.x, c.y, r);
    return;
  }
  for (const q of g.points) extend(b, q.x, q.y);
}

const BBOX_LAYER_KINDS = new Set<LayerKind>(["courtyard", "fabrication", "silkscreen"]);

/** What kind a layer is, by name. */
export type KindOf = (layer: string) => LayerKind | undefined;

export function layerKinds(layers: readonly PcbLayerDef[]): KindOf {
  const kinds = new Map(layers.map((l) => [l.name, l.kind]));
  return (name) => kinds.get(name) ?? (name.endsWith(".Cu") ? "copper" : undefined);
}

/** A component ready to draw and pick. Studio calls this again after an edit. */
export function renderComponent(c: Footprint, index: number, kindOf: KindOf): RenderComponent {
  const bbox = emptyBounds();
  const fallback = emptyBounds();
  const pads = c.pads.map(padOutline);
  for (const { polygon, circle } of pads) {
    if (polygon) extendFlat(bbox, polygon);
    if (circle) extend(bbox, circle.x, circle.y, circle.r);
  }
  for (const g of c.graphics) {
    const kind = kindOf(g.layer);
    if (kind && BBOX_LAYER_KINDS.has(kind)) graphicBounds(kind === "courtyard" ? bbox : fallback, g);
  }
  if (isEmpty(bbox)) Object.assign(bbox, fallback);
  if (isEmpty(bbox)) extend(bbox, c.position.x, c.position.y, 0.5);
  return {
    index, reference: c.reference, value: c.value, footprint: c.footprint, side: c.side,
    x: c.position.x, y: c.position.y, rotation: c.rotation, bbox, pads, source: c,
  };
}

/** Pads, holes and drawings of `components`, by layer. */
export function partShapes(components: Iterable<RenderComponent>, kindOf: KindOf): { layers: Map<string, PartShapes>; holes: Holes } {
  const sheets = new Map<string, Sheet<PartShapes>>();
  const on = (name: string) => {
    let s = sheets.get(name);
    if (!s) sheets.set(name, (s = partSheet()));
    return s;
  };
  const holes: Holes = { polygons: [], circles: [] };
  for (const c of components) {
    c.source.pads.forEach((pad, k) => {
      const { polygon, circle } = c.pads[k]!;
      for (const name of pad.layers) {
        if (kindOf(name) !== "copper") continue;
        if (polygon) on(name).padPolygons.push(polygon);
        if (circle) on(name).padCircles.push(circle);
      }
      if (pad.drill && pad.drill.diameter > 0) {
        const { x, y } = pad.position;
        if (pad.drill.slot_length) holes.polygons.push(stadiumPolygon(x, y, pad.drill.diameter, pad.drill.slot_length, pad.rotation));
        else holes.circles.push({ x, y, r: pad.drill.diameter / 2, width: 0 });
      }
    });
    for (const g of c.source.graphics) addGraphic(on(g.layer), g);
  }
  return { layers: new Map([...sheets].map(([name, s]) => [name, finished(s)])), holes };
}

export const NO_PARTS: PartShapes = { padPolygons: [], padCircles: [], strokes: [], fills: [], circles: [] };

/** Outline drawings that belong to the board. Those of footprints (a slot under a connector) come after them. */
export function ownOutline(design: PCBDesign): Graphic[] {
  const ofParts = design.components.reduce((n, c) => n + c.graphics.filter((g) => g.layer === "Edge.Cuts").length, 0);
  return design.outline.graphics.slice(0, design.outline.graphics.length - ofParts);
}

/** A layer with nothing on it. `innerIndex`: which of the inner copper layers it is. */
export function emptyLayer(name: string, kind: LayerKind, side: Side, innerIndex: number): LayerPrims {
  return {
    name, kind, side, order: layerOrder(kind, side, innerIndex), innerIndex, visibleByDefault: DEFAULT_VISIBLE[kind] ?? false,
    tracks: [], zones: NO_ZONES, pours: [], drawings: { strokes: [], fills: [], circles: [] }, texts: [], parts: NO_PARTS,
  };
}

export const inOrder = (a: LayerPrims, b: LayerPrims): number => a.order - b.order || a.name.localeCompare(b.name);

/** `alsoLayers`: layers to include although nothing is on them yet. */
export function buildRenderModel(design: PCBDesign, alsoLayers: (used: string[]) => string[] = () => []): RenderModel {
  const layerDefs = new Map(design.layers.map((l) => [l.name, l]));
  const kindOf = layerKinds(design.layers);
  let innerCounter = 0;
  const innerIndex = new Map<string, number>();
  for (const l of design.layers) if (l.kind === "copper" && l.side === "inner") innerIndex.set(l.name, innerCounter++);

  const builds = new Map<string, LayerBuild>();
  const layer = (name: string) => {
    let b = builds.get(name);
    if (!b) {
      const side: Side = layerDefs.get(name)?.side ?? (name.startsWith("F.") ? "top" : name.startsWith("B.") ? "bottom" : "none");
      const prims = emptyLayer(name, kindOf(name) ?? "user", side, innerIndex.get(name) ?? 0);
      b = { prims, tracks: new Map(), drawings: sheet(), zones: { filled: [], empty: [], keepouts: [] }, pours: [], texts: [] };
      builds.set(name, b);
    }
    return b;
  };

  // Tracks
  for (const t of design.tracks) {
    const b = layer(t.layer);
    if (t.kind === "arc" && t.mid) {
      addStroke(b.tracks, t.width, undefined, arcPolyline([t.start.x, t.start.y], [t.mid.x, t.mid.y], [t.end.x, t.end.y]));
    } else {
      addStroke(b.tracks, t.width, [t.start.x, t.start.y, t.end.x, t.end.y]);
    }
  }

  let zoneCount = 0;
  design.zones.forEach((z, i) => {
    if (z.outline.length < 3) return;
    for (const fill of z.fills ?? []) layer(fill.layer).pours.push({ zone: i, corners: fillCorners(fill), reach: fill.stroke / 2 });
    const borders = zoneBorders(z.outline.map((q) => [q.x, q.y] as const), (z.holes ?? []).map((h) => h.map((q) => [q.x, q.y] as const)));
    const filled = new Set(z.fills?.map((f) => f.layer));
    for (const name of z.layers) layer(name).zones[z.keepout ? "keepouts" : filled.has(name) ? "filled" : "empty"].push(...borders);
    if (!z.keepout) zoneCount++;
  });

  for (const t of design.texts ?? []) layer(t.layer).texts.push({ ...t, ...t.position });
  for (const g of [...design.graphics, ...ownOutline(design)]) addGraphic(layer(g.layer).drawings, g);

  const components = design.components.map((c, index) => renderComponent(c, index, kindOf));
  const parts = partShapes(components, kindOf);
  for (const [name, shapes] of parts.layers) layer(name).prims.parts = shapes;
  for (const name of alsoLayers([...builds.keys()])) layer(name);

  const vias: Circle[] = design.vias.map((v) => ({ x: v.position.x, y: v.position.y, r: v.diameter / 2, width: v.drill / 2 }));

  // Bounds: the outline if there is one, otherwise everything drawn.
  const bounds = emptyBounds();
  const bb = design.outline.bbox ?? design.bbox;
  if (bb) {
    extend(bounds, bb.min_x, bb.min_y);
    extend(bounds, bb.max_x, bb.max_y);
  } else {
    for (const c of components) {
      extend(bounds, c.bbox.minX, c.bbox.minY);
      extend(bounds, c.bbox.maxX, c.bbox.maxY);
    }
    for (const t of design.tracks) {
      extend(bounds, t.start.x, t.start.y, t.width);
      extend(bounds, t.end.x, t.end.y, t.width);
    }
  }
  if (isEmpty(bounds)) extend(bounds, 0, 0, 10);

  const layers = [...builds.values()]
    .map(({ prims, tracks, drawings, ...rest }) => ({ ...prims, ...rest, tracks: [...tracks.values()], drawings: finished(drawings) }))
    .sort(inOrder);

  return {
    bounds,
    layers,
    vias,
    holes: parts.holes,
    components,
    counts: { tracks: design.tracks.length, pads: components.reduce((n, c) => n + c.pads.length, 0), vias: vias.length, zones: zoneCount, components: components.length },
    yAxis: design.source.y_axis,
  };
}

// ------------------------------------------------------------------ selection

/**
 * The component under a board-space point: the smallest bounding box that
 * contains it, among components on visible sides. `tolerance` (mm) helps
 * with tiny parts at low zoom.
 */
export function componentAt(
  model: RenderModel,
  x: number,
  y: number,
  visibleSides: ReadonlySet<Side>,
  tolerance = 0,
): RenderComponent | null {
  let best: RenderComponent | null = null;
  let bestArea = Infinity;
  for (const c of model.components) {
    if (!visibleSides.has(c.side)) continue;
    const b = c.bbox;
    if (x < b.minX - tolerance || x > b.maxX + tolerance || y < b.minY - tolerance || y > b.maxY + tolerance) continue;
    const area = (b.maxX - b.minX) * (b.maxY - b.minY);
    if (area < bestArea) {
      best = c;
      bestArea = area;
    }
  }
  return best;
}
