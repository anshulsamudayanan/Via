/** The copper of a scene: which of its objects are copper, on what layers, and in what shape. Pours are apart, in `areasOf`. */

import type { Pad, PcbLayerDef } from "@via/types";

import { arcPolyline } from "@/lib/pcb/geometry";

import { copperStack } from "./component-state";
import { KIND, type Scene, SHAPE } from "./scene";
import { Area, disc, padShape, segment, type Shape } from "./shapes";

export const areasOf = ({ pours: p }: Scene): Area[] => Array.from(p.zone, (_, k) => new Area(p.corners.subarray(p.start[k], p.start[k + 1]), p.reach[k]!));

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
  private readonly bit: ReadonlyMap<string, number>;
  /** Copper layers of each of the scene's layer sets. */
  private readonly masks: number[] = [];
  private readonly shapes: (Shape | undefined)[] = [];

  constructor(
    readonly scene: Scene,
    layers: readonly PcbLayerDef[],
    /** The pad at a scene index, as this scene has it. */
    readonly pad: (i: number) => Pad,
  ) {
    this.bit = new Map(copperStack(layers).map((name, k) => [name, 1 << k]));
  }

  /** The copper layers of a layer set, one bit each. */
  mask(set: number): number {
    return (this.masks[set] ??= this.layers(this.scene.layerSets[set]!));
  }

  layers(names: readonly string[]): number {
    return names.reduce((m, n) => m | (this.bit.get(n) ?? 0), 0);
  }

  /** The layers that an object has copper on. 0: it is no copper, or it has been removed. */
  on(i: number): number {
    const { kind, layers } = this.scene;
    if (kind[i] === KIND.component || kind[i] === KIND.zone) return 0;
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
