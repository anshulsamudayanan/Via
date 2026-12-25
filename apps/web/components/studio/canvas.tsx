"use client";

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, useToast } from "@via/ui";
import { type PointerEvent, useEffect, useMemo, useRef, useState } from "react";

import type { PointerInput, StudioController, StudioState } from "@/lib/studio/controller";
import { formatLength } from "@/lib/studio/grid";
import { KIND } from "@/lib/studio/scene";
import { screenToWorld } from "@/lib/pcb/viewport";
import { useTheme } from "@/lib/use-theme";

import { useFilling, useStudio } from "./context";
import { DRAW_LABELS } from "./draw-options";
import { words } from "./parts";

interface MenuAt {
  x: number;
  y: number;
  found: number[];
}

/** What to call an object in menus and announcements. */
export function describe({ live, scene }: StudioController, i: number): string {
  const label = scene.labels[i]!;
  const own = live.ownAt(i);
  if (own?.kind === "text") return `Text “${label}”`;
  if (own?.kind === "graphic") return `${words(own.now.shape === "rect" ? "rectangle" : own.now.shape)} on ${own.now.layer}`;
  if (own) {
    const { keepout, name, net, layers } = own.now;
    return `${keepout ? "Keep-out area" : "Zone"}${name ? ` ${name}` : ""}${net ? `, ${net}` : keepout ? "" : ", no net"}, on ${layers.length > 2 ? `${layers.length} layers` : layers.join(" and ")}`;
  }
  switch (scene.kind[i]) {
    case KIND.component:
      return label || "Component without a reference";
    case KIND.pad:
      return `Pad ${label}`;
    case KIND.via:
      return label ? `Via, ${label}` : "Via, no net";
    default:
      return `Track on ${scene.layerSets[scene.layers[i]!]![0]}${label ? `, ${label}` : ", no net"}`;
  }
}

/** For screen readers: what is being drawn, and at first how. */
function routeText({ net, via, clicks }: NonNullable<StudioState["route"]>, layer: string | null): string {
  const what = `Routing ${net ?? "a track without a net"} on ${layer}${via ? `, a via to ${via} next` : ""}.`;
  return clicks ? `${what} ${clicks} ${clicks === 1 ? "corner" : "corners"} placed` : `${what} Move the end with the pointer or the arrow keys. Enter places a corner, twice at one place it finishes. V for a via, Escape to stop`;
}

/** The same for a shape or a text. */
function drawText({ drawing: { tool, layer } }: StudioController, { placed, pen }: StudioState): string {
  const what = tool === "text" ? `Placing the text ${pen.text.trim() || "that you type"} on ${layer}.` : `Drawing: ${DRAW_LABELS[tool!].toLowerCase()} on ${layer}.`;
  if (placed) return `${what} ${placed} ${placed === 1 ? "corner" : "corners"} placed`;
  return `${what} Move with the pointer or the arrow keys, Enter places ${tool === "text" ? "it" : "a corner"}, Escape to stop`;
}

export function StudioCanvas({ designName }: { designName: string }) {
  const { controller, state } = useStudio();
  const theme = useTheme();
  const wrap = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const picked = useRef<HTMLCanvasElement>(null);
  const over = useRef<HTMLCanvasElement>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);

  useEffect(() => {
    const el = wrap.current!;
    const detach = controller.attach(base.current!, picked.current!, over.current!);
    const resize = () => {
      const { left, top } = el.getBoundingClientRect();
      controller.resize(el.clientWidth, el.clientHeight, window.devicePixelRatio || 1, left, top);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    // Labels drawn before the web font arrived would otherwise keep the fallback font until the next redraw.
    void document.fonts?.ready.then(controller.redraw);
    // Not passive, so the page (or the browser's own pinch zoom) doesn't act on it too.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      controller.wheel(e.clientX - r.left, e.clientY - r.top, e.deltaY * (e.ctrlKey ? 5 : 1), e.deltaMode === 1);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      el.removeEventListener("wheel", onWheel);
      detach();
    };
  }, [controller]);
  useEffect(() => controller.setTheme(theme), [controller, theme]);
  // Follows the pointer, so it doesn't go through React.
  useEffect(() => {
    const show = () => {
      if (wrap.current) wrap.current.style.cursor = controller.mouse;
    };
    show();
    const off = [controller.subscribe(show), controller.subscribeView(show)];
    return () => off.forEach((f) => f());
  }, [controller]);

  const carrying = state.carrying !== null;
  const { tool } = controller.drawing;
  const drawing = state.route !== null || state.placed > 0 ? "begun" : tool === "text" ? null : tool; // the text has to be typed first
  // Enter and Escape are for what is being carried or drawn now, not for the button that was pressed before.
  useEffect(() => {
    if (carrying || drawing) wrap.current?.focus({ preventScroll: true });
  }, [carrying, drawing]);

  const input = (e: PointerEvent): PointerInput => {
    const r = wrap.current!.getBoundingClientRect();
    return { id: e.pointerId, x: e.clientX - r.left, y: e.clientY - r.top, button: e.button, additive: e.shiftKey || e.ctrlKey || e.metaKey, touch: e.pointerType === "touch", free: e.ctrlKey || e.metaKey };
  };

  const { selection } = state;
  const announced = carrying ? `${state.carrying}. Move with the pointer or the arrow keys, Enter to put down, Escape to put back` : state.route ? routeText(state.route, state.activeLayer) : tool ? drawText(controller, state) : selection.length === 1 ? `Selected ${describe(controller, selection[0]!)}` : selection.length ? `${selection.length} objects selected` : "Nothing selected";
  return (
    <div className="relative h-full w-full">
      <div
        ref={wrap}
        tabIndex={0}
        role="application"
        aria-label={`Board canvas for ${designName}. Press ? for keyboard and mouse help.`}
        className="absolute inset-0 touch-none overflow-hidden select-none focus-visible:outline-offset-[-2px]"
        onPointerDown={(e) => {
          if (e.button === 2) return; // The object menu; see onContextMenu.
          if (e.button === 1) e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          controller.pointerDown(input(e));
        }}
        onPointerMove={(e) => controller.pointerMove(input(e))}
        onPointerUp={(e) => controller.pointerUp(input(e))}
        onPointerCancel={() => controller.pointerCancel()}
        onPointerLeave={() => controller.pointerLeave()}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!controller.opensMenu()) return;
          controller.pointerCancel();
          const r = wrap.current!.getBoundingClientRect();
          const [x, y] = [e.clientX - r.left, e.clientY - r.top];
          const found = controller.at(x, y);
          // Right-clicking something new selects it; right-clicking part of the selection keeps the selection.
          if (found.length && !found.some((i) => controller.state.selection.includes(i))) controller.select([found[0]!]);
          setMenu({ x, y, found });
        }}
      >
        <canvas ref={base} className="absolute inset-0 h-full w-full" />
        <canvas ref={picked} className="absolute inset-0 h-full w-full" />
        <canvas ref={over} className="absolute inset-0 h-full w-full" />
        <span className="sr-only" aria-live="polite">{announced}</span>
      </div>
      {/* Beside the canvas, not inside it: React would also send the menu's pointer events to the canvas. */}
      {menu ? <CanvasMenu key={`${menu.x},${menu.y}`} at={menu} onClose={() => setMenu(null)} focusCanvas={() => wrap.current?.focus({ preventScroll: true })} /> : null}
    </div>
  );
}

const item = "rounded-md px-2 py-1 text-xs";
const Keys = ({ children }: { children: string }) => <span aria-hidden="true" className="ml-auto pl-6 font-mono text-[11px] text-subtle">{children}</span>;

function CanvasMenu({ at, onClose, focusCanvas }: { at: MenuAt; onClose: () => void; focusCanvas: () => void }) {
  const leftByClick = useRef(false);
  const { controller, state, sync } = useStudio();
  const { push } = useToast();
  const { scene, editor } = controller;
  const { selection } = state;
  const { filling, why } = useFilling();
  const items = state.editable ? editor.selected() : [];
  const locked = items.length > 0 && items.every((i) => scene.locked[i]);
  const single = selection.length === 1 ? selection[0]! : null;
  const isCopper = single !== null && (scene.kind[single] === KIND.track || scene.kind[single] === KIND.via);
  const net = controller.selectedNet();
  const parent = single !== null && scene.kind[single] === KIND.pad ? scene.parent[single]! : null;
  const others = at.found.filter((i) => !selection.includes(i)).slice(0, 6);
  const layer = single !== null && scene.kind[single] !== KIND.component ? scene.layerSets[scene.layers[single]!]! : [];
  const own = single === null ? null : controller.live.ownAt(single);
  const name = own?.kind === "text" ? own.now.text : single !== null && own?.kind !== "graphic" ? scene.labels[single] : null;
  const spot = useMemo(() => {
    const [x, y] = screenToWorld(controller.viewport!, at.x, at.y);
    const edge = own ? editor.cornerSpot(single!, { x, y }) : null;
    const corner = controller.handleAt(at.x, at.y);
    return {
      add: edge && Math.hypot(edge.at.x - x, edge.at.y - y) <= 2 * controller.tolerance && !(corner && typeof corner.grip !== "string" && corner.grip.what === "corner") ? edge : null,
      remove: corner && typeof corner.grip !== "string" && corner.grip.what === "corner" ? editor.withoutCorner(corner.i, corner.grip) : null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- where the menu was opened, not where the board is by now
  }, []);

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      push({ title: `Copied ${text}`, tone: "success" });
    } catch {
      push({ title: "The browser didn't allow copying", tone: "error" });
    }
  };
  const position = () => {
    const [x, y] = screenToWorld(controller.viewport!, at.x, at.y);
    const [sx, sy] = controller.snapped(x, y);
    return `${formatLength(sx, state.units)}, ${formatLength(controller.live.yShown(sy), state.units)}`;
  };

  return (
    <DropdownMenu open onOpenChange={(open) => !open && onClose()} modal={false}>
      <DropdownMenuTrigger asChild>
        <span aria-hidden="true" className="pointer-events-none absolute size-0" style={{ left: at.x, top: at.y }} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        sideOffset={2}
        className="max-w-80 min-w-52 rounded-lg p-1"
        onInteractOutside={() => {
          leftByClick.current = true;
        }}
        onCloseAutoFocus={(e) => {
          // Back to the canvas, unless the person clicked somewhere else.
          e.preventDefault();
          if (!leftByClick.current) focusCanvas();
        }}
      >
        <DropdownMenuLabel className="truncate px-2 py-1">
          {single !== null ? describe(controller, single) : selection.length ? `${selection.length} objects` : "Board"}
        </DropdownMenuLabel>
        {state.editable && single !== null && (isCopper || (scene.kind[single] === KIND.pad && controller.live.copper.on(single))) ? (
          <DropdownMenuItem
            className={item}
            onSelect={() => {
              controller.setTool("route");
              controller.routing.beginHere();
            }}
          >
            Route from here<Keys>X</Keys>
          </DropdownMenuItem>
        ) : null}
        {isCopper ? <DropdownMenuItem className={item} onSelect={() => controller.selectChain(single!)}>Select all of it, up to its pads<Keys>T</Keys></DropdownMenuItem> : null}
        {isCopper ? <DropdownMenuSeparator /> : null}
        {spot.add ? <DropdownMenuItem className={item} onSelect={() => editor.addCorner(single!, spot.add!)}>Add a corner here</DropdownMenuItem> : null}
        {spot.remove ? <DropdownMenuItem className={item} onSelect={spot.remove}>Remove this corner</DropdownMenuItem> : null}
        {own?.kind === "zone" && !own.now.keepout && state.editable && !filling && !why ? <DropdownMenuItem className={item} onSelect={() => void sync?.fill()}>Fill all zones<Keys>B</Keys></DropdownMenuItem> : null}
        {items.length ? (
          <>
            {locked ? null : (
              <>
                <DropdownMenuItem className={item} onSelect={() => editor.pickUp()}>Move<Keys>M</Keys></DropdownMenuItem>
                <DropdownMenuItem className={item} onSelect={() => editor.rotate(90)}>Rotate<Keys>R</Keys></DropdownMenuItem>
                <DropdownMenuItem className={item} onSelect={() => editor.flip()}>Flip to the other side<Keys>Shift+F</Keys></DropdownMenuItem>
              </>
            )}
            {items.some((i) => scene.kind[i] === KIND.component || controller.live.ownAt(i)) ? <DropdownMenuItem className={item} onSelect={() => editor.duplicate()}>Duplicate<Keys>Ctrl+D</Keys></DropdownMenuItem> : null}
            {items.some(editor.canLock) ? <DropdownMenuItem className={item} onSelect={() => editor.lock(!locked)}>{locked ? "Unlock" : "Lock"}</DropdownMenuItem> : null}
            {locked ? null : <DropdownMenuItem className={item} onSelect={() => editor.remove()}>Delete<Keys>Del</Keys></DropdownMenuItem>}
            <DropdownMenuSeparator />
          </>
        ) : null}
        {parent !== null ? <DropdownMenuItem className={item} onSelect={() => controller.reveal([parent], true)}>Select component {scene.labels[parent]}</DropdownMenuItem> : null}
        {net !== null ? (
          <>
            <DropdownMenuItem className={item} onSelect={() => controller.highlightNet(state.net === net ? null : net)}>{state.net === net ? "Stop highlighting the net" : "Highlight net"}</DropdownMenuItem>
            <DropdownMenuItem className={item} onSelect={() => controller.selectNet(net)}>Select everything on the net</DropdownMenuItem>
          </>
        ) : null}
        {selection.length ? <DropdownMenuItem className={item} onSelect={() => controller.zoomTo(selection)}>Zoom to selection</DropdownMenuItem> : null}
        {name ? <DropdownMenuItem className={item} onSelect={() => void copy(name)}>Copy {scene.kind[single!] === KIND.component ? "reference" : own?.kind === "text" ? "text" : "name"}</DropdownMenuItem> : null}
        <DropdownMenuItem className={item} onSelect={() => void copy(position())}>Copy position</DropdownMenuItem>
        {layer.length === 1 ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className={item} onSelect={() => controller.setActiveLayer(layer[0]!)}>Make {layer[0]} active</DropdownMenuItem>
            <DropdownMenuItem className={item} onSelect={() => controller.toggleLayer(layer[0]!)}>Hide {layer[0]}</DropdownMenuItem>
          </>
        ) : null}
        {others.length ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="px-2 py-1">Also here</DropdownMenuLabel>
            {others.map((i) => (
              <DropdownMenuItem key={i} className={item} onSelect={() => controller.select([i])}><span className="truncate">{describe(controller, i)}</span></DropdownMenuItem>
            ))}
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem className={item} onSelect={controller.fit}>Fit board</DropdownMenuItem>
        <DropdownMenuItem className={item} onSelect={controller.fitAll}>Fit everything</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
