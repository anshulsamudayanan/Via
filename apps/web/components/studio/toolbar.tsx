"use client";

import {
  ArrowLeft, Crosshair, Download, Grid3x3, Keyboard, Magnet, Maximize, Minus, MousePointer2, Move, PanelBottom, PanelLeft, PanelRight, Plus, Redo2,
  Save, ScanSearch, Route, Spline, SunDim, Tag, Undo2, Hand,
} from "lucide-react";
import { Badge, Dialog, DialogContent, Kbd } from "@via/ui";
import Link from "next/link";
import { useContext, useSyncExternalStore } from "react";

import { useApi } from "@/components/api-context";
import { GRID_SIZES, gridLabel } from "@/lib/studio/grid";
import type { PanelPrefs } from "@/lib/studio/preferences";

import { StudioContext, useStudio } from "./context";
import { ToolButton, ToolSeparator } from "./parts";

const SHORTCUTS: [string, string][] = [
  ["Select tool", "S"], ["Pan tool", "H"], ["Pan with any tool", "Space + drag, middle drag"], ["Zoom", "Wheel, + and -"], ["Fit board", "F or 0"], ["Fit everything, inside and outside the outline", "Home"],
  ["Zoom to selection", "Z"], ["Move the view", "Arrow keys"], ["Add or remove from selection", "Shift or Ctrl + click"], ["Next object under the pointer", "Click again"],
  ["Select what is inside", "Drag left to right"], ["Select what is touched", "Drag right to left"], ["Highlight the selected net", "N"], ["Front / back copper", "Page Up / Page Down"],
  ["Next copper layer", "L"], ["Grid finer / coarser", "[ and ]"], ["Show or hide the grid", "G"], ["Millimetres or mils", "U"], ["Object menu", "Right click"], ["Clear selection, then highlight", "Esc"],
];

interface Props {
  panels: PanelPrefs;
  onToggle: (p: "left" | "right" | "bottom") => void;
  backHref: string;
  help: boolean;
  setHelp: (open: boolean) => void;
}

export function Toolbar({ panels, onToggle, backHref, help, setHelp }: Props) {
  const { controller, state, design, revision } = useStudio();
  const client = useApi();
  const isCurrent = revision.id === design.current_revision?.id;
  return (
    <header className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-2 [scrollbar-width:none]">
      <Link href={backHref} aria-label="Back to the design" className="flex size-7 shrink-0 items-center justify-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden="true" />
      </Link>
      <div className="mr-1 flex min-w-0 shrink-0 items-center gap-2 px-1">
        <h1 className="max-w-56 truncate text-[13px] font-medium" title={design.name}>{design.name}</h1>
        <span className="font-mono text-xs text-muted">r{revision.revision_number}</span>
        {isCurrent ? null : <Badge tone="warning">Not current</Badge>}
        <Badge>View only</Badge>
      </div>
      <ToolSeparator />
      <ToolButton label="Save" icon={<Save />} planned="arrives with component editing (Milestone 5.2)" />
      <ToolButton label="Undo" icon={<Undo2 />} planned="arrives with component editing (Milestone 5.2)" />
      <ToolButton label="Redo" icon={<Redo2 />} planned="arrives with component editing (Milestone 5.2)" />
      <ToolSeparator />
      <ToolButton label="Select" keys="S" icon={<MousePointer2 />} tool pressed={state.tool === "select"} onClick={() => controller.setTool("select")} />
      <ToolButton label="Pan" keys="H" icon={<Hand />} tool pressed={state.tool === "pan"} onClick={() => controller.setTool("pan")} />
      <ToolButton label="Move" icon={<Move />} planned="arrives with component editing (Milestone 5.2)" />
      <ToolButton label="Route" icon={<Route />} planned="arrives with the routing engine (Milestone 5.3)" />
      <ToolSeparator />
      <ToolButton label="Zoom out" keys="-" icon={<Minus />} onClick={() => controller.zoom(-1)} />
      <ZoomLevel />
      <ToolButton label="Zoom in" keys="+" icon={<Plus />} onClick={() => controller.zoom(1)} />
      <ToolButton label="Fit board" keys="F" icon={<Maximize />} onClick={controller.fit} />
      <ToolButton label="Zoom to selection" keys="Z" icon={<Crosshair />} disabled={!state.selection.length} onClick={() => controller.zoomTo(state.selection)} />
      <ToolSeparator />
      <ToolButton label="Show grid" keys="G" icon={<Grid3x3 />} pressed={state.gridVisible} onClick={() => controller.setPrefs({ gridVisible: !state.gridVisible })} />
      <ToolButton label="Snap cursor to grid" icon={<Magnet />} pressed={state.snapToGrid} onClick={() => controller.setPrefs({ snapToGrid: !state.snapToGrid })} />
      <select
        aria-label="Grid size"
        value={state.grid}
        onChange={(e) => controller.setPrefs({ grid: Number(e.target.value) })}
        className="h-7 shrink-0 cursor-pointer rounded-[4px] border border-border bg-background px-1.5 font-mono text-xs text-foreground"
      >
        {GRID_SIZES.map((g) => <option key={g} value={g}>{gridLabel(g, state.units)}</option>)}
      </select>
      <button
        type="button"
        onClick={() => controller.setPrefs({ units: state.units === "mm" ? "mil" : "mm" })}
        aria-label={`Units: ${state.units}. Switch to ${state.units === "mm" ? "mil" : "mm"}`}
        className="h-7 w-9 shrink-0 rounded-[4px] font-mono text-xs text-muted hover:bg-surface-hover hover:text-foreground"
      >
        {state.units}
      </button>
      <ToolSeparator />
      <ToolButton label="References and pad names" icon={<Tag />} pressed={state.labels} onClick={() => controller.setPrefs({ labels: !state.labels })} />
      <ToolButton label="Dim inactive layers" icon={<SunDim />} pressed={state.dimInactive} onClick={() => controller.setPrefs({ dimInactive: !state.dimInactive })} />
      <ToolButton
        label="Highlight the selected net"
        keys="N"
        icon={<Spline />}
        pressed={state.net !== null}
        disabled={state.net === null && controller.selectedNet() === null}
        onClick={() => controller.highlightNet(state.net === null ? controller.selectedNet() : null)}
      />
      <div className="min-w-2 flex-1" />
      <ToolButton label="Validate" icon={<ScanSearch />} planned="runs inside Studio from Milestone 5.5" />
      {revision.source_file ? (
        <a
          href={client.files.downloadUrl(revision.source_file.id)}
          download
          title={`Download ${revision.source_file.original_filename}, exactly as stored`}
          aria-label="Download board file"
          className="flex size-7 shrink-0 items-center justify-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground"
        >
          <Download className="size-4" aria-hidden="true" />
        </a>
      ) : null}
      <ToolButton label="Keyboard and mouse" keys="?" icon={<Keyboard />} onClick={() => setHelp(true)} />
      {/* Stays in reach when the toolbar scrolls sideways on a small screen. */}
      <div className="sticky -right-2 flex shrink-0 items-center gap-0.5 bg-background pr-2">
        <ToolSeparator />
        <ToolButton label="Browser panel" icon={<PanelLeft />} pressed={panels.left} onClick={() => onToggle("left")} />
        <ToolButton label="Messages panel" icon={<PanelBottom />} pressed={panels.bottom} onClick={() => onToggle("bottom")} />
        <ToolButton label="Properties panel" icon={<PanelRight />} pressed={panels.right} onClick={() => onToggle("right")} />
      </div>
      <Dialog open={help} onOpenChange={setHelp}>
        <DialogContent title="Keyboard and mouse">
          <dl className="grid max-h-[60vh] grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 overflow-y-auto text-[13px]">
            {SHORTCUTS.map(([what, keys]) => (
              <div key={what} className="contents">
                <dt className="text-muted">{what}</dt>
                <dd className="text-right"><Kbd>{keys}</Kbd></dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </header>
  );
}

/** On its own, so zooming re-renders this number and not the toolbar. */
function ZoomLevel() {
  const { controller } = useContext(StudioContext)!;
  const zoom = useSyncExternalStore(controller.subscribeView, controller.getZoom, controller.getZoom);
  return <span title="Zoom, relative to the whole board" className="w-12 shrink-0 text-center font-mono text-[11px] text-muted tabular-nums">{zoom}%</span>;
}
