"use client";

import { useSyncExternalStore } from "react";

import { formatLength, gridLabel } from "@/lib/studio/grid";

import { describe } from "./canvas";
import { useStudio } from "./context";

/** Position under the pointer and what is there. */
export function StatusBar() {
  const { controller, state } = useStudio();
  const cursor = useSyncExternalStore(controller.subscribeView, controller.getCursor, () => null);
  const at = cursor && controller.snapped(cursor.x, cursor.y);
  return (
    <section aria-label="Status" className="flex h-6 shrink-0 items-center gap-4 overflow-hidden border-t border-border px-3 text-[11px] whitespace-nowrap text-muted">
      <span className="font-mono tabular-nums" title="Position in the board file's coordinates. Y increases downwards, as in KiCad.">
        <span className="text-subtle">X</span> <span className="inline-block w-[4.5rem] text-right">{at ? formatLength(at[0], state.units) : "-"}</span>
        <span className="ml-3 text-subtle">Y</span> <span className="inline-block w-[4.5rem] text-right">{at ? formatLength(at[1], state.units) : "-"}</span>
        <span className="ml-1.5">{state.units}</span>
      </span>
      <span>Grid <span className="font-mono">{gridLabel(state.grid, state.units)}</span>{state.snapToGrid ? "" : ", snap off"}</span>
      {state.activeLayer ? <span>Layer <span className="font-mono">{state.activeLayer}</span></span> : null}
      <span className="min-w-0 flex-1 truncate text-right">
        {cursor?.hover != null ? describe(controller, cursor.hover) : state.selection.length ? `${state.selection.length} selected` : ""}
      </span>
    </section>
  );
}
