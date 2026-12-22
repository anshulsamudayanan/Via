"use client";

import { useEffect } from "react";

import type { StudioController } from "@/lib/studio/controller";
import type { DraftSync } from "@/lib/studio/draft-sync";

const PAN_PX = 60;

const TYPING = "input:not([type=checkbox]), select, textarea, [contenteditable=true], [role=menu], [role=dialog]";

/** A key as it is written below: "r", "Shift+R", "Ctrl+Z". Ctrl also stands for Command. */
function keyName(e: KeyboardEvent): string {
  const letter = /^[a-z]$/i.test(e.key);
  const key = letter ? (e.shiftKey || e.ctrlKey || e.metaKey ? e.key.toUpperCase() : e.key.toLowerCase()) : e.key;
  return `${e.ctrlKey || e.metaKey ? "Ctrl+" : ""}${letter && e.shiftKey ? "Shift+" : ""}${key}`;
}

/** Keyboard shortcuts for the whole workspace, except while typing or inside a menu or dialog. */
export function useShortcuts(c: StudioController, sync: DraftSync | null, setHelp: (open: boolean) => void) {
  useEffect(() => {
    const { editor } = c;
    /** Moves the selected parts by a grid step, or the view when there are none. */
    const arrow = (dx: number, dy: number) => () => {
      if (!editor.nudge(dx, dy)) c.pan(-dx * PAN_PX, -dy * PAN_PX);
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
      m: () => editor.pickUp(),
      r: () => editor.rotate(90),
      "Shift+R": () => editor.rotate(-90),
      "Shift+F": () => editor.flip(),
      Enter: () => editor.drop(),
      Delete: () => editor.remove(),
      Backspace: () => editor.remove(),
      "Ctrl+D": () => editor.duplicate(),
      "Ctrl+S": () => void sync?.save(),
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target instanceof HTMLElement ? e.target : null;
      const key = keyName(e);
      if (e.defaultPrevented || e.altKey) return;
      if (el?.closest(TYPING)) {
        // Saving works from anywhere, and takes over what is being typed.
        if (key !== "Ctrl+S") return;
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
  }, [c, sync, setHelp]);
}
