/** What Studio tells people about a board: the parser's warnings, and where the drawing is not exact. */

import type { StudioBoard } from "@/lib/pcb/board-loader";

export interface Message {
  tone: "warning" | "info";
  /** Parser code, or the area of the board it is about. */
  about: string;
  text: string;
}

/** KiCad 5's file version. Up to it the board file carries the net classes; later they are in the .kicad_pro. */
const KICAD5_FILE_VERSION = 20171130;
const APPROXIMATE_SHAPES = new Set(["trapezoid", "chamfered_rect", "custom"]);

export function boardMessages({ info, scene, model }: StudioBoard): Message[] {
  const out: Message[] = info.warnings.map((w) => ({ tone: "warning", about: w.code, text: w.message }));
  const warn = (about: string, text: string) => out.push({ tone: "warning", about, text });
  const note = (about: string, text: string) => out.push({ tone: "info", about, text });

  if (!info.outline.closed) warn("Outline", "The board outline isn't closed, so its area and edge distances can't be relied on.");
  if (!scene.stableIds) warn("Identity", "This revision was imported by an older parser and has no lasting object ids. Upload the board again before editing it in Studio.");

  const approximate = model.components.reduce(
    (n, c) => n + c.source.pads.filter((p) => APPROXIMATE_SHAPES.has(p.shape) || (p.shape === "roundrect" && !p.roundrect_ratio)).length,
    0,
  );
  if (approximate) note("Pads", `${approximate} custom, trapezoid, chamfered or unspecified rounded pad${approximate === 1 ? " is" : "s are"} drawn as the bounding rectangle.`);
  const unknown = scene.unknownPours.length;
  if (unknown) warn("Zones", `This revision was stored without the copper of its zones, so what ${unknown === 1 ? "one net" : `${unknown} nets`} still miss${unknown === 1 ? "es" : ""} can't be told. Analyse the revision once, and VIA reads it again.`);
  else if (scene.pours.zone.length) note("Zones", "Zones are filled as KiCad left them in the file. Only KiCad fills them around new tracks: press B there after saving.");
  note("Text", "Text on the board isn't parsed, so it isn't drawn. The references and pad names you see are labels made from the component data.");
  const custom = info.constraints.custom_rules?.length;
  if (custom) note("Rules", `Clearances are checked by the net classes and the board's rules, without the project's ${custom === 1 ? "custom rule" : `${custom} custom rules`}. KiCad's own design rule check applies ${custom === 1 ? "it" : "them"}.`);
  const version = Number(info.source.format_version);
  if (info.constraints.rules_source !== "project_file" && !(version > 0 && version <= KICAD5_FILE_VERSION)) note("Rules", "Only the board file was imported. Upload the KiCad project as a .zip to bring in its net classes and design rules.");
  return out;
}
