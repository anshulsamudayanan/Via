/**
 * Whether tracks and vias keep their distance, by the rules that KiCad's design rule check goes by.
 *
 * That is: the larger clearance of both nets' classes or the pad's own instead, never less than the board's minimum;
 * holes, the board's edge and keep-out areas. What the source doesn't state, KiCad's defaults do. Not looked at: custom
 * rules (.kicad_dru), texts on copper, and pours, which KiCad fills around new copper. So KiCad's own check stays the
 * last word.
 */

import type { DesignConstraintsSummary, Pad } from "@via/types";

import { type Bounds, emptyBounds, rotate } from "@/lib/pcb/geometry";

import type { Ring } from "./board-objects";
import { takesNet } from "./component-state";
import { named } from "./connectivity";
import { shapeOf } from "./copper";
import { formatLength, type Units } from "./grid";
import type { LiveBoard } from "./live-board";
import { exists, graphicShape, KIND, type Scene } from "./scene";
import { boundsOf, disc, gap, inside, overlap, segment, type Shape } from "./shapes";

/** A new project's settings in KiCad 9, in mm. */
export const KICAD_DEFAULTS = { clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3, edge: 0.5, hole: 0.25, holeToHole: 0.25 } as const;
/** KiCad lets half a micrometre pass, for rounding. */
const SLACK = 5e-4;

type ClassField = "clearance" | "track_width" | "via_diameter" | "via_drill";

/**
 * What a net's classes say, or else the Default class. A net can be in several from KiCad 9 on, which then goes by an
 * order that VIA doesn't read: the first one counts, but of clearances the largest.
 */
export function classRule({ net_classes: all = [] }: DesignConstraintsSummary, net: string | null, field: ClassField): { value: number; name: string } | null {
  const stated = all.filter((c) => c[field] !== null);
  const own = stated.filter((c) => net !== null && c.nets.includes(net));
  const from = own.length ? own : stated.filter((c) => c.name === "Default");
  const best = field === "clearance" ? from.toSorted((a, b) => b.clearance! - a.clearance!)[0] : from[0];
  return best ? { value: best[field]!, name: best.name } : null;
}

/** A track or via that isn't on the board, or not like this. */
export interface Planned {
  shape: Shape;
  /** Its copper layers, one bit each. */
  on: number;
  /** Index into the scene's nets, or -1. */
  net: number;
  hole?: Shape;
}

export interface Conflict {
  /** Copper to copper, copper to a hole, hole to hole, or copper to something that isn't copper. */
  what: "copper" | "hole" | "holes" | "edge" | "keepout";
  /** What it is too close to, as an index into the scene. Null: an edge that a footprint draws, or a via of the same route. */
  object: number | null;
  /** Space there is and space there has to be, in mm. */
  gap: number;
  needed: number;
}

/** A pad's hole. A slot is as wide as `diameter` along the pad's x axis. */
export function holeOf({ position: { x, y }, rotation, drill }: Pad): Shape | null {
  if (!drill) return null;
  const [w, h] = [drill.diameter, drill.slot_length ?? drill.diameter];
  const reach = Math.min(w, h) / 2;
  const [dx, dy] = rotate([w / 2 - reach, h / 2 - reach], rotation);
  return segment(x - dx, y - dy, x + dx, y + dy, reach);
}

/** A keep-out area: what it forbids, on what layers, and where. */
interface Keepout {
  object: number;
  tracks: boolean;
  vias: boolean;
  on: number;
  outline: Shape;
  holes: Shape[];
  box: Bounds;
}

const ringShape = (ring: Ring): Shape => ({ line: [...ring, ring[0]!].flat(), reach: 0, filled: true });

const grown = (b: Bounds, by: number): Bounds => ({ minX: b.minX - by, minY: b.minY - by, maxX: b.maxX + by, maxY: b.maxY + by });

/** Made when a track or via is about to be placed, for as long as the rest of the board stays as it is. */
export class Clearance {
  private readonly minimum: number;
  private readonly edge: number;
  private readonly hole: number;
  private readonly holeToHole: number;
  private readonly classes = new Map<number, number>();
  /** Nothing needs more space than this. */
  private readonly most: number;
  private readonly edges: { object: number | null; shape: Shape; box: Bounds }[] = [];
  private readonly keepouts: Keepout[] = [];

  constructor(private readonly live: LiveBoard) {
    const { constraints } = live.board.info;
    const rule = (name: string, otherwise: number) => {
      const v = constraints.rules?.[name];
      return typeof v === "number" ? v : otherwise;
    };
    this.minimum = rule("min_clearance", 0);
    this.edge = rule("min_copper_edge_clearance", KICAD_DEFAULTS.edge);
    this.hole = rule("min_hole_clearance", KICAD_DEFAULTS.hole);
    this.holeToHole = rule("min_hole_to_hole", KICAD_DEFAULTS.holeToHole);
    let most = Math.max(this.minimum, this.edge, this.hole, this.holeToHole, KICAD_DEFAULTS.clearance);
    for (const c of constraints.net_classes ?? []) most = Math.max(most, c.clearance ?? 0);

    // The edge is the middle of its line, however wide that is drawn. A margin counts like the edge, with its line's width.
    const isEdge = (layer: string) => ["edge", "margin"].includes(live.kindOf(layer) ?? "");
    const add = (object: number | null, layer: string, line: Shape) => {
      const shape = live.kindOf(layer) === "edge" ? { ...line, reach: 0 } : line;
      this.edges.push({ object, shape, box: boundsOf(shape) });
    };
    const { scene: s, copper } = live;
    for (let i = 0; i < s.count; i++) {
      const layer = s.kind[i] === KIND.graphic ? s.layerSets[s.layers[i]!]![0]! : null;
      if (layer && isEdge(layer)) add(i, layer, copper.shape(i));
      if (s.kind[i] !== KIND.zone || !exists(s, i)) continue;
      const { keepout, outline, holes } = live.zone(i);
      if (keepout && !(keepout.tracks && keepout.vias)) {
        const shape = ringShape(outline);
        this.keepouts.push({ object: i, tracks: !keepout.tracks, vias: !keepout.vias, on: copper.mask(s.layers[i]!), outline: shape, holes: holes.map(ringShape), box: boundsOf(shape) });
      }
    }
    for (const { source: c } of live.components()) {
      for (const g of c.graphics) {
        if (!isEdge(g.layer)) continue;
        const geom: number[] = [];
        const kind = graphicShape(g, geom, emptyBounds());
        if (kind !== null) add(null, g.layer, shapeOf(kind, Float64Array.from(geom)));
      }
      for (const p of c.pads) {
        most = Math.max(most, p.clearance ?? 0);
        // KiCad mills slots with the board's edge.
        if (p.type === "npth" && p.drill?.slot_length && p.drill.slot_length !== p.drill.diameter) add(null, "", holeOf(p)!);
      }
    }
    this.most = most;
  }

  /** Space that copper of these nets has to keep, in mm. */
  between(a: number, b: number): number {
    return Math.max(this.ofClass(a), this.ofClass(b), this.minimum);
  }

  private ofClass(net: number): number {
    let v = this.classes.get(net);
    if (v === undefined) {
      v = classRule(this.live.board.info.constraints, this.live.scene.nets[net]?.name ?? null, "clearance")?.value ?? KICAD_DEFAULTS.clearance;
      this.classes.set(net, v);
    }
    return v;
  }

  /** The conflict that lacks the most space, or null. `without`: objects that won't be there. */
  check(p: Planned, without: ReadonlySet<number> = new Set()): Conflict | null {
    const { live, most } = this;
    const { scene: s, copper, index } = live;
    let worst: Conflict | null = null;
    const report = (what: Conflict["what"], object: number | null, space: number, needed: number, slack = SLACK) => {
      if (space < needed - slack && (!worst || needed - space > worst.needed - worst.gap)) worst = { what, object, gap: space, needed };
    };
    const box = boundsOf(p.shape);
    const isFar = this.farFrom(p.shape);
    index.each(grown(box, most), (i) => {
      const kind = s.kind[i]!;
      const same = s.net[i] === p.net;
      if (kind === KIND.component || kind === KIND.zone || kind === KIND.text || (same && !p.hole) || without.has(i) || isFar(i)) return;
      const pad = kind === KIND.pad ? copper.pad(i) : null;
      const own = pad?.clearance ?? 0;
      // An unplated hole can have a ring of copper around it.
      const on = pad?.type === "npth" ? (takesNet(pad, (l) => live.kindOf(l) === "copper") ? copper.mask(s.layers[i]!) : 0) : copper.on(i);
      if (!same && on & p.on) {
        report("copper", i, gap(p.shape, copper.shape(i)), Math.max(own || Math.max(this.ofClass(p.net), this.ofClass(s.net[i]!)), this.minimum));
        if (p.hole) report("hole", i, gap(p.hole, copper.shape(i)), Math.max(own, this.hole));
      }
      const via = kind === KIND.via && on & p.on ? live.via(i) : null;
      const hole = pad ? holeOf(pad) : via && disc(via.x, via.y, via.drill / 2);
      if (!hole) return;
      if (!same) report("hole", i, gap(p.shape, hole), Math.max(own, this.hole));
      if (p.hole && hole.line[0] === hole.line[2] && hole.line[1] === hole.line[3]) report("holes", i, gap(p.hole, hole), this.holeToHole);
    });
    for (const e of this.edges) if (overlap(grown(box, this.edge), e.box)) report("edge", e.object, gap(p.shape, e.shape), this.edge, 1e-6);
    for (const k of this.keepouts) {
      if (!(p.hole ? k.vias : k.tracks) || !(k.on & p.on) || !overlap(box, k.box)) continue;
      // Wholly inside a cut-out, it isn't in the area.
      if (k.holes.some((h) => inside(h.line, p.shape.line[0]!, p.shape.line[1]!) && gap(p.shape, { ...h, filled: false }) >= 0)) continue;
      report("keepout", k.object, gap(p.shape, k.outline), 0);
    }
    return worst;
  }

  /** What a track or via of the board is too close to. */
  of(i: number): Conflict | null {
    const { live, live: { scene: s, copper } } = this;
    const via = s.kind[i] === KIND.via ? live.via(i) : null;
    return this.check({ shape: copper.shape(i), on: copper.on(i), net: s.net[i]!, hole: via ? disc(via.x, via.y, via.drill / 2) : undefined }, new Set([i]));
  }

  /** What is wrong with a hole that is this far from another new one. */
  holes(space: number): Conflict | null {
    return space < this.holeToHole - SLACK ? { what: "holes", object: null, gap: space, needed: this.holeToHole } : null;
  }

  /** Whether an object is out of a straight line's reach, though it is within the box around it. */
  private farFrom({ line, reach }: Shape): (i: number) => boolean {
    const { bounds: b } = this.live.scene;
    const [x, y] = [line[0]!, line[1]!];
    const [dx, dy] = [line[2]! - x, line[3]! - y];
    const length = Math.hypot(dx, dy);
    if (line.length !== 4 || !length) return () => false;
    const [nx, ny] = [-dy / length, dx / length];
    const far = reach + this.most;
    return (i) => {
      const [minX, minY, maxX, maxY] = [b[4 * i]!, b[4 * i + 1]!, b[4 * i + 2]!, b[4 * i + 3]!];
      const middle = Math.abs(nx * ((minX + maxX) / 2 - x) + ny * ((minY + maxY) / 2 - y));
      return middle - (Math.abs(nx) * (maxX - minX) + Math.abs(ny) * (maxY - minY)) / 2 > far;
    };
  }
}

/** Says when a size is smaller than the board's rules allow. */
export function sizeWarning({ rules }: DesignConstraintsSummary, { width, diameter, drill }: { width?: number; diameter?: number; drill?: number }, units: Units): string | null {
  const ring = diameter !== undefined && drill !== undefined ? (diameter - drill) / 2 : undefined;
  for (const [value, rule, what] of [
    [width, "min_track_width", "This track is narrower"], [diameter, "min_via_diameter", "This via is smaller"],
    [drill, "min_through_hole_diameter", "The via's drill is smaller"], [ring, "min_via_annular_width", "The ring around the via's drill is narrower"],
  ] as const) {
    const least = rules?.[rule];
    if (value !== undefined && typeof least === "number" && value < least - 1e-6) return `${what} than this board's rules allow: at least ${formatLength(least, units)} ${units}`;
  }
  return null;
}

export function conflictText(s: Scene, { what, object, gap: space, needed }: Conflict, units: Units): string {
  const other = object === null ? "the via before" : named(s, object);
  // Rounded down, or 0.1994 mm would read like the 0.2 mm that are needed. The last nanometre is only an error of the arithmetic.
  const amount = `${formatLength(Math.floor(Math.max(space, 0) * 1000 + 1e-3) / 1000, units)} ${units}, ${formatLength(needed, units)} ${units} needed`;
  switch (what) {
    case "copper":
      return space > 0 ? `Too close to ${other}: ${amount}` : `Touches ${other}`;
    case "hole":
      return `Too close to the hole of ${other}: ${amount}`;
    case "holes":
      return space > 0 ? `Too close to the hole of ${other}: ${amount} between holes` : `There is a hole here already: ${other}`;
    case "edge":
      return space > 0 ? `Too close to the board's edge: ${amount}` : "Crosses the board's edge";
    case "keepout":
      return `Not allowed in the keep-out area ${s.labels[object!]}`;
  }
}
