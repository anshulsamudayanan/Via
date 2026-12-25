"use client";

import { Spinner } from "@via/ui";
import { AlertTriangle } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { Carry } from "@/lib/studio/carry";
import type { DrawTool } from "@/lib/studio/drawing";
import { formatLength, gridLabel } from "@/lib/studio/grid";

import { useConnections } from "./bottom-panel";
import { describe } from "./canvas";
import { useFilling, useStudio, useSync } from "./context";

/** What the next click does, by how many corners there are. */
const HINTS: Record<DrawTool, (placed: number) => string> = {
  zone: (n) => (n < 3 ? "Click for its corners" : "Click the first corner to close it, Esc to stop"),
  keepout: (n) => (n < 3 ? "Click for its corners" : "Click the first corner to close it, Esc to stop"),
  polygon: (n) => (n < 3 ? "Click for its corners" : "Click the first corner to close it, Esc to stop"),
  line: (n) => (n ? "Click for the next corner, twice to finish, Esc to stop" : "Click where the line begins"),
  rect: (n) => (n ? "Click the opposite corner" : "Click a corner, or drag"),
  circle: (n) => (n ? "Click where it goes through" : "Click its middle, or drag"),
  arc: (n) => ["Click where the arc begins", "Click where it ends", "Click a point that it goes through"][n]!,
  text: () => "Click where its middle goes",
};

/** Position under the pointer and what is there, or where what is carried or drawn is. */
export function StatusBar() {
  const { controller, state } = useStudio();
  const cursor = useSyncExternalStore(controller.subscribeView, controller.getCursor, () => null);
  const { editor, routing, drawing } = controller;
  const move = editor.carrying?.move;
  const next = drawing.next && { x: drawing.next[0], y: drawing.next[1] };
  const lead = move?.lead ?? routing.route?.end ?? routing.spot ?? next;
  const turned = move instanceof Carry ? move.lead : null;
  const at = lead ? [lead.x, lead.y] as const : cursor && controller.snapped(cursor.x, cursor.y);
  const length = (v: number) => formatLength(v, state.units);
  const signed = (v: number) => `${v < 0 ? "" : "+"}${length(v)}`;
  const { problem } = routing;
  const { tool, measure } = drawing;
  const wrong = tool && drawing.problem;
  return (
    <section aria-label="Status" className="flex h-6 shrink-0 items-center gap-4 overflow-hidden border-t border-border px-3 text-[11px] whitespace-nowrap text-muted">
      <span className="font-mono tabular-nums" title={`Position as the board's own tool shows it. Y increases ${controller.live.yShown(1) < 0 ? "upwards" : "downwards"}.`}>
        <span className="text-subtle">X</span> <span className="inline-block w-[4.5rem] text-right">{at ? length(at[0]) : "-"}</span>
        <span className="ml-3 text-subtle">Y</span> <span className="inline-block w-[4.5rem] text-right">{at ? length(controller.live.yShown(at[1])) : "-"}</span>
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
      ) : tool ? (
        <>
          <span>Layer <span className="font-mono">{drawing.layer}</span></span>
          {measure ? <span>{measure.what} <span className="font-mono tabular-nums">{measure.mm.map(length).join(" × ")}</span></span> : null}
          {wrong ? <Problem text={wrong[0]!.toUpperCase() + wrong.slice(1)} /> : <span className="min-w-0 flex-1 truncate text-right">{tool === "text" && !state.pen.text.trim() ? "Type the text in the row above the board" : HINTS[tool](state.placed)}</span>}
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
      <ZoneStatus />
      <ConnectionCount />
      <DraftStatus />
    </section>
  );
}

/** What a click here would be too close to. */
const Problem = ({ text }: { text: string }) => (
  <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 text-warning"><AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{text}</span></span>
);

/** Zones whose copper isn't what KiCad would make of them now, and the way to have it make that. */
function ZoneStatus(): ReactNode {
  const { controller, sync, state } = useStudio();
  const { filling, why, outdated, unfilled } = useFilling();
  if (!controller.live.isKicad) return null; // no zone has copper in its file, and nothing here can give it any
  if (filling) return <span className="flex items-center gap-1.5"><Spinner label="" />Filling zones</span>;
  const text = outdated ? "Zones out of date" : unfilled.length ? `${unfilled.length} zone${unfilled.length === 1 ? "" : "s"} without copper` : null;
  if (!text) return null;
  if (!state.editable || why) return <span title={why ?? undefined}>{text}</span>;
  return <button type="button" onClick={() => void sync?.fill()} title="Fill all zones with KiCad (B)" className="hover:text-foreground">{text}</button>;
}

/** Seen also when the panel that lists them is closed. */
function ConnectionCount(): ReactNode {
  const { showResults } = useStudio();
  const { apart, shorts, open } = useConnections();
  const wrong = [apart.length && `${apart.length} came apart`, shorts.length && `${shorts.length} short circuit${shorts.length === 1 ? "" : "s"}`].filter(Boolean).join(", ");
  if (!wrong && !open.length) return null;
  return (
    <button type="button" onClick={() => showResults("connectivity")} title="Show them under Connectivity" className="hover:text-foreground">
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
