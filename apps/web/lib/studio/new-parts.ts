/** What isn't on the board yet: copies of what is selected, and one more of a footprint the board uses. */

import type { Footprint } from "@via/types";

import { uuid } from "@/lib/uuid";

import type { Abilities } from "./board-objects";
import type { Item, Passenger } from "./carry";
import { type ComponentState, differences, isEditableField, newComponent, type Placement, placementOf, round6 } from "./component-state";
import type { Edit, EditHistory } from "./edits";
import type { LiveBoard, Own } from "./live-board";

/** The next number in a series: R1 becomes R8 when R7 is the highest in use. */
export function nextReference(like: string, used: Iterable<string>): string {
  const series = like.replace(/\d+$/, "") || "X";
  let highest = 0;
  for (const r of used) if (r.startsWith(series) && /^\d+$/.test(r.slice(series.length))) highest = Math.max(highest, Number(r.slice(series.length)));
  return `${series}${highest + 1}`;
}

function newPart(live: LiveBoard, base: Footprint, reference: string, state: ComponentState, at: Placement): Passenger {
  const id = uuid();
  const create = { ...state, copy_of: base.id!, reference };
  return { id, create, part: newComponent(base, id, { ...create, ...at }, live.flip) };
}

/** Copies of components on the board, as they are now, with the next free references. They keep their nets. */
export function duplicates(live: LiveBoard, history: EditHistory, parts: readonly number[]): Passenger[] {
  const used = new Set(live.components().map((c) => c.reference));
  return parts.map((i) => {
    const now = live.part(i).source;
    const edit = history.of(now.id!);
    // The server makes a copy from a part that the revision has, so a copy of a copy starts from the same one.
    const base = edit?.kind === "add_component" ? live.revisionPart(edit.after.copy_of)! : live.revisionPart(now.id!)!;
    const reference = nextReference(now.reference, used);
    used.add(reference);
    return newPart(live, base, reference, differences(base, { ...now, locked: false }), placementOf(now));
  });
}

/**
 * One more of a footprint that the board uses, on the front, connected to nothing. Value and fields describe the
 * part it is copied from, so they start empty: the value is the footprint's name, as when KiCad adds one.
 */
export function anotherOf(live: LiveBoard, footprint: string): Passenger | null {
  const base = live.board.model.components.find((c) => c.footprint === footprint)?.source;
  if (!base?.id) return null;
  const blank: Footprint = {
    ...base,
    locked: false,
    value: base.value === null ? null : footprint.slice(footprint.indexOf(":") + 1),
    properties: Object.fromEntries(Object.entries(base.properties).filter(([k]) => !isEditableField(k))),
    attributes: base.attributes.filter((a) => a !== "dnp"),
    pads: base.pads.map((p) => ({ ...p, net: null })),
  };
  const reference = nextReference(base.reference, live.components().map((c) => c.reference));
  return newPart(live, base, reference, differences(base, blank), { ...placementOf(base), rotation: 0, side: "top" });
}

/** Copies of zones, drawings and texts as they are now. */
export const copies = (live: LiveBoard, items: readonly number[]): Item[] => items.map((i) => ({ id: uuid(), own: live.ownAt(i)! }));

/** What adds a zone, drawing or text like this one, unlocked. What the board's file has no place for is left out. */
export function added(id: string, { kind, now }: Own, can: Abilities): Edit {
  const given = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== "" && v !== false));
  if (kind === "graphic") {
    const { shape, points, width, layer, filled, net } = now;
    return { kind: "add_graphic", target: { kind, id, label: layer }, after: { shape, points, width, layer, ...given({ filled: can.fill && filled, net: can.nets ? net : null }) } };
  }
  if (kind === "text") {
    const { text, x, y, layer, width, height, thickness, rotation, bold, italic, align, valign, mirrored } = now;
    const pen = thickness ?? round6(Math.min(width, height) / (bold ? 5 : 8)); // KiCad's own choice
    return { kind: "add_text", target: { kind, id, label: text.split("\n")[0]!.slice(0, 300) }, after: { text, x, y, layer, width, height, thickness: pen, rotation, align, valign, ...given({ bold, italic, mirrored }) } };
  }
  const { outline, holes, layers, net, name, keepout, priority, clearance, min_thickness, pad_connection, thermal_gap, thermal_bridge, islands, island_area, smoothing, smoothing_radius } = now;
  const copper = { net, priority, clearance, min_thickness, pad_connection, thermal_gap, thermal_bridge, smoothing, smoothing_radius, ...(can.zones ? { islands, island_area } : {}) };
  return { kind: "add_zone", target: { kind, id, label: (name || net).slice(0, 300) || null }, after: { outline, holes, layers, ...given({ name: can.zones ? name : null, ...(keepout ? { keepout } : copper) }) } };
}
