"use client";

import { AlertTriangle, CircleDot, CornerUpLeft, X } from "lucide-react";
import { cn } from "@via/ui";
import type { ReactNode } from "react";

import { layerColor } from "@/lib/pcb/palette";
import { sizeWarning } from "@/lib/studio/clearance";
import { exactLength, parseLength } from "@/lib/studio/grid";
import type { Corners } from "@/lib/studio/route";
import { useTheme } from "@/lib/use-theme";

import { sizeProblem } from "./copper-properties";
import { useStudio } from "./context";
import { SmallField } from "./fields";
import { ToolSeparator } from "./parts";

const CORNER_LABELS: [Corners, string, string][] = [[45, "45°", "Corners of 45°"], [90, "90°", "Right angles"], [0, "Free", "Any angle"]];

/** The row under the toolbar, for the tool that is on. */
export const Options = ({ label, children }: { label: string; children: ReactNode }) => (
  <div role="toolbar" aria-label={label} className="flex h-9 shrink-0 items-center gap-2 overflow-x-auto border-b border-border bg-surface-sunken px-3 text-xs whitespace-nowrap [scrollbar-width:none]">{children}</div>
);

/** What can be done with what is being drawn. Stays in reach when the row scrolls sideways on a small screen. */
export const Acts = ({ children }: { children: ReactNode }) => (
  // The row's colour is translucent, so the page's is under it.
  <div className="sticky -right-3 flex h-full shrink-0 items-center gap-1 bg-background bg-[linear-gradient(var(--color-surface-sunken),var(--color-surface-sunken))] pr-3"><ToolSeparator />{children}</div>
);

/** The active layer, of those that the tool can use. */
export function LayerChoice({ value, layers }: { value: string; layers: readonly string[] }) {
  const { controller } = useStudio();
  const theme = useTheme();
  const layer = controller.live.model.layers.find((l) => l.name === value);
  return (
    <label className="flex shrink-0 items-center gap-1.5">
      {layer ? <span aria-hidden="true" className="size-2.5 shrink-0" style={{ background: layerColor(layer.name, layer.kind, layer.side, layer.innerIndex, theme) }} /> : null}
      <span className="sr-only">Layer</span>
      <select value={value} onChange={(e) => controller.setActiveLayer(e.target.value)} className="h-6 cursor-pointer rounded-[4px] border border-border bg-background px-1 font-mono text-xs">
        {layers.includes(value) ? null : <option value={value}>{value}</option>}
        {layers.map((l) => <option key={l} value={l}>{l}</option>)}
      </select>
    </label>
  );
}

/** One of a few. `options`: value, label and what it means. */
export function Choice<T extends string | number>({ label, options, value, onChange }: { label: string; options: readonly (readonly [T, ReactNode, string])[]; value: T; onChange: (value: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex shrink-0 rounded-[4px] border border-border">
      {options.map(([id, name, title]) => (
        <button
          key={id} type="button" role="radio" aria-checked={value === id} title={title}
          onClick={() => onChange(id)}
          className={cn("h-5.5 px-1.5 first:rounded-l-[3px] last:rounded-r-[3px]", value === id ? "bg-surface-hover text-foreground" : "text-muted hover:text-foreground")}
        >
          {name}
        </button>
      ))}
    </div>
  );
}

/** The angles that tracks, zones and lines turn at. */
export function CornerChoice() {
  const { controller, state } = useStudio();
  return <Choice label="Corners" options={CORNER_LABELS} value={state.corners} onChange={(corners) => controller.setPrefs({ corners })} />;
}

/** What the Route and Via tools make. Under the toolbar while one of them is on; how the track is doing is in the status bar. */
export function RouteOptions() {
  const { controller, state } = useStudio();
  const { routing, live, board } = controller;
  const { tool, route, units, editable } = state;
  if (!editable || (tool !== "route" && tool !== "via")) return null;
  const net = routing.route?.net ?? state.net ?? -1;
  const width = routing.width(net);
  const via = routing.viaSize(net);
  const { constraints } = board.info;
  const number = (text: string) => parseLength(text, units)!;
  const check = (text: string) => sizeProblem(parseLength(text, units));
  return (
    <Options label={tool === "route" ? "Route options" : "Via options"}>
      {tool === "route" ? (
        <>
          <LayerChoice value={route?.via ?? state.activeLayer ?? ""} layers={live.stack} />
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
      {tool === "route" ? <CornerChoice /> : null}
      <label className="flex shrink-0 items-center gap-1.5" title="On: nothing is placed where it would be too close to something else. Off: it is only marked.">
        <input type="checkbox" checked={state.keepClear} onChange={(e) => controller.setPrefs({ keepClear: e.target.checked })} className="accent-[var(--color-accent)]" />
        Keep clearance
      </label>
      {route ? (
        <Acts>
          {live.stack.length > 1 ? <Act label="Place via" keys="V" pressed={route.via !== null} icon={<CircleDot />} onClick={() => routing.toggleVia()} /> : null}
          <Act label="Back" keys="Backspace" icon={<CornerUpLeft />} onClick={() => routing.back()} />
          <Act label="Finish" onClick={() => routing.finish()} disabled={!route.clicks} />
          <Act label="Cancel" icon={<X />} onClick={() => routing.cancel()} />
        </Acts>
      ) : null}
    </Options>
  );
}

/** Sizes, where they come from, and the way back to that once something else was typed. */
export function Sized({ label, from, warning, typed, onReset, children }: { label: string; from: string; warning?: string | null; typed: boolean; onReset: () => void; children: ReactNode }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span className="text-muted">{label}</span>
      {children}
      {warning ? <span title={warning}><AlertTriangle className="size-3.5 text-warning" aria-label={warning} /></span> : null}
      {typed ? <button type="button" onClick={onReset} title="Go by the rest of the board again" className="text-accent hover:underline">Reset</button> : <span className="max-w-40 truncate text-subtle" title={from}>{from}</span>}
    </span>
  );
}

/** Also for links that stand beside such buttons. */
export const actStyle = (pressed = false) =>
  cn("flex h-6 shrink-0 items-center gap-1 rounded-[4px] px-1.5 disabled:text-subtle [&>svg]:size-3.5", pressed ? "bg-surface-hover text-foreground" : "text-muted hover:bg-surface-hover hover:text-foreground");

export function Act({ label, keys, icon, onClick, pressed, disabled }: { label: string; keys?: string; icon?: ReactNode; onClick: () => void; pressed?: boolean; disabled?: boolean }) {
  return (
    <button type="button" aria-pressed={pressed} disabled={disabled} onClick={onClick} title={keys ? `${label} (${keys})` : undefined} className={actStyle(pressed)}>
      {icon}
      {label}
    </button>
  );
}
