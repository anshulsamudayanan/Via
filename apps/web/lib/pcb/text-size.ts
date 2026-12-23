/**
 * How much room KiCad gives a text of the board, and where it writes it.
 *
 * Measured in KiCad 9.0.6, whose own font has kept its size since KiCad 6 (text-size.test.ts has KiCad's numbers). VIA
 * writes with a font of the browser instead, stretched to the same width and height, so letters look different but take
 * the same room. Variables such as ${TITLE} are shown as written, bars over letters aren't drawn, and a text with an
 * outline font takes the room that KiCad's own would.
 */

import type { BoardText } from "@via/types";

import { rotate } from "./geometry";

/** A text, and where it is. */
export interface TextPlace extends Pick<BoardText, "text" | "width" | "height" | "thickness" | "bold" | "italic" | "rotation" | "align" | "valign" | "mirrored"> {
  x: number;
  y: number;
}

/** How far each character from space to ~ moves the next one, in 21sts of a character's width. */
const ADVANCE = [
  16, 10, 16, 21, 20, 24, 26, 10, 14, 14, 16, 26, 10, 26, 10, 22, 20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 10, 10, 26, 26, 26, 18,
  27, 18, 21, 21, 21, 19, 18, 21, 22, 10, 16, 21, 17, 24, 22, 22, 21, 22, 21, 20, 16, 22, 18, 24, 20, 18, 20, 14, 14, 14, 12, 16,
  8, 19, 19, 18, 19, 18, 12, 19, 19, 10, 10, 17, 11, 28, 19, 19, 19, 19, 13, 17, 12, 19, 16, 22, 17, 16, 17, 14, 20, 14, 15,
];
const OTHER = 19;

/** From one line to the next, in heights of a character. */
const LINE = 1.61;
/** What KiCad adds to the height of the first line. */
const FIRST = 1.17;

/** The lines as they are written: without the marks for bars and small letters, e.g. ~{RESET}. */
export const textLines = (text: string): string[] => text.replace(/[~^_]\{([^{}]*)\}/g, "$1").split("\n");

/** How wide a line is, in widths of a character. */
const advance = (line: string): number => Array.from(line).reduce((sum, c) => sum + (ADVANCE[c.charCodeAt(0) - 32] ?? OTHER), 0) / 21;

/** The pen that a text is written with. */
export const penOf = ({ width, height, thickness, bold }: Pick<TextPlace, "width" | "height" | "thickness" | "bold">): number =>
  Math.min(thickness || Math.min(width, height) / (bold ? 5 : 8), Math.min(width, height) / 4);

/** The corners of a text's box, which is what KiCad picks it by. */
export function textBox(t: TextPlace): [number, number][] {
  const lines = textLines(t.text);
  const pen = 3 * penOf(t);
  const w = (Math.max(...lines.map(advance)) - 0.2) * t.width + pen;
  const over = (FIRST - 1) * (t.height + pen);
  const h = t.height + pen + over + (lines.length - 1) * LINE * t.height;
  const from = { left: 0, center: -w / 2, right: -w }[t.align];
  const left = t.mirrored ? -w - from : from;
  const top = { top: -over, center: -h / 2, bottom: over - h }[t.valign];
  return ([[left, top], [left + w, top], [left + w, top + h], [left, top + h]] as const).map((p) => {
    const [x, y] = rotate(p, t.rotation);
    return [t.x + x, t.y + y];
  });
}

export interface Line {
  text: string;
  /** Where it begins, seen from the text's place, before it is turned and mirrored. */
  x: number;
  /** The foot of its capital letters. */
  y: number;
  width: number;
}

/** Where each line is written. */
export function placeLines(t: TextPlace): Line[] {
  const lines = textLines(t.text);
  const side = (t.thickness ?? penOf(t)) / 1.52;
  const height = (FIRST + (lines.length - 1) * LINE) * t.height;
  const first = 1.0476 * t.height - 0.052 * (t.thickness ?? penOf(t)) - { top: 0, center: height / 2, bottom: height }[t.valign];
  return lines.map((text, k) => {
    const width = advance(text) * t.width;
    return { text, width, x: { left: side, center: -width / 2, right: -width - side }[t.align], y: first + k * LINE * t.height };
  });
}
