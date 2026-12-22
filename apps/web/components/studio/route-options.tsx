"use client";

import { AlertTriangle, CircleDot, CornerUpLeft, X } from "lucide-react";
import { cn } from "@via/ui";
import { type ReactNode, useSyncExternalStore } from "react";

import { layerColor } from "@/lib/pcb/palette";
import { sizeWarning } from "@/lib/studio/clearance";
import { exactLength, formatLength, parseLength } from "@/lib/studio/grid";
import type { Corners } from "@/lib/studio/route";
import { useTheme } from "@/lib/use-theme";

import { sizeProblem } from "./copper-properties";
import { useStudio } from "./context";
import { SmallField } from "./fields";
import { ToolSeparator } from "./parts";

const CORNER_LABELS: [Corners, string, string][] = [[45, "45°", "Corners of 45°"], [90, "90°", "Right angles"], [0, "Free", "Any angle"]];

/** What the Route and Via tools make, and how the track that is being drawn is doing. Under the toolbar while one of them is on. */
export function RouteOptions() {
  const { controller, state } = useStudio();
  const theme = useTheme();
  const { routing, live, board } = controller;
  const { tool, route, units, editable } = state;
  if (!editable || (tool !== "route" && tool !== "via")) return null;
  const net = routing.route?.net ?? state.net ?? -1;
  const width = routing.width(net);
  const via = routing.viaSize(net);
  const { constraints } = board.info;
  const layer = board.model.layers.find((l) => l.name === state.activeLayer);
  const number = (text: string) => parseLength(text, units)!;
  const check = (text: string) => sizeProblem(parseLength(text, units));
  return (
    <div role="toolbar" aria-label={tool === "route" ? "Route options" : "Via options"} className="flex h-9 shrink-0 items-center gap-2 overflow-x-auto border-b border-border bg-surface-sunken px-3 text-xs whitespace-nowrap [scrollbar-width:none]">
      {tool === "route" ? (
        <>
          <label className="flex shrink-0 items-center gap-1.5">
            {layer ? <span aria-hidden="true" className="size-2.5 shrink-0" style={{ background: layerColor(layer.name, layer.kind, layer.side, layer.innerIndex, theme) }} /> : null}
            <span className="sr-only">Layer</span>
            <select
              value={route?.via ?? state.activeLayer ?? ""}
              onChange={(e) => controller.setActiveLayer(e.target.value)}
              className="h-6 cursor-pointer rounded-[4px] border border-border bg-background px-1 font-mono text-xs"
            >
              {live.stack.includes(state.activeLayer ?? "") ? null : <option value={state.activeLayer ?? ""}>{state.activeLayer}</option>}
              {live.stack.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
          <Sized label="Width" from={width.from} warning={sizeWarning(constraints, { width: width.width }, units)} typed={state.trackWidth !== null} onReset={() => controller.setSizes({ trackWidth: null })}>
            <SmallField data-track-width="" label="Track width" unit={units} value={exactLength(width.width, units)} check={check} onCommit={(t) => controller.setSizes({ trackWidth: number(t) })} />
          </Sized>
        </>
      ) : null}
      {live.stack.length > 1 ? (
        <Sized label="Via" from={via.from} warning={sizeWarning(constraints, { diameter: via.diameter, drill: via.drill }, units)} typed={state.viaSize !== null} onReset={() => controller.setSizes({ viaSize: null })}>
          <SmallField
            label="Via diameter" unit={units} value={exactLength(via.diameter, units)}
            check={(t) => check(t) ?? (number(t) > via.drill ? null : "Larger than its drill.")}
            onCommit={(t) => controller.setSizes({ viaSize: { diameter: number(t), drill: via.drill } })}
          />
          <span className="text-subtle">drill</span>
          <SmallField
            label="Via drill" unit={units} value={exactLength(via.drill, units)}
            check={(t) => check(t) ?? (number(t) < via.diameter ? null : "Smaller than its diameter.")}
            onCommit={(t) => controller.setSizes({ viaSize: { diameter: via.diameter, drill: number(t) } })}
          />
        </Sized>
      ) : null}
      {tool === "route" ? (
        <div role="radiogroup" aria-label="Corners" className="flex shrink-0 rounded-[4px] border border-border">
          {CORNER_LABELS.map(([value, label, title]) => (
            <button
              key={value} type="button" role="radio" aria-checked={state.corners === value} title={title}
              onClick={() => controller.setPrefs({ corners: value })}
              className={cn("h-5.5 px-1.5 first:rounded-l-[3px] last:rounded-r-[3px]", state.corners === value ? "bg-surface-hover text-foreground" : "text-muted hover:text-foreground")}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      <label className="flex shrink-0 items-center gap-1.5" title="On: nothing is placed where it would be too close to something else. Off: it is only marked.">
        <input type="checkbox" checked={state.keepClear} onChange={(e) => controller.setPrefs({ keepClear: e.target.checked })} className="accent-[var(--color-accent)]" />
        Keep clearance
      </label>
      {route ? (
        <>
          <ToolSeparator />
          {live.stack.length > 1 ? <Act label="Place via" keys="V" pressed={route.via !== null} icon={<CircleDot />} onClick={() => routing.toggleVia()} /> : null}
          <Act label="Back" keys="Backspace" icon={<CornerUpLeft />} onClick={() => routing.back()} />
          <Act label="Finish" onClick={() => routing.finish()} disabled={!route.clicks} />
          <Act label="Cancel" icon={<X />} onClick={() => routing.cancel()} />
        </>
      ) : null}
      <Progress />
    </div>
  );
}

/** Sizes, where they come from, and the way back to that once something else was typed. */
function Sized({ label, from, warning, typed, onReset, children }: { label: string; from: string; warning: string | null; typed: boolean; onReset: () => void; children: ReactNode }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span className="text-muted">{label}</span>
      {children}
      {warning ? <span title={warning}><AlertTriangle className="size-3.5 text-warning" aria-label={warning} /></span> : null}
      {typed ? <button type="button" onClick={onReset} title="Go by the net's class or the rest of the board again" className="text-accent hover:underline">Reset</button> : <span className="max-w-40 truncate text-subtle" title={from}>{from}</span>}
    </span>
  );
}

function Act({ label, keys, icon, onClick, pressed, disabled }: { label: string; keys?: string; icon?: ReactNode; onClick: () => void; pressed?: boolean; disabled?: boolean }) {
  return (
    <button
      type="button" aria-pressed={pressed} disabled={disabled} onClick={onClick} title={keys ? `${label} (${keys})` : undefined}
      className={cn("flex h-6 shrink-0 items-center gap-1 rounded-[4px] px-1.5 disabled:text-subtle [&>svg]:size-3.5", pressed ? "bg-surface-hover text-foreground" : "text-muted hover:bg-surface-hover hover:text-foreground")}
    >
      {icon}
      {label}
    </button>
  );
}

/** Follows the pointer, so it is by itself: how long the track is, and what it is too close to. */
function Progress() {
  const { controller, state } = useStudio();
  const { routing } = controller;
  const problem = useSyncExternalStore(controller.subscribeView, () => routing.problem, () => null);
  const length = useSyncExternalStore(controller.subscribeView, () => routing.route?.length ?? 0, () => 0);
  const net = state.route ? (state.route.net ?? "no net") : null;
  return (
    <span className="ml-auto flex min-w-0 items-center gap-2 pl-2">
      {problem ? <span className="flex min-w-0 items-center gap-1.5 text-warning"><AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{problem}</span></span> : null}
      {net !== null ? <span className="shrink-0 text-muted"><span className="font-mono">{net}</span>, <span className="font-mono tabular-nums">{formatLength(length, state.units)}</span> {state.units}</span> : null}
    </span>
  );
}
