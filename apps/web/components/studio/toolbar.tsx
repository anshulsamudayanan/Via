"use client";

import {
  ArrowLeft, Ban, Cable, ChevronDown, Circle, CircleDot, CopyPlus, Download, FlipHorizontal2, Hand, Keyboard, Lightbulb, Maximize, MousePointer2, Move, PaintBucket, PanelBottom, PanelLeft,
  PanelRight, Pentagon, RectangleHorizontal, Redo2, RotateCcw, Route, Save, ScanSearch, Shapes, Slash, Spline, Trash2, Type, Undo2, VectorPolygon,
} from "lucide-react";
import { Badge, cn, Dialog, DialogContent, DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Kbd, Spinner, Tooltip } from "@via/ui";
import Link from "next/link";
import { type ReactNode, useContext, useSyncExternalStore } from "react";

import { useApi } from "@/components/api-context";
import { ConvertToKiCad } from "@/components/designs/convert-to-kicad";
import { kicadBoardOf } from "@/lib/revisions";
import type { DrawTool } from "@/lib/studio/drawing";
import { GRID_SIZES, gridLabel } from "@/lib/studio/grid";
import type { PanelPrefs } from "@/lib/studio/preferences";

import { StudioContext, useFilling, useStore, useStudio, useSync } from "./context";
import { DRAW_LABELS } from "./draw-options";
import { ToolButton, ToolSeparator, toolStyle } from "./parts";
import { DRAW_KEYS } from "./use-shortcuts";

const SHORTCUTS: [string, [string, string][]][] = [
  ["Edit", [
    ["Move what is selected", "Drag it, or M"], ["Put it down", "Click or Enter"], ["Put it back", "Esc or right click"], ["Off the grid", "Hold Ctrl"], ["Move by one grid step", "Arrow keys"],
    ["Move an end of a track, or a corner of a shape", "Drag its handle"], ["Add or remove a corner", "Right click there"], ["Rotate left / right", "R / Shift + R"], ["Flip to the other side", "Shift + F"],
    ["Duplicate", "Ctrl + D"], ["Delete", "Del"],
    ["Undo", "Ctrl + Z"], ["Redo", "Ctrl + Shift + Z, Ctrl + Y"], ["Check the board", "Shift + C"], ["Propose improvements", "Shift + O"], ["A proposal or a comparison: show the other board", "O"], ["Ask the assistant", "Shift + A"], ["Save as the next revision", "Ctrl + S"], ["Versions of the board", "Shift + V"],
  ]],
  ["Route", [
    ["Route tool, from the copper under the pointer", "X"], ["Place a corner", "Click or Enter"], ["Finish", "Click twice, or on the net's copper"], ["Stop, and keep what was placed", "Esc or right click"],
    ["Take back the last corner", "Backspace"], ["Go the other way round", "/"], ["Via at the next click", "V"], ["Go on on another layer", "L, Page Up, Page Down"], ["Set the track width", "W"],
    ["Move the end by one grid step", "Arrow keys"], ["Via tool, when no track is being drawn", "V"],
  ]],
  ["Zones and drawings", [
    ["Zone, of the highlighted net", DRAW_KEYS.zone], ["Fill all zones with KiCad", "B"], ["Keep-out area", DRAW_KEYS.keepout],
    ["Line / rectangle / circle / arc / polygon", [DRAW_KEYS.line, DRAW_KEYS.rect, DRAW_KEYS.circle, DRAW_KEYS.arc, DRAW_KEYS.polygon].join(" / ")], ["Text", DRAW_KEYS.text],
    ["Place a corner", "Click or Enter"], ["Rectangle or circle in one go", "Drag"], ["Close the shape", "Click its first corner, or twice"], ["Stop, and keep the shape", "Esc or right click"], ["Take back the last corner", "Backspace"],
  ]],
  ["Select", [
    ["Select tool", "S"], ["Find a component", "Ctrl + F, then Enter"], ["Add or remove from selection", "Shift or Ctrl + click"], ["Next object under the pointer", "Click again"], ["Select what is inside", "Drag left to right"],
    ["Select what is touched", "Drag right to left"], ["The whole track, up to its pads", "T"], ["Everything", "Ctrl + A"], ["Highlight the selected net", "N"], ["Object menu", "Right click"], ["Clear selection, then highlight", "Esc"],
  ]],
  ["View", [
    ["Pan tool", "H"], ["Pan with any tool", "Space + drag, middle drag"], ["Move the view", "Arrow keys, nothing selected"], ["Zoom", "Wheel, + and -"], ["Fit board", "F or 0"], ["Fit everything, inside and outside the outline", "Home"],
    ["Zoom to selection", "Z"], ["Front / back copper", "Page Up / Page Down"], ["Next copper layer", "L"], ["Grid finer / coarser", "[ and ]"], ["Show or hide the grid", "G"], ["Millimetres or mils", "U"],
  ]],
];

interface Props {
  panels: PanelPrefs;
  onToggle: (p: "left" | "right" | "bottom") => void;
  backHref: string;
  help: boolean;
  setHelp: (open: boolean) => void;
  /** Another revision is on its way. */
  loading: boolean;
}

export function Toolbar({ panels, onToggle, backHref, help, setHelp, loading }: Props) {
  const { controller, state, sync, checks, proposals, project, design, revision, readOnly, showResults, onConverted } = useStudio();
  const { running } = useStore(checks);
  const looking = useStore(proposals).running;
  const client = useApi();
  const isCurrent = revision.id === design.current_revision?.id;
  const kicadBoard = revision.writable ? undefined : kicadBoardOf(revision, design.revisions);
  const convertible = !revision.writable && !kicadBoard && project.my_role !== "viewer" && !project.archived_at;
  const { editor } = controller;
  const { transactions, cursor } = editor.history;
  const moving = state.carrying !== null;
  // Turning and flipping work on the way too.
  const idle = !state.editable || (!moving && !editor.selected().length);
  return (
    <header className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-2 [scrollbar-width:none]">
      <Link href={backHref} aria-label="Back to the design" className="flex size-7 shrink-0 items-center justify-center rounded-[4px] text-muted hover:bg-surface-hover hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden="true" />
      </Link>
      <div className="mr-1 flex min-w-0 shrink-0 items-center gap-2 px-1">
        <h1 className="max-w-56 truncate text-[13px] font-medium" title={design.name}>{design.name}</h1>
        <Tooltip side="bottom" content={<>Versions of the board<span className="ml-1.5 font-mono text-subtle">Shift+V</span></>}>
          <button type="button" aria-label={`r${revision.revision_number}${revision.name ? `, ${revision.name}` : ""}. Versions of the board`} onClick={() => showResults("versions")} className="flex h-7 items-center gap-1.5 rounded-[4px] px-1 text-xs text-muted hover:bg-surface-hover hover:text-foreground">
            <span className="font-mono">r{revision.revision_number}</span>
            {revision.name ? <span className="max-w-40 truncate">{revision.name}</span> : null}
          </button>
        </Tooltip>
        {isCurrent ? null : <Badge tone="warning">Not current</Badge>}
        {readOnly ? (
          <Tooltip side="bottom" content={readOnly}>
            <button type="button" aria-label={`View only. ${readOnly}`} className="rounded-full"><Badge>View only</Badge></button>
          </Tooltip>
        ) : null}
        {convertible ? (
          <ConvertToKiCad revision={revision} onConverted={onConverted} />
        ) : kicadBoard?.status === "ready" ? (
          <Link href={`${backHref.split("?")[0]}/studio?revision=${kicadBoard.id}`} className="text-xs whitespace-nowrap text-accent hover:underline">Open the KiCad board, r{kicadBoard.revision_number}</Link>
        ) : null}
        {loading ? <Spinner label="Loading the revision" /> : null}
      </div>
      <ToolSeparator />
      {readOnly ? null : <SaveButton />}
      <ToolButton label={state.route || state.placed ? "Take back the last corner" : cursor ? `Undo: ${transactions[cursor - 1]!.label}` : "Undo"} keys="Ctrl+Z" icon={<Undo2 />} disabled={!state.editable || (!cursor && !moving && !state.route && !state.placed)} onClick={editor.undo} />
      <ToolButton label={cursor < transactions.length ? `Redo: ${transactions[cursor]!.label}` : "Redo"} keys="Ctrl+Shift+Z" icon={<Redo2 />} disabled={!state.editable || cursor === transactions.length} onClick={editor.redo} />
      <ToolSeparator />
      <ToolButton label="Select" keys="S" icon={<MousePointer2 />} tool pressed={state.tool === "select" && !moving} onClick={() => controller.setTool("select")} />
      <ToolButton label="Pan" keys="H" icon={<Hand />} tool pressed={state.tool === "pan"} onClick={() => controller.setTool("pan")} />
      <ToolButton label="Move" keys="M" icon={<Move />} tool pressed={moving} disabled={idle} onClick={() => (moving ? editor.cancel() : editor.pickUp())} />
      <ToolButton label="Rotate" keys="R" icon={<RotateCcw />} disabled={idle} onClick={() => editor.rotate(90)} />
      <ToolButton label="Flip to the other side" keys="Shift+F" icon={<FlipHorizontal2 />} disabled={idle} onClick={() => editor.flip()} />
      <ToolButton label="Duplicate" keys="Ctrl+D" icon={<CopyPlus />} disabled={idle || moving} onClick={() => editor.duplicate()} />
      <ToolButton label="Delete" keys="Del" icon={<Trash2 />} disabled={idle || moving} onClick={() => editor.remove()} />
      <ToolButton label="Connected tracks follow what is moved" icon={<Cable />} pressed={state.follow} disabled={!state.editable} onClick={() => controller.setPrefs({ follow: !state.follow })} />
      <ToolSeparator />
      <ToolButton label="Route" keys="X" icon={<Route />} tool pressed={state.tool === "route"} disabled={!state.editable} onClick={() => controller.setTool("route")} />
      <ToolButton label="Via" keys="V" icon={<CircleDot />} tool pressed={state.tool === "via"} disabled={!state.editable} onClick={() => controller.setTool("via")} />
      <ToolButton label="Zone" keys={DRAW_KEYS.zone} icon={<VectorPolygon />} tool pressed={state.tool === "zone"} disabled={!state.editable} onClick={() => controller.setTool("zone")} />
      <FillButton />
      <DrawMenu />
      <ToolSeparator />
      <ViewMenu />
      <ToolButton label="Fit board" keys="F" icon={<Maximize />} onClick={controller.fit} />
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
      <ToolButton
        label="Highlight the selected net"
        keys="N"
        icon={<Spline />}
        pressed={state.net !== null}
        disabled={state.net === null && controller.selectedNet() === null}
        onClick={() => controller.highlightNet(state.net === null ? controller.selectedNet() : null)}
      />
      <div className="min-w-2 flex-1" />
      <ToolButton
        label={running ? "Checking the board" : "Check the board"}
        keys="Shift+C"
        icon={running ? <Spinner label="" /> : <ScanSearch />}
        disabled={running}
        cant={sync ? null : "Only people who can edit this project can run checks."}
        onClick={() => {
          showResults("checks");
          void checks.run();
        }}
      />
      <ToolButton
        label={looking ? "Looking for improvements" : "Propose improvements"}
        keys="Shift+O"
        icon={looking ? <Spinner label="" /> : <Lightbulb />}
        cant={readOnly}
        onClick={() => showResults("optimize")}
      />
      {revision.source_file ? (
        <a
          href={client.files.downloadUrl(revision.source_file.id)}
          download
          title={`Download ${revision.source_file.original_filename}, r${revision.revision_number} as stored${cursor ? ", without your unsaved edits" : ""}`}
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
          <div className="max-h-[60vh] space-y-4 overflow-y-auto text-[13px]">
            <p className="text-xs text-muted">On a Mac, Command does what Ctrl does here.</p>
            {SHORTCUTS.map(([group, list]) => (
              <section key={group} aria-label={group}>
                <h3 className="mb-1.5 text-xs font-medium">{group}</h3>
                <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1.5">
                  {list.map(([what, keys]) => (
                    <div key={what} className="contents">
                      <dt className="text-muted">{what}</dt>
                      <dd className="text-right"><Kbd>{keys}</Kbd></dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </header>
  );
}

const DRAW_ICONS: Record<Exclude<DrawTool, "zone">, ReactNode> = {
  line: <Slash />, rect: <RectangleHorizontal />, circle: <Circle />, polygon: <Pentagon />, text: <Type />, keepout: <Ban />,
  arc: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M3 18a9 9 0 0 1 18 0" /></svg>,
};
const DRAW_MENU = ["line", "rect", "circle", "arc", "polygon", "text", "keepout"] as const;

/** The tools that are used less often. Shows the one that is on. */
function DrawMenu() {
  const { controller, state } = useStudio();
  const on = DRAW_MENU.find((t) => t === state.tool);
  const off = !state.editable;
  return (
    <DropdownMenu>
      <Tooltip side="bottom" content={on ? DRAW_LABELS[on] : "Draw"}>
        <DropdownMenuTrigger asChild disabled={off}>
          <button type="button" aria-label={on ? `Draw: ${DRAW_LABELS[on]}` : "Draw"} className={cn(toolStyle(off, on !== undefined, true), "gap-0.5 px-1.5")}>
            {on ? DRAW_ICONS[on] : <Shapes />}
            <ChevronDown className="!size-3" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="start" className="min-w-44 rounded-lg p-1" onCloseAutoFocus={(e) => e.preventDefault()}>
        {DRAW_MENU.map((t) => (
          <DropdownMenuItem key={t} className="rounded-md px-2 py-1 text-xs" onSelect={() => controller.setTool(t)}>
            {DRAW_ICONS[t]}
            {DRAW_LABELS[t]}
            <span aria-hidden="true" className="ml-auto pl-6 font-mono text-[11px] text-subtle">{DRAW_KEYS[t]}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FillButton() {
  const { sync, state } = useStudio();
  const { filling, why } = useFilling();
  return <ToolButton label={filling ? "KiCad is filling the zones" : "Fill all zones with KiCad"} keys="B" icon={filling ? <Spinner label="" /> : <PaintBucket />} disabled={!state.editable || filling} cant={state.editable ? why : null} onClick={() => void sync?.fill()} />;
}

/** The one thing here that changes the design itself, so it says what it will do. */
function SaveButton() {
  const { controller, state, sync, revision } = useStudio();
  const { saving } = useSync();
  const { cursor } = controller.editor.history;
  const ready = cursor > 0 && !saving && !state.preview;
  return (
    <Tooltip side="bottom" content={<>{state.preview ? "Take the proposal or close it first." : cursor ? `Save ${cursor} ${cursor === 1 ? "edit" : "edits"} as the next revision. r${revision.revision_number} stays as it is.` : "There is nothing to save"}<span className="ml-1.5 font-mono text-subtle">Ctrl+S</span></>}>
      <button
        type="button"
        aria-disabled={!ready || undefined}
        aria-label={saving ? "Saving" : cursor ? `Save ${cursor} unsaved ${cursor === 1 ? "edit" : "edits"}` : "Save"}
        onClick={ready ? () => void sync?.save() : undefined}
        className={cn(
          // As wide as it gets with a count, so the other tools stay where they are.
          "flex h-7 min-w-22 shrink-0 items-center justify-center gap-1.5 rounded-[4px] px-2 text-xs [&>svg]:size-4",
          ready ? "bg-accent text-accent-foreground hover:bg-accent-hover" : "cursor-not-allowed text-subtle",
        )}
      >
        {saving ? <Spinner label="" /> : <Save aria-hidden="true" />}
        {saving ? "Saving" : "Save"}
        {cursor && !saving ? <span className="tabular-nums">{cursor}</span> : null}
      </button>
    </Tooltip>
  );
}

/** On its own, so zooming re-renders this number and not the toolbar. */
function ZoomLevel() {
  const { controller } = useContext(StudioContext)!;
  const zoom = useSyncExternalStore(controller.subscribeView, controller.getZoom, controller.getZoom);
  return <span title="Zoom, relative to the whole board" className="min-w-9 text-right font-mono text-[11px] tabular-nums">{zoom}%</span>;
}

/** What is shown of the board, and how large. The button says how large it is now. */
function ViewMenu() {
  const { controller, state } = useStudio();
  const item = "rounded-md px-2 py-1 text-xs";
  const keys = (k: string) => <span aria-hidden="true" className="ml-auto pl-6 font-mono text-[11px] text-subtle">{k}</span>;
  const go = (label: string, key: string, run: () => void, off = false) => <DropdownMenuItem className={cn(item, "pl-8")} disabled={off} onSelect={run}>{label}{key ? keys(key) : null}</DropdownMenuItem>;
  const toggle = (label: string, pref: "gridVisible" | "snapToGrid" | "labels" | "missing" | "dimInactive", key?: string) => (
    <DropdownMenuCheckboxItem className={item} checked={state[pref]} onCheckedChange={(on) => controller.setPrefs({ [pref]: on })}>{label}{key ? keys(key) : null}</DropdownMenuCheckboxItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label="View" className={cn(toolStyle(false, false, false), "gap-0.5 px-1.5")}>
          <ZoomLevel />
          <ChevronDown className="!size-3" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56 rounded-lg p-1">
        {go("Zoom in", "+", () => controller.zoom(1))}
        {go("Zoom out", "-", () => controller.zoom(-1))}
        {go("Zoom to selection", "Z", () => controller.zoomTo(state.selection), !state.selection.length)}
        {go("Fit board", "F", controller.fit)}
        {go("Fit everything", "Home", controller.fitAll)}
        <DropdownMenuSeparator />
        {toggle("Grid", "gridVisible", "G")}
        {toggle("Snap to the grid", "snapToGrid")}
        {toggle("References and pad names", "labels")}
        {toggle("Missing connections", "missing")}
        {toggle("Dim inactive layers", "dimInactive")}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
