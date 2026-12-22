"use client";

import { AlertTriangle } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { Carry } from "@/lib/studio/carry";
import { formatLength, gridLabel } from "@/lib/studio/grid";

import { useConnections } from "./bottom-panel";
import { describe } from "./canvas";
import { useStudio, useSync } from "./context";

/** Position under the pointer and what is there, or where what is carried or drawn is. */
export function StatusBar({ onConnections }: { onConnections: () => void }) {
  const { controller, state } = useStudio();
  const cursor = useSyncExternalStore(controller.subscribeView, controller.getCursor, () => null);
  const { editor, routing } = controller;
  const move = editor.carrying?.move;
  const lead = move?.lead ?? routing.route?.end ?? routing.spot;
  const turned = move instanceof Carry ? move.lead : null;
  const at = lead ? [lead.x, lead.y] as const : cursor && controller.snapped(cursor.x, cursor.y);
  const length = (v: number) => formatLength(v, state.units);
  const signed = (v: number) => `${v < 0 ? "" : "+"}${length(v)}`;
  const { problem } = routing;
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
          {turned ? <span>Rotation <span className="font-mono tabular-nums">{Number(turned.rotation.toFixed(3))}°</span>, {turned.side === "top" ? "front" : "back"}</span> : null}
          <span className="min-w-0 flex-1 truncate text-right">Click to put down, {turned ? "R to rotate, Shift+F to flip, " : ""}Esc to put back</span>
        </>
      ) : state.route ? (
        <>
          <span>Layer <span className="font-mono">{state.activeLayer}{state.route.via ? ` to ${state.route.via}` : ""}</span></span>
          <span>Net <span className="font-mono">{state.route.net ?? "none"}</span></span>
          <span>Length <span className="font-mono tabular-nums">{length(routing.route?.length ?? 0)}</span></span>
          {problem ? <Problem text={problem} /> : <span className="min-w-0 flex-1 truncate text-right">Click for a corner, twice to finish, V for a via, / to go the other way round, Esc to stop</span>}
        </>
      ) : problem ? (
        <Problem text={problem} />
      ) : (
        <>
          <span>Grid <span className="font-mono">{gridLabel(state.grid, state.units)}</span>{state.snapToGrid ? "" : ", snap off"}</span>
          {state.activeLayer ? <span>Layer <span className="font-mono">{state.activeLayer}</span></span> : null}
          <span className="min-w-0 flex-1 truncate text-right">
            {cursor?.hover != null ? describe(controller, cursor.hover) : state.selection.length ? `${state.selection.length} selected` : ""}
          </span>
        </>
      )}
      <ConnectionCount onOpen={onConnections} />
      <DraftStatus />
    </section>
  );
}

/** What a click here would be too close to. */
const Problem = ({ text }: { text: string }) => (
  <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-warning"><AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{text}</span></span>
);

/** Seen also when the panel that lists them is closed. */
function ConnectionCount({ onOpen }: { onOpen: () => void }): ReactNode {
  const { apart, shorts, open } = useConnections();
  const wrong = [apart.length && `${apart.length} came apart`, shorts.length && `${shorts.length} short circuit${shorts.length === 1 ? "" : "s"}`].filter(Boolean).join(", ");
  if (!wrong && !open.length) return null;
  return (
    <button type="button" onClick={onOpen} title="Show them under Connectivity" className="hover:text-foreground">
      {wrong ? <span className="text-warning">{wrong}</span> : null}
      {wrong && open.length ? ", " : null}
      {open.length ? `${open.length} not routed` : null}
    </button>
  );
}

/** Whether VIA has the edits: a closed tab loses nothing then. */
function DraftStatus(): ReactNode {
  const { controller } = useStudio();
  const { store, saving } = useSync();
  if (!controller.editor.history.transactions.length) return null;
  if (store === "stored" || store === "sending") return <span className="max-md:hidden">{saving ? "Saving" : store === "stored" ? "Edits kept on VIA" : "Keeping edits"}</span>;
  return <span className="text-warning">Edits only in this tab</span>;
}
