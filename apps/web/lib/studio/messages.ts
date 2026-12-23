/** What Studio tells people about a board: the parser's warnings, and where the drawing is not exact. */

import type { StudioBoard } from "@/lib/pcb/board-loader";

import { KICAD5_FILE_VERSION } from "./board-objects";
import { KIND } from "./scene";

export interface Message {
  tone: "warning" | "info";
  /** What the parser calls it, or the area of the board it is about. */
  about: string;
  text: string;
}

const APPROXIMATE_SHAPES = new Set(["trapezoid", "chamfered_rect", "custom"]);

/** "not_shown" → "Not shown". */
const inWords = (code: string) => (code[0]!.toUpperCase() + code.slice(1)).replaceAll("_", " ");

export function boardMessages({ info, scene, model }: StudioBoard): Message[] {
  const out: Message[] = info.warnings.map((w) => ({ tone: "warning", about: inWords(w.code), text: w.message }));
  const warn = (about: string, text: string) => out.push({ tone: "warning", about, text });
  const note = (about: string, text: string) => out.push({ tone: "info", about, text });

  if (!info.outline.closed) warn("Outline", "The board outline isn't closed, so its area and edge distances can't be relied on.");
  if (!scene.stableIds) warn("Identity", "An older version of VIA has read this file. Texts and the details of zones and drawings are missing here.");

  const approximate = model.components.reduce(
    (n, c) => n + c.source.pads.filter((p) => APPROXIMATE_SHAPES.has(p.shape) || (p.shape === "roundrect" && !p.roundrect_ratio)).length,
    0,
  );
  if (approximate) note("Pads", `${approximate} custom, trapezoid, chamfered or unspecified rounded pad${approximate === 1 ? " is" : "s are"} drawn as the bounding rectangle.`);
  const unknown = scene.unknownPours.length;
  if (unknown) warn("Zones", `This revision was stored without the copper of its zones, so what ${unknown === 1 ? "one net" : `${unknown} nets`} still miss${unknown === 1 ? "es" : ""} can't be told. Analyse the revision once, and VIA reads it again.`);
  else if (scene.pours.length) note("Zones", "Zones are filled as KiCad left them in the file. Only KiCad fills them around new tracks: press B there after saving.");
  if (scene.kind.includes(KIND.text)) note("Text", "Texts are drawn in a plain typeface of the same size, and variables like ${TITLE} as they are in the file.");
  const custom = info.constraints.custom_rules?.length;
  if (custom) note("Rules", `Clearances are checked by the net classes and the board's rules, without the project's ${custom === 1 ? "custom rule" : `${custom} custom rules`}. KiCad's own design rule check applies ${custom === 1 ? "it" : "them"}.`);
  const version = Number(info.source.format_version);
  if (info.constraints.rules_source !== "project_file" && !(version > 0 && version <= KICAD5_FILE_VERSION)) note("Rules", "Only the board file was imported. Upload the KiCad project as a .zip to bring in its net classes and design rules.");
  return out;
}
