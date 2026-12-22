/**
 * A component after an edit: where its pads and drawings go when it is moved, turned or flipped.
 *
 * This is the browser's counterpart of `set_state` in services/optimization (via_opt/changes.py). When a draft is
 * saved the server works out every edit again and checks the file against it, so this only decides what is shown;
 * edit-parity.test.ts holds it to the same results. Angles and flips follow KiCad: docs/CHANGE_MANAGEMENT.md.
 */

import type { Footprint, Pad, PcbLayerDef, Point } from "@via/types";

import { rotate } from "@/lib/pcb/geometry";

export interface Placement {
  x: number;
  y: number;
  rotation: number;
  side: "top" | "bottom";
}

/** What an edit sets. Anything left out stays as it is. */
export interface ComponentState extends Partial<Placement> {
  locked?: boolean;
  reference?: string;
  value?: string;
  /** Field name to text; null removes the field. */
  properties?: Record<string, string | null>;
  flags?: Partial<Record<Flag, boolean>>;
  /** Position of the pad in the footprint to net name; null disconnects it. */
  pad_nets?: Record<string, string | null>;
}

/** A new part: a copy of a footprint that the base revision has. */
export type NewComponentState = ComponentState & Placement & { copy_of: string; reference: string };

export const FLAGS = ["exclude_from_bom", "exclude_from_pos_files", "dnp"] as const;
export type Flag = (typeof FLAGS)[number];

/** KiCad's resolution, a nanometre. */
export const round6 = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;
export const angle = (deg: number): number => round6(((deg % 360) + 360) % 360) % 360;

export const placementOf = (c: Footprint): Placement => ({ ...c.position, rotation: c.rotation, side: c.side === "bottom" ? "bottom" : "top" });

/** The names of the copper layers, front to back. */
export function copperStack(layers: readonly PcbLayerDef[]): string[] {
  const order = { top: 0, inner: 1, none: 1, bottom: 2 };
  return layers.filter((l) => l.kind === "copper").sort((a, b) => order[a.side] - order[b.side] || a.index - b.index).map((l) => l.name);
}

/** The layer that a flipped part's layer becomes. Copper pairs up by position in the stack: KiCad 5 boards may rename it. */
export type LayerFlip = (name: string) => string;

export function layerFlip(layers: readonly PcbLayerDef[]): LayerFlip {
  const copper = copperStack(layers);
  const pairs = new Map(copper.map((name, i) => [name, copper[copper.length - 1 - i]!]));
  const swap: Record<string, string> = { "F.": "B.", "B.": "F." };
  return (name) => pairs.get(name) ?? (swap[name.slice(0, 2)] ?? name.slice(0, 2)) + name.slice(2);
}

/** Where a point fixed to a part ends up when the part goes from one placement to another. */
export function carrier(from: Placement, to: Placement): (p: Point) => Point {
  const flipped = from.side !== to.side;
  if (!flipped && !angle(to.rotation - from.rotation)) return (p) => ({ x: round6(p.x + to.x - from.x), y: round6(p.y + to.y - from.y) });
  return (p) => {
    const [lx, ly] = rotate([p.x - from.x, p.y - from.y], -from.rotation);
    const [x, y] = rotate([lx, flipped ? -ly : ly], to.rotation);
    return { x: round6(to.x + x), y: round6(to.y + y) };
  };
}

export function applyState(c: Footprint, s: ComponentState, flip: LayerFlip): Footprint {
  const from = placementOf(c);
  const to: Placement = { x: s.x ?? from.x, y: s.y ?? from.y, rotation: s.rotation === undefined ? from.rotation : angle(s.rotation), side: s.side ?? from.side };
  const out: Footprint = { ...c };
  const flipped = to.side !== from.side;
  if (flipped || to.x !== from.x || to.y !== from.y || angle(to.rotation - from.rotation)) {
    const carry = carrier(from, to);
    out.pads = c.pads.map((p): Pad => {
      const own = p.rotation - from.rotation;
      const moved = { ...p, position: carry(p.position), rotation: angle(flipped ? to.rotation - own : to.rotation + own) };
      if (!flipped) return moved;
      const offset = p.drill?.offset;
      return { ...moved, layers: p.layers.map(flip), drill: p.drill && offset ? { ...p.drill, offset: { x: offset.x, y: -offset.y } } : p.drill };
    });
    out.graphics = c.graphics.map((g) => {
      const [a, b] = g.points;
      // A turned rectangle is a polygon, as the parser reports it.
      const turned = g.kind === "rect" && to.rotation && a && b;
      return {
        ...g,
        kind: turned ? "polygon" : g.kind,
        points: (turned ? [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }] : g.points).map(carry),
        layer: flipped ? flip(g.layer) : g.layer,
      };
    });
    out.position = { x: to.x, y: to.y };
    out.rotation = to.rotation;
    if (flipped) {
      out.layer = flip(c.layer);
      out.side = to.side;
    }
  }
  if (s.locked !== undefined) out.locked = s.locked;
  if (s.reference !== undefined) out.reference = s.reference;
  if (s.value !== undefined) out.value = s.value;
  if (s.properties) {
    const all: Record<string, string | null> = { ...c.properties, ...s.properties };
    out.properties = Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => Boolean(e[1]) || !(e[0] in s.properties!)));
  }
  for (const [flag, on] of Object.entries(s.flags ?? {})) {
    if (on !== out.attributes.includes(flag)) out.attributes = on ? [...out.attributes, flag] : out.attributes.filter((a) => a !== flag);
  }
  if (s.pad_nets) {
    const nets = s.pad_nets;
    out.pads = out.pads.map((p, i) => (String(i) in nets ? { ...p, net: nets[i] || null } : p));
  }
  return out;
}

/** A copy of `base` as a part of its own. It has no symbol in the schematic, so it drops where its sheet was. */
export function newComponent(base: Footprint, id: string, s: NewComponentState, flip: LayerFlip): Footprint {
  const properties = { ...base.properties };
  delete properties.Sheetname;
  delete properties.Sheetfile;
  const pads = base.pads.map((p, i) => ({ ...p, uuid: null, id: `${id}/pad:${i}` }));
  return applyState({ ...base, id, uuid: id, properties, pads }, s, flip);
}

/** Fields that belong to the schematic or the library can't be edited on the board. As in via_pcb/footprint_edit.py. */
const RESERVED_FIELDS = new Set(["Reference", "Value", "Footprint", "Sheetfile", "Sheetname", "Sheet file", "Sheet name"]);
export const isEditableField = (name: string): boolean => Boolean(name) && !RESERVED_FIELDS.has(name) && !name.startsWith("ki_");

/** What has to be set on `base` to make it `now`, apart from where it is. */
export function differences(base: Footprint, now: Footprint): ComponentState {
  const out: ComponentState = {};
  if (Boolean(now.locked) !== Boolean(base.locked)) out.locked = Boolean(now.locked);
  if (now.value !== null && now.value !== base.value) out.value = now.value;
  const fields = [...new Set([...Object.keys(base.properties), ...Object.keys(now.properties)])].filter((k) => isEditableField(k) && now.properties[k] !== base.properties[k]);
  if (fields.length) out.properties = Object.fromEntries(fields.map((k) => [k, now.properties[k] ?? null]));
  const flags = FLAGS.filter((f) => now.attributes.includes(f) !== base.attributes.includes(f));
  if (flags.length) out.flags = Object.fromEntries(flags.map((f) => [f, now.attributes.includes(f)]));
  const nets = now.pads.flatMap((p, i) => (p.net === base.pads[i]!.net ? [] : [[String(i), p.net] as const]));
  if (nets.length) out.pad_nets = Object.fromEntries(nets);
  return out;
}

/**
 * Whether KiCad keeps a net on this pad: it needs copper. A paste-only pad has none, nor has an unplated hole whose
 * pad is no larger than the hole (the usual mounting hole). Mirrors `takes_net` in via_opt/changes.py.
 */
export function takesNet(pad: Pad, isCopper: (layer: string) => boolean): boolean {
  if (!pad.layers.some(isCopper)) return false;
  if (pad.type !== "npth" || !pad.drill || (pad.shape !== "circle" && pad.shape !== "oval")) return true;
  const { diameter, slot_length, offset } = pad.drill;
  return pad.size.x > diameter || (pad.shape === "oval" && pad.size.y > (slot_length || diameter)) || Boolean(offset && (offset.x || offset.y));
}
