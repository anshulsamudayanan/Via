/**
 * Zones, drawings, texts and layers of a board: what they are, what a new one starts with, and what can't be.
 *
 * The browser's counterpart of via_opt/board_objects.py and via_pcb/layer_edit.py, with the names that edits use
 * (docs/CHANGE_MANAGEMENT.md). The server works out every edit again when a draft is saved, so this only decides what
 * is shown and offered; edit-parity.test.ts holds it to the same results.
 */

import type { BoardText, Graphic, PCBDesign, PcbLayerDef, Point, Zone } from "@via/types";

import { circleThrough } from "@/lib/pcb/geometry";

import type { Edit } from "./edits";

export type Corner = readonly [number, number];
export type Ring = readonly Corner[];

export const RULES = ["tracks", "vias", "pads", "copper_pour", "footprints"] as const;
/** What a keep-out area allows. */
export type Rules = Record<(typeof RULES)[number], boolean>;

/** A zone as it is. */
export interface ZoneNow {
  outline: Ring;
  /** Cut-outs. */
  holes: readonly Ring[];
  /** Empty: none. */
  net: string;
  layers: readonly string[];
  name: string;
  locked: boolean;
  priority: number;
  clearance: number;
  min_thickness: number | null;
  pad_connection: NonNullable<Zone["pad_connection"]> | null;
  thermal_gap: number | null;
  thermal_bridge: number | null;
  islands: NonNullable<Zone["islands"]> | null;
  island_area: number;
  smoothing: NonNullable<Zone["smoothing"]> | null;
  smoothing_radius: number;
  /** Null: it is copper, not a keep-out area. */
  keepout: Rules | null;
}

/** A drawing as it is. A circle is its centre and a point on it, a rectangle two opposite corners. */
export interface GraphicNow {
  shape: Graphic["kind"];
  points: Ring;
  width: number;
  layer: string;
  filled: boolean;
  net: string;
  locked: boolean;
}

/** A text as it is. */
export interface TextNow extends Point {
  text: string;
  rotation: number;
  layer: string;
  /** Of one character. */
  width: number;
  height: number;
  /** Null: KiCad decides. */
  thickness: number | null;
  bold: boolean;
  italic: boolean;
  align: BoardText["align"];
  valign: BoardText["valign"];
  mirrored: boolean;
  locked: boolean;
}

/** What the file says and an edit can't change. */
export interface ZoneFacts {
  /** Its edges are rounded and known as short lines only, so it can be moved but not reshaped. */
  rounded: boolean;
  hatched: boolean;
  /** Its copper is in the file. */
  poured: boolean;
  /** The file says how it is filled: with which clearance, how narrow it may be. */
  explained: boolean;
}
export type GraphicFacts = Pick<ZoneFacts, "rounded">;
export interface TextFacts {
  /** An outline font. Null: KiCad's own. */
  font: string | null;
}

/** The board's own objects, in the order that `Scene.source` counts them. */
export interface BoardObjects {
  zones: (ZoneNow & ZoneFacts)[];
  graphics: (GraphicNow & GraphicFacts)[];
  texts: (TextNow & TextFacts)[];
}

/** What an edit sets. Anything left out stays as it is. */
export type ZoneState = Partial<Omit<ZoneNow, "keepout">> & { keepout?: Rules };
export type GraphicState = Partial<Omit<GraphicNow, "shape">>;
export type TextState = Partial<TextNow>;
export interface LayerState {
  /** Empty: none. */
  user_name?: string;
  type?: (typeof LAYER_TYPES)[number];
}

export type NewZone = ZoneState & Pick<ZoneNow, "outline" | "layers">;
export type NewGraphic = GraphicState & Pick<GraphicNow, "shape" | "points" | "width" | "layer">;
export type NewText = TextState & Pick<TextNow, "text" | "x" | "y" | "layer" | "width" | "height" | "thickness">;

// ------------------------------------------------------------------ from the design

const corners = (points: readonly Point[]): Corner[] => points.map((p) => [p.x, p.y]);

export function zoneOf(z: Zone): ZoneNow & ZoneFacts {
  const allowed = (rule: keyof Rules) => z.keepout_rules?.[rule] !== false;
  return {
    outline: corners(z.outline), holes: (z.holes ?? []).map(corners), net: z.net ?? "", layers: z.layers, name: z.name ?? "",
    locked: z.locked ?? false, priority: z.priority ?? 0, clearance: z.clearance ?? 0, min_thickness: z.min_thickness ?? null,
    pad_connection: z.pad_connection ?? null, thermal_gap: z.thermal_gap ?? null, thermal_bridge: z.thermal_bridge ?? null,
    islands: z.islands ?? null, island_area: z.island_area ?? 0, smoothing: z.smoothing ?? null, smoothing_radius: z.smoothing_radius ?? 0,
    keepout: z.keepout ? { tracks: allowed("tracks"), vias: allowed("vias"), pads: allowed("pads"), copper_pour: allowed("copper_pour"), footprints: allowed("footprints") } : null,
    rounded: z.arcs ?? false, hatched: z.hatched ?? false, poured: Boolean(z.fills), explained: [z.priority, z.clearance, z.min_thickness].some((v) => v != null),
  };
}

export const graphicOf = (g: Graphic): GraphicNow & GraphicFacts => ({
  shape: g.kind, points: corners(g.points), width: g.width, layer: g.layer, filled: g.filled, net: g.net ?? "", locked: g.locked ?? false, rounded: g.arcs ?? false,
});

export const textOf = (t: BoardText): TextNow & TextFacts => ({
  text: t.text, ...t.position, rotation: t.rotation, layer: t.layer, width: t.width, height: t.height, thickness: t.thickness,
  bold: t.bold, italic: t.italic, align: t.align, valign: t.valign, mirrored: t.mirrored, locked: t.locked, font: t.font,
});

/** The board's drawings: those of its outline first, then the others. The order `graphic` objects count in. */
export const boardGraphics = (design: PCBDesign): Graphic[] => [...design.outline.graphics, ...design.graphics];

export const boardObjects = (design: PCBDesign): BoardObjects => ({
  zones: design.zones.map(zoneOf), graphics: boardGraphics(design).map(graphicOf), texts: (design.texts ?? []).map(textOf),
});

/** A drawing the way the design has it, to draw it. */
export const asGraphic = ({ shape, points, width, layer, filled }: GraphicNow): Graphic => ({ kind: shape, points: points.map(([x, y]) => ({ x, y })), width, layer, filled });

// ------------------------------------------------------------------ setting

const NEW_ZONE: Omit<ZoneNow, "outline" | "layers"> & ZoneFacts = {
  holes: [], net: "", name: "", locked: false, priority: 0, clearance: 0, min_thickness: 0.25, pad_connection: null, thermal_gap: null, thermal_bridge: null,
  islands: null, island_area: 0, smoothing: null, smoothing_radius: 0, keepout: null, rounded: false, hatched: false, poured: false, explained: true,
};
/** What a copper zone has besides. */
const NEW_COPPER: Partial<ZoneNow> = { pad_connection: "thermal", thermal_gap: 0.5, thermal_bridge: 0.5, islands: "always", smoothing: "none" };

export const newZone = (a: NewZone): ZoneNow & ZoneFacts => ({ ...NEW_ZONE, ...(a.keepout ? {} : NEW_COPPER), ...a });

export const newText = (a: NewText): TextNow & TextFacts => ({ rotation: 0, bold: false, italic: false, align: "center", valign: "center", mirrored: false, locked: false, font: null, ...a });

export const newGraphic = (a: NewGraphic, can: Abilities): GraphicNow & GraphicFacts => setGraphic({ filled: false, net: "", locked: false, rounded: false, ...a }, {}, can);

export function setGraphic<T extends GraphicNow>(now: T, a: GraphicState, can: Abilities): T {
  const g = { ...now, ...a };
  return can.fill ? g : { ...g, filled: alwaysFilled(g.shape, g.layer) };
}

/** KiCad 5 doesn't store whether a drawing is filled: every polygon is, unless it is the board outline. */
export const alwaysFilled = (shape: Graphic["kind"], layer: string): boolean => shape === "polygon" && layer !== EDGE;

// ------------------------------------------------------------------ allowed?

export const EDGE = "Edge.Cuts";

/** What the board's file can store: it depends on the version of KiCad that wrote it. */
export interface Abilities {
  /** Whether a drawing is filled, and rectangles. */
  fill: boolean;
  /** Zones and drawings that are locked, zones with a name, on several layers, or that keep their islands. */
  zones: boolean;
  lockTexts: boolean;
  /** Drawings with a net. */
  nets: boolean;
  /** Names for layers. */
  layerNames: boolean;
}

const [V6, V7_TEXT_LOCK, V8_NETS] = [20211014, 20220308, 20230730];
/** KiCad 5's file version. Up to it the board file carries the net classes; later they are in the .kicad_pro. */
export const KICAD5_FILE_VERSION = 20171130;
export const KICAD5_NO_PLACE = "KiCad 5 files have no place for this.";

export function abilities(version: string | number | null | undefined): Abilities {
  const v = Number(version) || Infinity; // unknown: the server will say
  return { fill: v >= V6, zones: v >= V6, lockTexts: v >= V7_TEXT_LOCK, nets: v >= V8_NETS, layerNames: v >= V6 };
}

/** Twice the area of the triangle a b c, with a sign for the way it turns. */
const turn = (a: Corner, b: Corner, c: Corner): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/** Whether two edges of a closed ring cross. Edges that only touch don't count. */
export function crossesItself(ring: Ring): boolean {
  const edges = ring.map((a, i) => [a, ring[(i + 1) % ring.length]!] as const).filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1])
    .map(([a, b]) => ({ a, b, left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]) })).sort((p, q) => p.left - q.left);
  return edges.some(({ a, b, right }, i) => {
    for (let k = i + 1; k < edges.length && edges[k]!.left < right; k++) {
      const { a: c, b: d } = edges[k]!;
      if (turn(a, b, c) * turn(a, b, d) < -1e-18 && turn(c, d, a) * turn(c, d, b) < -1e-18) return true;
    }
    return false;
  });
}

export function ringArea(ring: Ring): number {
  const [x0, y0] = ring[0] ?? [0, 0]; // close to the ring, or far from the origin the last digits are lost
  return Math.abs(ring.reduce((sum, [x, y], i) => {
    const [u, v] = ring[(i + 1) % ring.length]!;
    return sum + (x - x0) * (v - y0) - (u - x0) * (y - y0);
  }, 0)) / 2;
}

/** Whether a point lies in a closed ring, or on its edge. */
export function insideRing([x, y]: Corner, ring: Ring): boolean {
  let found = false;
  for (const [i, [x1, y1]] of ring.entries()) {
    const [x2, y2] = ring[(i + 1) % ring.length]!;
    const off = Math.abs((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1));
    if (off <= 1e-9 * Math.max(1, Math.hypot(x2 - x1, y2 - y1)) && Math.min(x1, x2) - 1e-9 <= x && x <= Math.max(x1, x2) + 1e-9 && Math.min(y1, y2) - 1e-9 <= y && y <= Math.max(y1, y2) + 1e-9) return true;
    if (y1 > y !== y2 > y && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) found = !found;
  }
  return found;
}

const ringProblem = (ring: Ring, what: string): string | null =>
  crossesItself(ring) ? `${what} crosses itself` : ringArea(ring) < 1e-6 ? `${what} has no area` : null;

/** What is wrong with the shape of a zone, or null. */
export function zoneProblem({ outline, holes }: Pick<ZoneNow, "outline" | "holes">): string | null {
  if (outline.length < 3) return "the outline has no area";
  const bad = ringProblem(outline, "the outline");
  if (bad) return bad;
  for (const hole of holes) {
    const problem = ringProblem(hole, "a cut-out");
    if (problem) return problem;
    if (!hole.every((p) => insideRing(p, outline))) return "a cut-out has to lie inside the outline";
  }
  return null;
}

/** What is wrong with the shape of a drawing, or null. */
export function graphicProblem({ shape, points: [a, b, c], points }: Pick<GraphicNow, "shape" | "points">): string | null {
  const flat = () => {
    switch (shape) {
      case "rect":
        return a![0] === b![0] || a![1] === b![1];
      case "arc":
        return !circleThrough(a!, b!, c!);
      case "polygon":
        return points.length < 3 || ringArea(points) < 1e-6;
      default:
        return a![0] === b![0] && a![1] === b![1];
    }
  };
  return flat() ? `the ${shape} has no size` : null;
}

// ------------------------------------------------------------------ layers

export const LAYER_TYPES = ["signal", "power", "mixed", "jumper"] as const;

/** The layer table with this many copper layers. Inner ones come and go in front of the back layer. */
export function withCopperLayers(layers: readonly PcbLayerDef[], count: number): PcbLayerDef[] {
  const inner = layers.filter((l) => l.kind === "copper" && l.side === "inner");
  const at = layers.findIndex((l) => l.kind === "copper" && l.side === "bottom");
  if (at < 0) return [...layers];
  const gone = new Set(inner.slice(count - 2));
  const back = layers[at]!.index;
  const added = Array.from({ length: Math.max(count - 2 - inner.length, 0) }, (_, k): PcbLayerDef => {
    const n = inner.length + k + 1;
    return { index: back === 2 ? 2 * n + 2 : n, name: `In${n}.Cu`, kind: "copper", side: "inner", source_type: "signal", user_name: null };
  });
  return [...layers.slice(0, at), ...added, ...layers.slice(at)].filter((l) => !gone.has(l));
}

/** As thick as KiCad makes the copper of an inner layer. */
const COPPER_THICKNESS = 0.035;

/**
 * Why the board as it was read can't have this many copper layers, or null. They come and go in the last sheet of the
 * stackup, so the reasons are those of via_pcb/layer_edit.py.
 */
export function copperCountProblem({ layers, stackup }: Pick<PCBDesign, "layers" | "stackup">, count: number): string | null {
  const copper = layers.filter((l) => l.kind === "copper");
  if (!copper.some((l) => l.side === "bottom")) return "The board has no back copper layer.";
  const inner = copper.filter((l) => l.side === "inner");
  const more = count - 2 - inner.length;
  if (!more || !stackup) return null;
  const sheets = stackup.layers;
  const at = sheets.flatMap((l, i) => (l.type === "copper" ? [i] : []));
  if (more > 0) {
    if (at.length < 2 || at.at(-1)! - at.at(-2)! !== 2) return "The stackup has several sheets above its back layer. Change the layer count in KiCad.";
    const { thickness } = sheets[at.at(-1)! - 1]!;
    if (thickness === null) return "The stackup doesn't say how thick its last dielectric is. Enter that in KiCad first.";
    return Math.round(((thickness - COPPER_THICKNESS * more) / (more + 1)) * 1e6) <= 0 ? "The stackup's last dielectric is too thin for that many copper layers. Change it in KiCad first." : null;
  }
  const gone = new Set(inner.slice(count - 2).map((l) => l.name));
  const first = at.find((i) => gone.has(sheets[i]!.name));
  if (first === undefined) return null;
  const merged = sheets.slice(first - 1, at.at(-1));
  return first === 0 || sheets[first - 1]!.type === "copper" || merged.some((l) => l.thickness === null) ? "The stackup doesn't say how thick its layers are. Change the layer count in KiCad." : null;
}

/** What KiCad doesn't allow in a layer's name, which becomes part of file names. */
const NOT_IN_LAYER_NAMES = /[*?\\/:"<>|%]/;

/** Why a layer can't be called this, or null. Empty: by its own name again. */
export function layerNameProblem(layers: readonly PcbLayerDef[], layer: string, name: string): string | null {
  if (name.length > 64) return "A layer's name can have up to 64 characters.";
  if (NOT_IN_LAYER_NAMES.test(name)) return 'KiCad doesn\'t allow * ? \\ / : " < > | % in the name of a layer.';
  if (name === "signal") return "KiCad keeps this name for itself.";
  return layers.some((l) => l.name !== layer && (l.user_name || l.name) === (name || layer)) ? `Another layer is called ${name || layer} already.` : null;
}

export const layerWith = (l: PcbLayerDef, { user_name, type }: LayerState): PcbLayerDef => ({
  ...l, ...(user_name === undefined ? {} : { user_name: user_name || null }), ...(type === undefined ? {} : { source_type: type }),
});

// ------------------------------------------------------------------ copper

/** What can be set on an object while the copper of zones around it stays the same. On all others: whether it's locked. */
const BESIDE_COPPER: Record<string, readonly string[]> = { component: ["locked", "reference", "value", "properties", "flags"], zone: ["name", "locked"] };

/** Whether an edit changes nothing about the copper of the zone that it is of. */
export const keepsFill = (after: object): boolean => Object.keys(after).every((k) => BESIDE_COPPER.zone!.includes(k));

/** Whether the zones have to be filled again after `edits`, because their copper may come out differently. `layersOf`: the layers that a drawing or text was on. */
export function movesCopper(edits: Iterable<Edit>, layers: readonly PcbLayerDef[], layersOf: (id: string) => readonly (string | undefined)[]): boolean {
  const copper = new Set([EDGE, "Margin", ...layers.filter((l) => l.kind === "copper").map((l) => l.name)]);
  const matters = (layer: string | undefined) => layer !== undefined && copper.has(layer);
  for (const { kind, target, after } of edits) {
    const noun = kind.split("_")[1]!;
    if (noun === "layer" || noun === "zones") continue; // how a layer is called, or the filling itself
    if ((noun === "graphic" || noun === "text") && ![...layersOf(target.id), (after as GraphicState).layer].some(matters)) continue;
    const set = Object.keys(after);
    if (!set.length || set.some((k) => !(BESIDE_COPPER[noun] ?? ["locked"]).includes(k))) return true;
  }
  return false;
}
