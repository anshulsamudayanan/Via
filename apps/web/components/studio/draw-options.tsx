"use client";

import { CornerUpLeft, X } from "lucide-react";
import { cn } from "@via/ui";

import type { DrawTool } from "@/lib/studio/drawing";
import { exactLength, parseLength } from "@/lib/studio/grid";

import { netNames, sizeProblem } from "./copper-properties";
import { useBoard, useStudio } from "./context";
import { SmallField } from "./fields";
import { Act, Acts, CornerChoice, LayerChoice, Options, Sized } from "./route-options";

export const DRAW_LABELS: Record<DrawTool, string> = { zone: "Zone", keepout: "Keep-out area", line: "Line", rect: "Rectangle", circle: "Circle", arc: "Arc", polygon: "Polygon", text: "Text" };

const CAN_BE_FILLED = new Set<DrawTool>(["rect", "circle", "polygon"]);
/** They go from corner to corner until they are closed or stopped. */
const TURNS = new Set<DrawTool>(["zone", "keepout", "line", "polygon"]);

/** What the tools for zones, shapes and texts make. Under the toolbar while one of them is on. */
export function DrawOptions() {
  const { controller, state } = useStudio();
  const names = useBoard(netNames);
  const { drawing, live, scene } = controller;
  const { pen, units, editable, placed } = state;
  const { tool } = drawing;
  if (!tool || !editable) return null;
  const { line, textSize } = drawing;
  const number = (text: string) => parseLength(text, units)!;
  const check = (text: string) => sizeProblem(parseLength(text, units));
  const drawn = tool !== "zone" && tool !== "keepout" && tool !== "text";
  const filled = drawn && CAN_BE_FILLED.has(tool);
  return (
    <Options label={`${DRAW_LABELS[tool]} options`}>
      <LayerChoice value={drawing.layer} layers={drawing.layers} />
      {tool === "zone" ? (
        <label className="flex shrink-0 items-center gap-1.5">
          <span className="text-muted">Net</span>
          <select
            value={state.net === null ? "" : scene.nets[state.net]!.name}
            onChange={(e) => controller.highlightNet(e.target.value ? scene.nets.findIndex((n) => n.name === e.target.value) : null)}
            className="h-6 max-w-48 cursor-pointer rounded-[4px] border border-border bg-background px-1 font-mono text-xs"
          >
            <option value="">No net</option>
            {names.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      ) : null}
      {tool === "text" ? (
        <>
          <input
            autoFocus
            aria-label="Text"
            placeholder="Type the text, then click on the board"
            value={pen.text}
            maxLength={2000}
            autoComplete="off"
            onChange={(e) => controller.setPen({ text: e.target.value })}
            onKeyDown={(e) => (e.key === "Enter" || e.key === "Escape") && e.currentTarget.blur()}
            className="h-6 w-72 shrink-0 rounded-[4px] border border-border bg-background px-1.5 text-xs text-foreground placeholder:text-subtle hover:border-border-strong"
          />
          <Sized label="Size" from={textSize.from} typed={pen.size !== null} onReset={() => controller.setPen({ size: null })}>
            <SmallField label="Character size" unit={units} value={exactLength(textSize.height, units)} check={check} onCommit={(t) => controller.setPen({ size: number(t) })} />
          </Sized>
        </>
      ) : null}
      {drawn ? (
        <Sized label="Line width" from={line.from} typed={pen.width !== null} onReset={() => controller.setPen({ width: null })}>
          <SmallField label="Line width" unit={units} value={exactLength(line.width, units)} check={check} onCommit={(t) => controller.setPen({ width: number(t) })} />
        </Sized>
      ) : null}
      {filled ? (
        <label className={cn("flex shrink-0 items-center gap-1.5", !live.can.fill && "text-subtle")} title={live.can.fill ? undefined : "KiCad 5 fills every polygon that isn't on the board outline, and nothing else."}>
          <input type="checkbox" checked={live.can.fill ? pen.filled : tool === "polygon" && drawing.layer !== "Edge.Cuts"} disabled={!live.can.fill} onChange={(e) => controller.setPen({ filled: e.target.checked })} className="accent-[var(--color-accent)]" />
          Filled
        </label>
      ) : null}
      {TURNS.has(tool) ? <CornerChoice /> : null}
      {placed ? (
        <Acts>
          <Act label="Back" keys="Backspace" icon={<CornerUpLeft />} onClick={() => drawing.back()} />
          {TURNS.has(tool) ? <Act label={tool === "line" ? "Finish" : "Close"} onClick={() => drawing.finish()} disabled={placed < (tool === "line" ? 2 : 3)} /> : null}
          <Act label="Cancel" icon={<X />} onClick={() => drawing.cancel()} />
        </Acts>
      ) : null}
    </Options>
  );
}
