"use client";

import { useEffect } from "react";

import type { StudioController } from "@/lib/studio/controller";

const PAN_PX = 60;

const TYPING = "input:not([type=checkbox]), select, textarea, [contenteditable=true], [role=menu], [role=dialog]";

/** Keyboard shortcuts for the whole workspace, except while typing or inside a menu or dialog. */
export function useShortcuts(c: StudioController, showHelp: () => void) {
  useEffect(() => {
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
      ArrowLeft: () => c.pan(PAN_PX, 0),
      ArrowRight: () => c.pan(-PAN_PX, 0),
      ArrowUp: () => c.pan(0, PAN_PX),
      ArrowDown: () => c.pan(0, -PAN_PX),
      n: () => c.highlightNet(c.state.net === null ? c.selectedNet() : null),
      g: () => c.setPrefs({ gridVisible: !c.state.gridVisible }),
      "[": () => c.stepGrid(-1),
      "]": () => c.stepGrid(1),
      u: () => c.setPrefs({ units: c.state.units === "mm" ? "mil" : "mm" }),
      l: () => c.cycleCopper(),
      PageUp: () => c.activateSide("top"),
      PageDown: () => c.activateSide("bottom"),
      Escape: () => c.escape(),
      "?": showHelp,
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target instanceof Element ? e.target : null;
      if (e.defaultPrevented || el?.closest(TYPING)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a") {
        e.preventDefault();
        c.selectAll();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === " ") {
        // On a button or checkbox, Space presses it.
        if (el?.closest("button, a, input")) return;
        e.preventDefault();
        c.holdSpace(true);
        return;
      }
      const action = actions[e.key] ?? actions[e.key.toLowerCase()];
      if (!action) return;
      e.preventDefault();
      action();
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
  }, [c, showHelp]);
}
