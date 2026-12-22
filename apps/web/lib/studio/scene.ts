/**
 * Studio scene: every object on the board that can be pointed at, with its identity and exact shape.
 *
 * The render model (lib/pcb/render-model.ts) merges objects so they draw fast; this keeps them apart so
 * they can be picked, box-selected, highlighted and (from Milestone 5.2) edited. It is built from VIA's
 * parsed design in the Web Worker and holds typed arrays, so handing it to the page costs no copy.
 *
 * Objects are addressed by index inside one scene. `ids` holds the design's stable ids, which is what
 * must be used for anything that outlives the scene (operations, findings, links).
 */

import type { Graphic, Pad, PCBDesign, Side } from "@via/types";

import { arcPolyline, type Bounds, emptyBounds, extend, extendFlat } from "@/lib/pcb/geometry";
import { padOutline, type RenderModel } from "@/lib/pcb/render-model";

/** Object kinds. The number is also the pick priority: lower wins where objects overlap. */
export const KIND = { pad: 0, via: 1, track: 2, graphic: 3, component: 4, zone: 5 } as const;
export type KindName = keyof typeof KIND;
export const KIND_NAMES = Object.keys(KIND) as KindName[];

/** How an object's numbers in `geom` are read. Lengths in mm. */
export const SHAPE = {
  /** x1, y1, x2, y2, r: a round-ended stroke. */
  capsule: 0,
  /** x, y, r: a filled disc. */
  disc: 1,
  /** x, y, r, half-width: a circle's stroke. */
  ring: 2,
  /** half-width, then points: an open round-ended stroke. */
  polyline: 3,
  /** Points: a filled polygon. */
  polygon: 4,
  /** minX, minY, maxX, maxY: a component's selection box. */
  box: 5,
} as const;

export interface NetInfo {
  name: string;
  pads: number;
  tracks: number;
  vias: number;
  zones: number;
  /** Total track length in mm. */
  length: number;
}

export interface Scene {
  count: number;
  kind: Uint8Array;
  shape: Uint8Array;
  /** Index of the object in the design's own list for its kind. */
  source: Int32Array;
  /** For pads: the component's object index and the pad's position in it. -1 / 0 otherwise. */
  parent: Int32Array;
  /** Index into `nets`, or -1. */
  net: Int32Array;
  /** Index into `layerSets`. */
  layers: Uint16Array;
  /** minX, minY, maxX, maxY per object, including stroke width. */
  bounds: Float64Array;
  geom: Float64Array;
  /** Object i's numbers are geom[geomStart[i] .. geomStart[i + 1]]. */
  geomStart: Uint32Array;
  ids: string[];
  /** Short name for people: "R1", "R1.2", a net for copper, a layer for drawings. */
  labels: string[];
  nets: NetInfo[];
  layerSets: string[][];
  /** Objects of net n: netItems[netStart[n] .. netStart[n + 1]]. */
  netStart: Uint32Array;
  netItems: Uint32Array;
  /** False when the design predates object ids (schema 1.0): ids are then positions in the file. */
  stableIds: boolean;
}

/** Buffers to hand over without copying when posting a scene from the worker. */
export function sceneTransfer(s: Scene): Transferable[] {
  return [s.kind, s.shape, s.source, s.parent, s.net, s.layers, s.bounds, s.geom, s.geomStart, s.netStart, s.netItems].map((a) => a.buffer as ArrayBuffer);
}

interface Draft {
  kind: number;
  shape: number;
  source: number;
  parent: number;
  net: number;
  layers: number;
  id: string;
  label: string;
}

export function buildScene(design: PCBDesign, model: RenderModel): Scene {
  const items: Draft[] = [];
  const bounds: number[] = [];
  const geom: number[] = [];
  const geomStart: number[] = [0];
  let stableIds = true;

  // Layer sets: most objects share a handful of combinations.
  const layerSets: string[][] = [];
  const layerSetIndex = new Map<string, number>();
  const layerSet = (names: string[]): number => {
    const key = names.join("\u0000");
    let i = layerSetIndex.get(key);
    if (i === undefined) {
      i = layerSets.push(names) - 1;
      layerSetIndex.set(key, i);
    }
    return i;
  };
  const isCopper = new Map(design.layers.map((l) => [l.name, l.kind === "copper"]));
  const copper = (name: string) => isCopper.get(name) ?? name.endsWith(".Cu");
  const allCopper = layerSet(design.layers.filter((l) => l.kind === "copper").map((l) => l.name));
  const sideLayers = (side: Side) => layerSet(design.layers.filter((l) => l.side === side).map((l) => l.name));
  const top = sideLayers("top");
  const bottom = sideLayers("bottom");

  const nets: NetInfo[] = [];
  const netIndex = new Map<string, number>();
  const net = (name: string | null): number => {
    if (!name) return -1;
    let i = netIndex.get(name);
    if (i === undefined) {
      i = nets.push({ name, pads: 0, tracks: 0, vias: 0, zones: 0, length: 0 }) - 1;
      netIndex.set(name, i);
    }
    return i;
  };
  for (const n of design.nets) net(n.name);

  const add = (d: Omit<Draft, "id"> & { id: string | null | undefined; fallback: string }, b: Bounds): number => {
    if (!d.id) stableIds = false;
    items.push({ ...d, id: d.id || d.fallback });
    bounds.push(b.minX, b.minY, b.maxX, b.maxY);
    geomStart.push(geom.length);
    return items.length - 1;
  };
  // Pushing in a loop: spreading a very long outline would overflow the call stack.
  const put = (values: readonly number[]) => {
    for (const v of values) geom.push(v);
  };

  design.components.forEach((c, ci) => {
    const b = model.components[ci]!.bbox;
    geom.push(b.minX, b.minY, b.maxX, b.maxY);
    const parent = add(
      { kind: KIND.component, shape: SHAPE.box, source: ci, parent: -1, net: -1, layers: c.side === "bottom" ? bottom : top, label: c.reference, id: c.id, fallback: `component:${ci}` },
      b,
    );
    c.pads.forEach((p, pi) => addPad(p, pi, parent, c.reference, ci));
  });

  function addPad(p: Pad, pi: number, parent: number, reference: string, ci: number): void {
    const { polygon, circle } = padOutline(p);
    const b = emptyBounds();
    let shape: number = SHAPE.polygon;
    if (circle) {
      shape = SHAPE.disc;
      geom.push(circle.x, circle.y, circle.r);
      extend(b, circle.x, circle.y, circle.r);
    } else if (polygon) {
      put(polygon);
      extendFlat(b, polygon);
    }
    const n = net(p.net);
    if (n >= 0) nets[n]!.pads++;
    // Only the pad's copper is drawn, so only its copper layers make it pickable.
    add(
      { kind: KIND.pad, shape, source: pi, parent, net: n, layers: layerSet(p.layers.filter(copper)), label: `${reference}.${p.number}`, id: p.id, fallback: `component:${ci}/pad:${pi}` },
      b,
    );
  }

  design.vias.forEach((v, i) => {
    const b = emptyBounds();
    extend(b, v.position.x, v.position.y, v.diameter / 2);
    geom.push(v.position.x, v.position.y, v.diameter / 2);
    const n = net(v.net);
    if (n >= 0) nets[n]!.vias++;
    add({ kind: KIND.via, shape: SHAPE.disc, source: i, parent: -1, net: n, layers: allCopper, label: v.net ?? "", id: v.id, fallback: `via:${i}` }, b);
  });

  design.tracks.forEach((t, i) => {
    const b = emptyBounds();
    const r = t.width / 2;
    let shape: number = SHAPE.capsule;
    if (t.kind === "arc" && t.mid) {
      const poly = arcPolyline([t.start.x, t.start.y], [t.mid.x, t.mid.y], [t.end.x, t.end.y]);
      shape = SHAPE.polyline;
      geom.push(r);
      put(poly);
      extendFlat(b, poly, r);
    } else {
      geom.push(t.start.x, t.start.y, t.end.x, t.end.y, r);
      extend(b, t.start.x, t.start.y, r);
      extend(b, t.end.x, t.end.y, r);
    }
    const n = net(t.net);
    if (n >= 0) {
      nets[n]!.tracks++;
      nets[n]!.length += t.length;
    }
    add({ kind: KIND.track, shape, source: i, parent: -1, net: n, layers: layerSet([t.layer]), label: t.net ?? "", id: t.id, fallback: `track:${i}` }, b);
  });

  design.zones.forEach((z, i) => {
    if (z.outline.length < 3) return;
    // Picked by its border. VIA doesn't store the filled copper, so "inside the outline" is not "on the copper".
    const flat = z.outline.flatMap((p) => [p.x, p.y]);
    flat.push(flat[0]!, flat[1]!);
    const b = emptyBounds();
    extendFlat(b, flat);
    geom.push(0);
    put(flat);
    const n = net(z.net);
    if (n >= 0) nets[n]!.zones++;
    add(
      { kind: KIND.zone, shape: SHAPE.polyline, source: i, parent: -1, net: n, layers: layerSet(z.layers), label: z.name ?? z.net ?? (z.keepout ? "Keep-out" : "Zone"), id: z.id, fallback: `zone:${i}` },
      b,
    );
  });

  // Board-level drawings and the outline. They have no id in the source model yet: position in the file.
  boardGraphics(design).forEach((g, i) => {
    const b = emptyBounds();
    const shape = graphicShape(g, geom, b);
    if (shape === null) return;
    const id = `graphic:${i}`;
    add({ kind: KIND.graphic, shape, source: i, parent: -1, net: -1, layers: layerSet([g.layer]), label: g.layer, id, fallback: id }, b);
  });

  const count = items.length;
  const { netStart, netItems } = groupByNet(items, nets.length);
  return {
    count,
    kind: Uint8Array.from(items, (d) => d.kind),
    shape: Uint8Array.from(items, (d) => d.shape),
    source: Int32Array.from(items, (d) => d.source),
    parent: Int32Array.from(items, (d) => d.parent),
    net: Int32Array.from(items, (d) => d.net),
    layers: Uint16Array.from(items, (d) => d.layers),
    bounds: Float64Array.from(bounds),
    geom: Float64Array.from(geom),
    geomStart: Uint32Array.from(geomStart),
    ids: items.map((d) => d.id),
    labels: items.map((d) => d.label),
    nets,
    layerSets,
    netStart,
    netItems,
    stableIds,
  };
}

/** Outline first, then other drawings: the order `graphic` objects index into. */
export function boardGraphics(design: PCBDesign): Graphic[] {
  return [...design.outline.graphics, ...design.graphics];
}

function graphicShape(g: Graphic, geom: number[], b: Bounds): number | null {
  const pts = g.points;
  const r = Math.max(g.width, 0) / 2;
  const stroke = (flat: number[]): number => {
    geom.push(r);
    for (const v of flat) geom.push(v);
    extendFlat(b, flat, r);
    return SHAPE.polyline;
  };
  const fill = (flat: number[]): number => {
    for (const v of flat) geom.push(v);
    extendFlat(b, flat);
    return SHAPE.polygon;
  };
  if (pts.length < 2) return null;
  const [p, q] = [pts[0]!, pts[1]!];
  switch (g.kind) {
    case "line":
      geom.push(p.x, p.y, q.x, q.y, r);
      extend(b, p.x, p.y, r);
      extend(b, q.x, q.y, r);
      return SHAPE.capsule;
    case "arc":
      return pts[2] ? stroke(arcPolyline([p.x, p.y], [q.x, q.y], [pts[2].x, pts[2].y])) : null;
    case "circle": {
      const radius = Math.hypot(q.x - p.x, q.y - p.y);
      geom.push(p.x, p.y, radius);
      extend(b, p.x, p.y, radius + (g.filled ? 0 : r));
      if (g.filled) return SHAPE.disc;
      geom.push(r);
      return SHAPE.ring;
    }
    case "rect": {
      const flat = [p.x, p.y, q.x, p.y, q.x, q.y, p.x, q.y];
      return g.filled ? fill(flat) : stroke([...flat, p.x, p.y]);
    }
    case "polygon": {
      const flat = pts.flatMap((v) => [v.x, v.y]);
      return g.filled ? fill(flat) : stroke([...flat, p.x, p.y]);
    }
    default:
      return null;
  }
}

function groupByNet(items: Draft[], netCount: number): { netStart: Uint32Array; netItems: Uint32Array } {
  const netStart = new Uint32Array(netCount + 1);
  for (const d of items) if (d.net >= 0) netStart[d.net + 1]!++;
  for (let i = 0; i < netCount; i++) netStart[i + 1]! += netStart[i]!;
  const next = netStart.slice();
  const netItems = new Uint32Array(netStart[netCount]!);
  items.forEach((d, i) => {
    if (d.net >= 0) netItems[next[d.net]!++] = i;
  });
  return { netStart, netItems };
}

export const netObjects = (s: Scene, net: number): number[] => Array.from(s.netItems.subarray(s.netStart[net], s.netStart[net + 1]));

export function objectBounds(s: Scene, items: Iterable<number>): Bounds | null {
  const b = emptyBounds();
  let any = false;
  for (const i of items) {
    any = true;
    extend(b, s.bounds[4 * i]!, s.bounds[4 * i + 1]!);
    extend(b, s.bounds[4 * i + 2]!, s.bounds[4 * i + 3]!);
  }
  return any ? b : null;
}
