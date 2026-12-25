"use client";

import type { Point } from "@via/types";
import { AlertTriangle } from "lucide-react";
import type { ReactNode } from "react";

import { conflictText, sizeWarning } from "@/lib/studio/clearance";
import type { StudioController } from "@/lib/studio/controller";
import type { TrackEnd } from "@/lib/studio/editor";
import type { TrackState, ViaState } from "@/lib/studio/edits";
import { exactLength, formatLength, parseLength } from "@/lib/studio/grid";
import { KIND, SHAPE } from "@/lib/studio/scene";
import { useAsync } from "@/lib/use-async";

import { useBoard, useLength, useStudio } from "./context";
import { CheckField, SelectField, TextField } from "./fields";
import { byName, Prop, SectionTitle, words } from "./parts";

/** Farther out than any board, larger than any track: typing mistakes. The server draws the same lines. */
const MAX_COORDINATE = 2000;
const [MIN_SIZE, MAX_SIZE] = [0.001, 100];

export const NOT_A_LENGTH = "Type a length, like 0.25 or 10 mil.";
/** What is wrong with a width or diameter that was typed, or null. */
export const sizeProblem = (mm: number | null) => (mm === null ? NOT_A_LENGTH : mm < MIN_SIZE || mm > MAX_SIZE ? `Between ${MIN_SIZE} and ${MAX_SIZE} mm.` : null);
export const positionProblem = (mm: number | null) => (mm === null ? NOT_A_LENGTH : Math.abs(mm) > MAX_COORDINATE ? `Between -${MAX_COORDINATE} and ${MAX_COORDINATE} mm.` : null);

export const netNames = (c: StudioController) => c.scene.nets.map((n) => n.name).sort(byName);

/** What all of them have, or undefined when they differ. */
export function shared<T>(values: readonly T[]): T | undefined {
  return values.every((v) => v === values[0]) ? values[0] : undefined;
}

export const Warning = ({ children }: { children: ReactNode }) => (
  <p role="status" className="flex items-start gap-1.5 px-3 py-1 text-xs text-warning"><AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" /><span>{children}</span></p>
);

/** Tracks and vias, one or many. What is set here goes for all of them. */
export function CopperProperties({ items }: { items: readonly number[] }) {
  const { controller, state, readOnly } = useStudio();
  const { editor, live, scene, board } = controller;
  const { units } = state;
  const len = useLength();
  const names = useBoard(netNames);
  const editable = readOnly === null;
  const of = (kind: number) => items.filter((i) => scene.kind[i] === kind);
  const [trackItems, viaItems] = [of(KIND.track), of(KIND.via)];
  const [tracks, vias] = [trackItems.map((i) => live.track(i)), viaItems.map((i) => live.via(i))];
  const single = items.length === 1 ? items[0]! : null;
  const arcs = trackItems.filter((i) => scene.shape[i] !== SHAPE.capsule).length;
  const locked = items.filter((i) => scene.locked[i]).length;
  const { conflict } = editor;

  /** Sets something on those of them that are different. */
  const set = (which: readonly number[], after: TrackState | ViaState, what: string) => {
    const now = (i: number) => ({ ...(scene.kind[i] === KIND.track ? live.track(i) : live.via(i)) }) as Record<string, unknown>;
    editor.editCopper(which.filter((i) => Object.entries(after).some(([k, v]) => now(i)[k] !== v)), after, what);
  };
  const size = (label: string, values: readonly number[], onSet: (mm: number) => void, check: (mm: number) => string | null = () => null) => {
    const value = shared(values);
    return (
      <TextField
        label={label} unit={units} editable={editable} value={value === undefined ? "" : exactLength(value, units)} placeholder={value === undefined ? "Different" : undefined}
        shown={value === undefined ? "Different" : len(value)}
        check={(t) => sizeProblem(parseLength(t, units)) ?? check(parseLength(t, units)!)} onCommit={(t) => onSet(parseLength(t, units)!)}
      />
    );
  };
  const position = (label: string, axis: "x" | "y", mm: number, free: boolean, onSet: (mm: number) => void) => (
    <TextField
      key={label} label={label} unit={units} editable={editable && free && !locked} value={exactLength(mm, units)} shown={`${formatLength(axis === "y" ? controller.live.yShown(mm) : mm, units)} ${units}`}
      check={(t) => positionProblem(parseLength(t, units))} onCommit={(t) => onSet(parseLength(t, units)!)}
    />
  );
  const net = shared([...tracks, ...vias].map((c) => c.net));
  const layer = shared(tracks.map((t) => t.layer));
  const width = shared(tracks.map((t) => t.width));
  const [diameter, drill] = [shared(vias.map((v) => v.diameter)), shared(vias.map((v) => v.drill))];
  const sizes = sizeWarning(board.info.constraints, { width, diameter, drill }, units);
  const several = tracks.length > 0 && vias.length > 0;
  return (
    // Off while the board is being saved.
    <fieldset disabled={editable && !state.editable} className="contents">
      {conflict ? <Warning>{conflictText(scene, conflict, units)}</Warning> : null}
      {sizes ? <Warning>{sizes}</Warning> : null}
      <dl className="py-1">
        <TextField
          label="Net" value={net ?? ""} shown={net === undefined ? "Different" : net || "No net"} options={names} editable={editable} placeholder={net === undefined ? "Different" : "No net"}
          check={(name) => (!name || names.includes(name) ? null : "There is no net with this name on the board.")} onCommit={(name) => set(items, { net: name }, "net")}
        />
      </dl>
      {editable ? (
        <CheckField label="Locked: can't be moved or deleted" checked={locked === items.length ? true : locked ? null : false} onChange={(on) => set(items, { locked: on }, on ? "locked" : "unlocked")} />
      ) : (
        <dl><Prop label="Locked" value={locked === items.length ? "Yes" : locked ? `${locked} of ${items.length}` : "No"} mono={false} /></dl>
      )}
      {tracks.length ? (
        <>
          {several ? <SectionTitle>Tracks ({tracks.length})</SectionTitle> : null}
          <dl className="py-1">
            <Prop label="Type" value={arcs === tracks.length ? "Arc" : arcs ? `${tracks.length - arcs} straight, ${arcs} arc${arcs === 1 ? "" : "s"}` : "Straight"} mono={false} />
            {editable ? (
              <SelectField label="Layer" value={layer ?? null} options={live.stack.map((l) => [l, l] as const)} onChange={(l) => set(trackItems, { layer: l }, "layer")} />
            ) : (
              <Prop label="Layer" value={layer ?? "Different"} />
            )}
            {size("Width", tracks.map((t) => t.width), (mm) => set(trackItems, { width: mm }, "width"))}
            <Prop label={single === null ? "Length together" : "Length"} value={len(trackItems.reduce((sum, i) => sum + live.trackLength(i), 0))} />
          </dl>
        </>
      ) : null}
      {vias.length ? (
        <>
          {several ? <SectionTitle>Vias ({vias.length})</SectionTitle> : null}
          <dl className="py-1">
            {size("Diameter", vias.map((v) => v.diameter), (mm) => set(viaItems, { diameter: mm }, "diameter"), (mm) => (vias.some((v) => v.drill >= mm) ? "Larger than the drill." : null))}
            {size("Drill", vias.map((v) => v.drill), (mm) => set(viaItems, { drill: mm }, "drill"), (mm) => (vias.some((v) => v.diameter <= mm) ? "Smaller than the diameter." : null))}
            {diameter !== undefined && drill !== undefined ? <Prop label="Annular ring" value={len((diameter - drill) / 2)} /> : null}
            {single !== null ? <ViaLayers index={single} /> : null}
          </dl>
        </>
      ) : null}
      {single !== null ? (
        <>
          <SectionTitle>Placement</SectionTitle>
          <dl className="py-1">
            {vias.map((v) => (["x", "y"] as const).map((axis) => position(axis.toUpperCase(), axis, v[axis], true, (mm) => editor.moveTo(single, { [axis]: mm }))))}
            {tracks.map((t) => (["start", "end"] as const).map((which: TrackEnd) => (["x", "y"] as const).map((axis: keyof Point) => position(`${words(which)} ${axis.toUpperCase()}`, axis, t[which][axis], !arcs, (mm) => editor.moveEnd(single, which, { [axis]: mm })))))}
          </dl>
          {arcs && editable ? <p className="px-3 text-[11px] leading-relaxed text-subtle">Arcs stay where they are: VIA can&apos;t reshape them yet.</p> : null}
          <button type="button" onClick={() => controller.selectChain(single)} className="mx-3 my-1 text-xs text-accent hover:underline">Select all of it, up to its pads</button>
        </>
      ) : null}
    </fieldset>
  );
}

function ViaLayers({ index }: { index: number }) {
  const { controller } = useStudio();
  const { live, scene, board } = controller;
  const through = live.copper.on(index) === live.copper.layers(live.stack);
  const source = scene.source[index]!;
  // The kinds of blind via are only told apart in the file.
  const { data } = useAsync(async () => (through ? null : board.via(source)), [board, through, source]);
  return (
    <>
      <Prop label="Type" value={data ? words(data.via_type) : "Through"} mono={false} />
      <Prop label="Layers" value={scene.layerSets[scene.layers[index]!]!.join(", ")} />
    </>
  );
}
