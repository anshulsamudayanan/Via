"use client";

import { useEffect } from "react";

import type { DrawTool } from "@/lib/studio/drawing";

import type { StudioValue } from "./context";

const PAN_PX = 60;
/** The tools for zones, shapes and texts, by the key that takes them. */
export const DRAW_KEYS: Record<DrawTool, string> = { zone: "P", keepout: "K", line: "D", rect: "E", circle: "C", arc: "A", polygon: "Y", text: "I" };

const TYPING = "input:not([type=checkbox]), select, textarea, [contenteditable=true], [role=menu], [role=dialog]";

/** Puts the cursor into a text box, with its text selected. */
export function enter(selector: string) {
  const box = document.querySelector<HTMLInputElement>(selector);
  box?.focus(); // not every browser does that with `select`
  box?.select();
}

/** A key as it is written below: "r", "Shift+R", "Ctrl+Z". Ctrl also stands for Command. */
function keyName(e: KeyboardEvent): string {
  const letter = /^[a-z]$/i.test(e.key);
  const key = letter ? (e.shiftKey || e.ctrlKey || e.metaKey ? e.key.toUpperCase() : e.key.toLowerCase()) : e.key;
  return `${e.ctrlKey || e.metaKey ? "Ctrl+" : ""}${letter && e.shiftKey ? "Shift+" : ""}${key}`;
}

/** Keyboard shortcuts for the whole workspace, except while typing or inside a menu or dialog. */
export function useShortcuts({ controller: c, sync, checks, comparison, find, showResults, showAside }: StudioValue, setHelp: (open: boolean) => void) {
  useEffect(() => {
    const { editor, routing, drawing } = c;
    /** Moves the end of what is drawn or what is selected by a grid step, or the view when there is neither. */
    const arrow = (dx: number, dy: number) => () => {
      if (!routing.nudge(dx, dy) && !drawing.nudge(dx, dy) && !editor.nudge(dx, dy)) c.pan(-dx * PAN_PX, -dy * PAN_PX);
    };
    const actions: Record<string, () => void> = {
      s: () => c.setTool("select"),
      h: () => c.setTool("pan"),
      f: c.fit,
      "0": c.fit,
      Home: c.fitAll,
      z: () => c.zoomTo(c.state.selection),
      "+": () => c.zoom(1),
      "=": () => c.zoom(1),
      "-": () => c.zoom(-1),
      ArrowLeft: arrow(-1, 0),
      ArrowRight: arrow(1, 0),
      ArrowUp: arrow(0, -1),
      ArrowDown: arrow(0, 1),
      n: () => c.highlightNet(c.state.net === null ? c.selectedNet() : null),
      "/": () => routing.swap(),
      g: () => c.setPrefs({ gridVisible: !c.state.gridVisible }),
      "[": () => c.stepGrid(-1),
      "]": () => c.stepGrid(1),
      u: () => c.setPrefs({ units: c.state.units === "mm" ? "mil" : "mm" }),
      l: () => c.cycleCopper(),
      PageUp: () => c.activateSide("top"),
      PageDown: () => c.activateSide("bottom"),
      Escape: () => c.escape(),
      "?": () => setHelp(true),
      "Ctrl+A": () => c.selectAll(),
      "Ctrl+Z": editor.undo,
      "Ctrl+Y": editor.redo,
      "Ctrl+Shift+Z": editor.redo,
    };
    /** These act once, however long the key is held. */
    const once: Record<string, () => void> = {
      ...Object.fromEntries(Object.entries(DRAW_KEYS).map(([tool, key]) => [key.toLowerCase(), () => c.setTool(tool as DrawTool)])),
      b: () => void sync?.fill(),
      "Ctrl+F": find,
      "Shift+C": () => {
        showResults("checks");
        void checks.run();
      },
      "Shift+O": () => showResults("optimize"),
      "Shift+A": () => showAside("assistant"),
      "Shift+V": () => showResults("versions"),
      o: () => (c.beside ? comparison.flip() : editor.compare(c.state.preview === "now")),
      m: () => editor.pickUp(),
      r: () => editor.rotate(90),
      "Shift+R": () => editor.rotate(-90),
      "Shift+F": () => editor.flip(),
      x: () => {
        c.setTool("route");
        routing.beginHere();
      },
      v: () => (routing.route ? routing.toggleVia() : c.setTool("via")),
      t: () => {
        const [from] = editor.selected();
        if (from !== undefined && editor.selected().length === 1) c.selectChain(from);
      },
      w: () => enter("[data-track-width]"),
      Enter: () => (routing.route ? routing.fix() : drawing.tool ? drawing.fix() : editor.drop()),
      Delete: () => editor.remove(),
      Backspace: () => {
        if (!routing.back() && !drawing.back()) editor.remove();
      },
      "Ctrl+D": () => editor.duplicate(),
      "Ctrl+S": () => void sync?.save(),
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      const key = keyName(e);
      if (e.defaultPrevented || e.altKey) return;
      if (el?.closest(TYPING)) {
        // Saving works from anywhere, and takes over what is being typed. Finding works from any text box of the workspace.
        if (key !== "Ctrl+S" && (key !== "Ctrl+F" || el.closest("[role=menu], [role=dialog]"))) return;
        el.blur();
      }
      // On a button or checkbox, Space and Enter press it.
      if ((key === " " || key === "Enter") && el?.closest("button, a, input")) return;
      if (key === " ") {
        e.preventDefault();
        c.holdSpace(true);
        return;
      }
      const action = once[key] ?? actions[key] ?? (key.startsWith("Shift+") ? actions[e.key.toLowerCase()] : undefined);
      if (!action) return;
      e.preventDefault();
      if (!(e.repeat && once[key])) action();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") c.holdSpace(false);
    };
    // Space released in another window is never reported here.
    const onBlur = () => c.holdSpace(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [c, sync, checks, comparison, find, showResults, showAside, setHelp]);
}
