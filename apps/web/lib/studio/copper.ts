/** The copper of a scene: which of its objects are copper, on what layers, and in what shape. Pours are apart, in `areaOf`. */

import type { Pad, PcbLayerDef } from "@via/types";

import { arcPolyline } from "@/lib/pcb/geometry";

import { copperStack } from "./component-state";
import { KIND, type Pour, type Scene, SHAPE } from "./scene";
import { Area, disc, padShape, segment, type Shape } from "./shapes";

const areas = new WeakMap<Pour, Area>();
/** An island of a zone's copper. Its edges are sorted once. */
export function areaOf(pour: Pour): Area {
  let area = areas.get(pour);
  if (!area) areas.set(pour, (area = new Area(pour.corners, pour.reach)));
  return area;
}

/** A via, track or drawing, by its numbers in `geom`. */
export function shapeOf(kind: number, g: Float64Array): Shape {
  switch (kind) {
    case SHAPE.capsule:
      return segment(g[0]!, g[1]!, g[2]!, g[3]!, g[4]!);
    case SHAPE.disc:
      return disc(g[0]!, g[1]!, g[2]!);
    case SHAPE.ring: {
      const [x, y, r, reach] = g as unknown as [number, number, number, number];
      return { line: [...arcPolyline([x + r, y], [x, y + r], [x - r, y]), ...arcPolyline([x - r, y], [x, y - r], [x + r, y])], reach, filled: false };
    }
    default:
      return { line: g.slice(1), reach: g[0]!, filled: kind === SHAPE.area };
  }
}

export class Copper {
  private bit: ReadonlyMap<string, number> = new Map();
  /** Copper layers of each of the scene's layer sets. */
  private readonly masks: number[] = [];
  private readonly shapes: (Shape | undefined)[] = [];

  constructor(
    readonly scene: Scene,
    layers: readonly PcbLayerDef[],
    /** The pad at a scene index, as this scene has it. */
    readonly pad: (i: number) => Pad,
  ) {
    this.relayer(layers);
  }

  /** The board has other copper layers now. */
  relayer(layers: readonly PcbLayerDef[]): void {
    this.bit = new Map(copperStack(layers).map((name, k) => [name, 1 << k]));
    this.masks.length = 0;
  }

  /** The copper layers of a layer set, one bit each. */
  mask(set: number): number {
    return (this.masks[set] ??= this.layers(this.scene.layerSets[set]!));
  }

  layers(names: readonly string[]): number {
    return names.reduce((m, n) => m | (this.bit.get(n) ?? 0), 0);
  }

  /** The layers that an object has copper on. 0: it is no copper, or it has been removed. A text on copper connects nothing. */
  on(i: number): number {
    const { kind, layers } = this.scene;
    if (kind[i] === KIND.component || kind[i] === KIND.zone || kind[i] === KIND.text) return 0;
    const mask = this.mask(layers[i]!);
    if (!mask || kind[i] !== KIND.pad) return mask;
    const { type, size } = this.pad(i);
    return type !== "npth" && (size.x > 0 || size.y > 0) ? mask : 0;
  }

  shape(i: number): Shape {
    const { kind, shape, geom, geomStart } = this.scene;
    return (this.shapes[i] ??= kind[i] === KIND.pad ? padShape(this.pad(i)) : shapeOf(shape[i]!, geom.subarray(geomStart[i]!, geomStart[i + 1]!)));
  }

  /** The object has another shape now. */
  forget(i: number): void {
    this.shapes[i] = undefined;
  }
}
