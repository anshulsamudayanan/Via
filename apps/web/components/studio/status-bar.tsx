"use client";

import { type ReactNode, useSyncExternalStore } from "react";

import { formatLength, gridLabel } from "@/lib/studio/grid";

import { useConnections } from "./bottom-panel";
import { describe } from "./canvas";
import { useStudio, useSync } from "./context";

/** Position under the pointer and what is there, or where the carried parts are. */
export function StatusBar() {
  const { controller, state } = useStudio();
  const cursor = useSyncExternalStore(controller.subscribeView, controller.getCursor, () => null);
  const move = controller.editor.carrying?.move;
  const at = move ? [move.lead.x, move.lead.y] as const : cursor && controller.snapped(cursor.x, cursor.y);
  const length = (v: number) => formatLength(v, state.units);
  const signed = (v: number) => `${v < 0 ? "" : "+"}${length(v)}`;
  return (
    <section aria-label="Status" className="flex h-6 shrink-0 items-center gap-4 overflow-hidden border-t border-border px-3 text-[11px] whitespace-nowrap text-muted">
      <span className="font-mono tabular-nums" title="Position in the board file's coordinates. Y increases downwards, as in KiCad.">
        <span className="text-subtle">X</span> <span className="inline-block w-[4.5rem] text-right">{at ? length(at[0]) : "-"}</span>
        <span className="ml-3 text-subtle">Y</span> <span className="inline-block w-[4.5rem] text-right">{at ? length(at[1]) : "-"}</span>
        <span className="ml-1.5">{state.units}</span>
      </span>
      {move ? (
        <>
          <span>By <span className="font-mono tabular-nums">{signed(move.shift.x)}, {signed(move.shift.y)}</span></span>
          <span>Rotation <span className="font-mono tabular-nums">{Number(move.lead.rotation.toFixed(3))}°</span>, {move.lead.side === "top" ? "front" : "back"}</span>
          <span className="min-w-0 flex-1 truncate text-right">Click to put down, R to rotate, Shift+F to flip, Esc to put back</span>
        </>
      ) : (
        <>
          <span>Grid <span className="font-mono">{gridLabel(state.grid, state.units)}</span>{state.snapToGrid ? "" : ", snap off"}</span>
          {state.activeLayer ? <span>Layer <span className="font-mono">{state.activeLayer}</span></span> : null}
          <span className="min-w-0 flex-1 truncate text-right">
            {cursor?.hover != null ? describe(controller, cursor.hover) : state.selection.length ? `${state.selection.length} selected` : ""}
          </span>
        </>
      )}
      <ConnectionCount />
      <DraftStatus />
    </section>
  );
}

/** Seen also when the panel that lists them is closed. */
function ConnectionCount(): ReactNode {
  const changes = useConnections();
  const apart = changes.filter((c) => c.kind === "apart").length;
  const shorts = changes.length - apart;
  if (!changes.length) return null;
  return <span className="text-warning" title="Listed under Connectivity in the bottom panel">{[apart && `${apart} came apart`, shorts && `${shorts} short circuit${shorts === 1 ? "" : "s"}`].filter(Boolean).join(", ")}</span>;
}

/** Whether VIA has the edits: a closed tab loses nothing then. */
function DraftStatus(): ReactNode {
  const { controller } = useStudio();
  const { store, saving } = useSync();
  if (!controller.editor.history.transactions.length) return null;
  if (store === "stored" || store === "sending") return <span className="max-md:hidden">{saving ? "Saving" : store === "stored" ? "Edits kept on VIA" : "Keeping edits"}</span>;
  return <span className="text-warning">Edits only in this tab</span>;
}
