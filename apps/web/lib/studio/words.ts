/** How Studio writes things out: counts, names in order, and what the settings of zones, drawings and texts are called. */

import type { GraphicNow, RULES } from "./board-objects";

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Sorts names with their numbers counted: R2 before R10. */
export const byName = new Intl.Collator(undefined, { numeric: true }).compare;

/** "through_hole" as people write it. */
export const words = (v: string) => (v === "smd" ? "SMD" : v.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()));

const KINDS: Record<string, string> = { track: "Track", via: "Via", zone: "Zone", graphic: "Drawing", text: "Text", layer: "Layer", stackup: "Copper layers", zones: "Zones" };

/** What an edit is about: "R1", "Track GND", "Text Rev B". */
export const targetName = ({ kind, id, label }: { kind: string; id: string; label?: string | null }) =>
  KINDS[kind] ? [KINDS[kind], label].filter(Boolean).join(" ") : label || id;

/** Several things in a sentence: "a, b and c". */
export const listed = (all: readonly string[]) => (all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);

export const PADS = [["thermal", "Thermal spokes"], ["solid", "Solid"], ["thru_hole_only", "Spokes on plated holes, others solid"], ["none", "Not connected"]] as const;
export const ISLANDS = [["always", "Remove"], ["never", "Keep"], ["below_area", "Remove small ones"]] as const;
export const SMOOTHING = [["none", "None"], ["chamfer", "Chamfer"], ["fillet", "Fillet"]] as const;
export const RULE_LABELS: Record<(typeof RULES)[number], string> = { tracks: "Tracks", vias: "Vias", pads: "Pads", copper_pour: "Copper of zones", footprints: "Footprints" };
export const SHAPES: Record<GraphicNow["shape"], string> = { line: "Line", arc: "Arc", circle: "Circle", rect: "Rectangle", polygon: "Polygon" };
export const SIDES = { align: [["left", "Left"], ["center", "Centre"], ["right", "Right"]], valign: [["top", "Top"], ["center", "Middle"], ["bottom", "Bottom"]] } as const;
