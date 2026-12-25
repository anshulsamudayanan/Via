/** What Studio tells people about a board as it is now: the parser's warnings, and where the drawing is not exact. */

import { KICAD5_FILE_VERSION } from "./board-objects";
import type { StudioController } from "./controller";
import { exists, KIND, outerCopperOnly } from "./scene";
import { words } from "./words";

export interface Message {
  tone: "warning" | "info";
  /** What the parser calls it, or the area of the board it is about. */
  about: string;
  text: string;
}

/** Which clearances KiCad kept when it filled the zones. */
export const RULES_USED = { project: "with the project's clearances", board: "with the board's net classes", defaults: "with its own default clearances, because the board came without its project" } as const;

const APPROXIMATE_SHAPES = new Set(["trapezoid", "chamfered_rect", "custom"]);

export function boardMessages({ board: { info }, live, scene }: Pick<StudioController, "board" | "live" | "scene">): Message[] {
  const out: Message[] = info.warnings.map((w) => ({ tone: "warning", about: words(w.code), text: w.message }));
  const warn = (about: string, text: string) => out.push({ tone: "warning", about, text });
  const note = (about: string, text: string) => out.push({ tone: "info", about, text });

  const { outline, filling, model } = live;
  if (!outline.bounds) warn("Outline", live.isKicad ? "The board has no outline. Draw one on Edge.Cuts." : "The board has no outline.");
  else if (!outline.closed) warn("Outline", "The board outline isn't closed, so its area and edge distances can't be relied on. The rings on the board show where.");
  if (!scene.stableIds) warn("Identity", "An older version of VIA has read this file. Texts and the details of zones and drawings are missing here.");

  // In a file from another tool the whole copper of a custom pad is a drawing of its own (adapters/ipc2581.py).
  const approximated = (shape: string) => APPROXIMATE_SHAPES.has(shape) && (live.isKicad || shape !== "custom");
  const approximate = model.components.reduce(
    (n, c) => n + c.source.pads.filter((p) => approximated(p.shape) || (p.shape === "roundrect" && !p.roundrect_ratio)).length,
    0,
  );
  if (approximate) note("Pads", `${approximate} custom, trapezoid, chamfered or unspecified rounded pad${approximate === 1 ? " is" : "s are"} drawn as the bounding rectangle.`);
  const unknown = scene.unknownPours.length;
  const nets = `${unknown === 1 ? "one net" : `${unknown} nets`} still miss${unknown === 1 ? "es" : ""}`;
  if (unknown && !live.isKicad && !outerCopperOnly(info)) note("Zones", `${scene.pours.length ? "The file doesn't have the copper of every zone" : "The file holds the outlines of the zones, but not their copper"}, so what ${nets} can't be told.`);
  else if (unknown && live.isKicad) warn("Zones", `This revision was stored without the copper of its zones, so what ${nets} can't be told. Analyse the revision once, and VIA reads it again.`);
  else if (filling.outdated) warn("Zones", "The copper of the zones is from before your last edits. Fill all zones (B) to see it as it will be.");
  else if (filling.by) note("Zones", `KiCad ${filling.by.kicad_version} filled the zones ${RULES_USED[filling.by.rules]}.`);
  else if (scene.pours.length) note("Zones", `The zones show the copper that ${live.isKicad ? "KiCad gave them in" : "they have in"} the file.`);
  const empty = live.unfilled().length;
  if (empty && !unknown && live.isKicad) warn("Zones", `${empty === 1 ? "One zone has" : `${empty} zones have`} no copper yet. Fill all zones (B).`);
  if (scene.kind.some((k, i) => k === KIND.text && exists(scene, i))) note("Text", "Texts are drawn in a plain typeface of the same size, and variables like ${TITLE} as they are in the file.");
  const custom = info.constraints.custom_rules?.length;
  if (custom) note("Rules", `Clearances are checked by the net classes and the board's rules, without the project's ${custom === 1 ? "custom rule" : `${custom} custom rules`}. KiCad's own design rule check applies ${custom === 1 ? "it" : "them"}.`);
  const version = Number(info.source.format_version);
  if (live.isKicad && info.constraints.rules_source !== "project_file" && !(version > 0 && version <= KICAD5_FILE_VERSION)) note("Rules", "Only the board file was imported. Upload the KiCad project as a .zip to bring in its net classes and design rules.");
  return out;
}
