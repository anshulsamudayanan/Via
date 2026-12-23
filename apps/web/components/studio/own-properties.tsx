"use client";

/** What can be set on zones, drawings and texts of the board: on one of them, or on several of a kind at once. */

import type { ReactNode } from "react";

import { circleThrough } from "@/lib/pcb/geometry";
import { type Corner, EDGE, type GraphicNow, type GraphicState, KICAD5_NO_PLACE, type Ring, ringArea, RULES, type TextNow, type TextState, type ZoneNow, type ZoneState } from "@/lib/studio/board-objects";
import { angle, round6 } from "@/lib/studio/component-state";
import { exactLength, formatArea, parseAngle, parseLength } from "@/lib/studio/grid";
import { RULES_USED } from "@/lib/studio/messages";
import { gripsOf } from "@/lib/studio/reshape";
import { KIND } from "@/lib/studio/scene";

import { NOT_A_LENGTH, netNames, positionProblem, shared, sizeProblem, Warning } from "./copper-properties";
import { useBoard, useFilling, useLength, useStudio } from "./context";
import { CheckField, LengthField, LinesField, SelectField, SmallField, TextField } from "./fields";
import { Prop, SectionTitle } from "./parts";

const PADS = [["thermal", "Thermal spokes"], ["solid", "Solid"], ["thru_hole_only", "Spokes on plated holes, others solid"], ["none", "Not connected"]] as const;
const ISLANDS = [["always", "Remove"], ["never", "Keep"], ["below_area", "Remove small ones"]] as const;
const SMOOTHING = [["none", "None"], ["chamfer", "Chamfer"], ["fillet", "Fillet"]] as const;
const RULE_LABELS: Record<(typeof RULES)[number], string> = { tracks: "Tracks", vias: "Vias", pads: "Pads", copper_pour: "Copper of zones", footprints: "Footprints" };
const SHAPES: Record<GraphicNow["shape"], string> = { line: "Line", arc: "Arc", circle: "Circle", rect: "Rectangle", polygon: "Polygon" };
const SIDES = { align: [["left", "Left"], ["center", "Centre"], ["right", "Right"]], valign: [["top", "Top"], ["center", "Middle"], ["bottom", "Bottom"]] } as const;

/** What the server takes: `states.py` in via_opt. */
const [MAX_LENGTH, MIN_THICKNESS, MAX_PRIORITY, MAX_AREA] = [100, 0.025, 10_000, 1_000_000];
/** KiCad's own, for a zone that hasn't had one: islands smaller than this go. In mm². */
const ISLAND_AREA = 10;
const MAX_LISTED = 200;

const lengthProblem = (mm: number | null) => (mm === null ? NOT_A_LENGTH : mm < 0 || mm > MAX_LENGTH ? `Between 0 and ${MAX_LENGTH} mm.` : null);
/** True and false when all are one or the other. */
const each = (flags: readonly boolean[]) => (flags.every(Boolean) ? true : flags.some(Boolean) ? null : false);

/** The objects, what they have in common, and how to set something on all of them. */
function useObjects<T extends ZoneNow | GraphicNow | TextNow, S extends ZoneState | GraphicState | TextState>(items: readonly number[]) {
  const { controller, state, readOnly } = useStudio();
  const { editor, live, scene } = controller;
  const all = items.map((i) => live.ownAt(i)!.now as unknown as T);
  return {
    editor, live, all,
    units: state.units,
    editable: readOnly === null,
    single: items.length === 1 ? items[0]! : null,
    /** Can be moved. */
    free: readOnly === null && !items.some((i) => scene.locked[i]),
    has: <K extends keyof T>(key: K): T[K] | undefined => shared(all.map((o) => o[key])),
    set: (after: S | ((now: T) => S), what: string) => editor.editOwn<T>(items, after, what),
  };
}

/** Zones, drawings or texts: `items` are all of one kind. */
export function OwnProperties({ items }: { items: readonly number[] }) {
  const { controller, state, readOnly } = useStudio();
  const kind = controller.scene.kind[items[0]!];
  return (
    // Off while the board is being saved.
    <fieldset disabled={readOnly === null && !state.editable} className="contents">
      {kind === KIND.zone ? <ZoneProperties items={items} /> : kind === KIND.graphic ? <GraphicProperties items={items} /> : <TextProperties items={items} />}
      <Locked items={items} />
    </fieldset>
  );
}

function Locked({ items }: { items: readonly number[] }) {
  const { controller: { editor, scene, live }, readOnly } = useStudio();
  const locked = each(items.map((i) => Boolean(scene.locked[i])));
  if (readOnly !== null) return <dl><Prop label="Locked" value={locked === null ? "Some of them" : locked ? "Yes" : "No"} mono={false} /></dl>;
  const cant = items.every(editor.canLock) ? undefined : live.can.zones ? "Files from before KiCad 7 have no place for locked texts." : KICAD5_NO_PLACE;
  return <CheckField label="Locked: can't be moved or deleted" checked={locked} cant={cant} onChange={(on) => editor.editOwn(items, { locked: on }, on ? "locked" : "unlocked")} />;
}

// ------------------------------------------------------------------ zones

function ZoneProperties({ items }: { items: readonly number[] }) {
  const { live, all, units, editable, single, has, set } = useObjects<ZoneNow, ZoneState>(items);
  const names = useBoard(netNames);
  const isCopper = (l: string) => live.kindOf(l) === "copper";
  const onCopper = all.every((z) => z.layers.every(isCopper));
  const keepouts = each(all.map((z) => z.keepout !== null));
  const net = has("net");
  const zone = single === null ? null : live.zone(single);
  return (
    <>
      <dl className="py-1">
        <Prop label="Type" value={keepouts === null ? "Different" : keepouts ? "Keep-out area" : onCopper ? "Copper zone" : "Zone"} mono={false} />
        <TextField
          label="Name" value={has("name") ?? ""} shown={has("name") ?? "Different"} placeholder={has("name") === undefined ? "Different" : "None"} editable={editable && live.can.zones} mono={false}
          check={(t) => (t.length > 2000 ? "A name can have up to 2000 characters." : null)} onCommit={(name) => set({ name }, "name")}
        />
        {onCopper && keepouts === false ? (
          <TextField
            label="Net" value={net ?? ""} shown={net === undefined ? "Different" : net || "No net"} options={names} editable={editable} placeholder={net === undefined ? "Different" : "No net"}
            check={(name) => (!name || names.includes(name) ? null : "There is no net with this name on the board.")} onCommit={(name) => set({ net: name }, "net")}
          />
        ) : null}
      </dl>
      <ZoneLayers items={items} />
      {keepouts ? (
        <>
          <SectionTitle>Keeps out</SectionTitle>
          <div className="py-1">
            {RULES.map((r) => (
              <CheckField
                key={r} label={RULE_LABELS[r]} checked={each(all.map((z) => !z.keepout![r]))} onChange={(on) => set((z) => ({ keepout: { ...z.keepout!, [r]: !on } }), "what it keeps out")}
                cant={!editable ? "" : !live.can.zones && (r === "pads" || r === "footprints") ? KICAD5_NO_PLACE : undefined}
              />
            ))}
          </div>
        </>
      ) : null}
      {keepouts === false && onCopper ? <CopperOfZone items={items} /> : null}
      {zone ? (
        <>
          <SectionTitle>Outline</SectionTitle>
          <dl className="py-1">
            <Prop label="Area" value={formatArea(ringArea(zone.outline) - zone.holes.reduce((sum, h) => sum + ringArea(h), 0), units)} />
            {zone.holes.length ? <Prop label="Cut-outs" value={zone.holes.length} /> : null}
          </dl>
          <Corners index={single!} points={zone.outline} />
        </>
      ) : null}
    </>
  );
}

function ZoneLayers({ items }: { items: readonly number[] }) {
  const { live, all, editable, set } = useObjects<ZoneNow, ZoneState>(items);
  const onCopper = all.every((z) => z.layers.every((l) => live.kindOf(l) === "copper"));
  const layers = shared(all.map((z) => z.layers.join(", ")));
  // KiCad 5 has one copper zone per layer. Zones on other layers aren't copper; VIA only moves them from one to another.
  if (editable && onCopper && (live.can.zones || all.every((z) => z.keepout))) {
    return (
      <>
        <SectionTitle>Layers</SectionTitle>
        <div className="py-1">
          {live.stack.map((l) => (
            <CheckField
              key={l} label={l} checked={each(all.map((z) => z.layers.includes(l)))} cant={all.some((z) => z.layers.length === 1 && z.layers[0] === l) ? "It has to be on one layer at least." : undefined}
              onChange={(on) => set((z) => ({ layers: live.stack.filter((k) => (k === l ? on : z.layers.includes(k))) }), "layers")}
            />
          ))}
        </div>
      </>
    );
  }
  return (
    <dl className="pb-1">
      {editable && all.every((z) => z.layers.length === 1) ? (
        <SelectField label="Layer" value={layers ?? null} options={(onCopper ? live.stack : live.layers.filter((l) => l.kind !== "copper").map((l) => l.name)).map((l) => [l, l] as const)} onChange={(l) => set({ layers: [l] }, "layer")} />
      ) : (
        <Prop label="Layers" value={layers ?? "Different"} />
      )}
    </dl>
  );
}

/** How KiCad fills a zone. */
function CopperOfZone({ items }: { items: readonly number[] }) {
  const { live, all, editable, has, set } = useObjects<ZoneNow, ZoneState>(items);
  const spokes = (z: Pick<ZoneNow, "pad_connection">) => z.pad_connection === "thermal" || z.pad_connection === "thru_hole_only";
  const smoothing = has("smoothing");
  const islands = has("islands");
  const length = (label: string, key: "clearance" | "min_thickness" | "thermal_gap" | "thermal_bridge" | "smoothing_radius", check: (mm: number) => string | null = () => null) => (
    <LengthField label={label} value={has(key)} editable={editable} check={(mm) => lengthProblem(mm) ?? check(mm!)} onSet={(mm) => set({ [key]: mm }, label.toLowerCase())} />
  );
  const select = <K extends "pad_connection" | "islands" | "smoothing">(label: string, key: K, options: readonly (readonly [NonNullable<ZoneNow[K]>, string])[], after: (value: NonNullable<ZoneNow[K]>, z: ZoneNow) => ZoneState) => {
    const value = has(key);
    if (!editable) return <Prop label={label} value={value === undefined ? "Different" : (options.find(([v]) => v === value)?.[1] ?? "Not set")} mono={false} />;
    return <SelectField label={label} value={(value ?? null) as NonNullable<ZoneNow[K]> | null} options={options} onChange={(v) => set((z) => after(v, z), label.toLowerCase())} />;
  };
  return (
    <>
      <SectionTitle>Copper</SectionTitle>
      <CopperState items={items} />
      <dl className="py-1">
        <TextField
          label="Priority" value={String(has("priority") ?? "")} shown={String(has("priority") ?? "Different")} placeholder="Different" editable={editable}
          check={(t) => (/^\d+$/.test(t) && Number(t) <= MAX_PRIORITY ? null : `A whole number up to ${MAX_PRIORITY}. The zone with the higher one is filled first.`)} onCommit={(t) => set({ priority: Number(t) }, "priority")}
        />
        {length("Clearance", "clearance")}
        {length("Min. width", "min_thickness", (mm) => (mm < MIN_THICKNESS ? `At least ${MIN_THICKNESS} mm.` : all.some((z) => spokes(z) && z.thermal_bridge !== null && z.thermal_bridge < mm) ? "Not wider than the spokes." : null))}
        {select("Pads", "pad_connection", PADS, (v, z) => ({ pad_connection: v, ...(spokes({ pad_connection: v }) && (z.thermal_bridge ?? 0) < (z.min_thickness ?? 0) ? { thermal_bridge: z.min_thickness } : {}) }))}
        {all.some(spokes) ? length("Gap at pads", "thermal_gap") : null}
        {all.some(spokes) ? length("Spoke width", "thermal_bridge", (mm) => (all.some((z) => spokes(z) && mm < (z.min_thickness ?? 0)) ? "Not narrower than the zone's minimum width." : null)) : null}
        {live.can.zones ? select("Islands", "islands", ISLANDS, (v, z) => ({ islands: v, ...(v === "below_area" && !z.island_area ? { island_area: ISLAND_AREA } : {}) })) : null}
        {islands === "below_area" ? (
          <TextField
            label="Smaller than" unit="mm²" value={String(has("island_area") ?? "")} shown={has("island_area") === undefined ? "Different" : `${has("island_area")} mm²`} placeholder="Different" editable={editable}
            check={(t) => (/^\d+([.,]\d*)?$/.test(t) && Number(t.replace(",", ".")) <= MAX_AREA ? null : `An area between 0 and ${MAX_AREA} mm².`)} onCommit={(t) => set({ island_area: Number(t.replace(",", ".")) }, "island area")}
          />
        ) : null}
        {select("Smoothing", "smoothing", SMOOTHING, (v) => ({ smoothing: v }))}
        {smoothing === "chamfer" || smoothing === "fillet" ? length("Radius", "smoothing_radius") : null}
        {all.some((z) => (z as ReturnType<typeof live.zone>).hatched) ? <Prop label="Pattern" value="Hatched, as in the file" mono={false} /> : null}
      </dl>
    </>
  );
}

/** Whose copper the zones show, and the way to have KiCad fill them. */
function CopperState({ items }: { items: readonly number[] }) {
  const { controller, sync, state, readOnly } = useStudio();
  const { by, outdated, unfilled, filling, why } = useFilling();
  const without = items.filter((i) => unfilled.includes(i)).length;
  const text = without ? `Not filled${items.length > 1 && without < items.length ? `: ${without} of them` : ""}. KiCad makes the copper.`
    : items.some((i) => controller.live.leftEmpty.has(i)) ? "KiCad filled it, and no copper was left. Either nothing of its net is in it, or it is too narrow."
    : outdated ? "Filled before the last edits: the copper around them may be different now."
    : by ? `Filled by KiCad ${by.kicad_version}, ${RULES_USED[by.rules]}.` : "Filled as in the file.";
  return (
    <p className="flex items-baseline gap-3 px-3 pt-1.5 text-[11px] leading-relaxed text-subtle">
      <span className="min-w-0 flex-1">{text}</span>
      {readOnly !== null ? null : why ? null : <button type="button" disabled={!state.editable || filling} onClick={() => void sync?.fill()} className="shrink-0 text-xs text-accent hover:underline disabled:text-subtle">{filling ? "Filling" : "Fill all zones"}</button>}
    </p>
  );
}

// ------------------------------------------------------------------ drawings

function GraphicProperties({ items }: { items: readonly number[] }) {
  const { live, all, editable, single, has, set } = useObjects<GraphicNow, GraphicState>(items);
  const names = useBoard(netNames);
  const isCopper = (l: string) => live.kindOf(l) === "copper";
  const net = has("net");
  const layer = has("layer");
  const filled = each(all.map((g) => g.filled));
  const closed = all.every((g) => g.shape !== "line" && g.shape !== "arc");
  const cant = !live.can.fill ? "KiCad 5 fills every polygon that isn't on the board outline, and nothing else." : all.some((g) => g.filled && !g.width) ? "Give it a line width first." : undefined;
  return (
    <>
      <dl className="py-1">
        <Prop label="Shape" value={has("shape") ? SHAPES[has("shape")!] : "Different"} mono={false} />
        {editable ? (
          // A net is for copper only, so it goes when the drawing leaves it.
          <SelectField label="Layer" value={layer ?? null} options={live.layers.map((l) => [l.name, l.name] as const)} onChange={(l) => set((g) => ({ layer: l, ...(g.net && !isCopper(l) ? { net: "" } : {}) }), "layer")} />
        ) : (
          <Prop label="Layer" value={layer ?? "Different"} />
        )}
        <LengthField label="Line width" value={has("width")} editable={editable} check={(mm) => (filled ? lengthProblem(mm) : sizeProblem(mm))} onSet={(width) => set({ width }, "line width")} />
        {live.can.nets && all.every((g) => isCopper(g.layer)) ? (
          <TextField
            label="Net" value={net ?? ""} shown={net === undefined ? "Different" : net || "No net"} options={names} editable={editable} placeholder={net === undefined ? "Different" : "No net"}
            check={(name) => (!name || names.includes(name) ? null : "There is no net with this name on the board.")} onCommit={(name) => set({ net: name }, "net")}
          />
        ) : null}
        {closed && !editable ? <Prop label="Filled" value={filled === null ? "Different" : filled ? "Yes" : "No"} mono={false} /> : null}
      </dl>
      {closed && editable ? <CheckField label="Filled" checked={filled} cant={cant} onChange={(on) => set({ filled: on }, on ? "filled" : "not filled")} /> : null}
      {single === null ? null : <Shape index={single} />}
    </>
  );
}

/** Where a drawing is and how large, by the measures of its shape. */
function Shape({ index }: { index: number }) {
  const { editor, live, units, free, set } = useObjects<GraphicNow, GraphicState>([index]);
  const len = useLength();
  const g = live.graphic(index);
  const [a, b, c] = g.points as [Corner, Corner, Corner];
  const can = free && !g.rounded;
  const at = (label: string, mm: number, onSet: (mm: number) => void) => <LengthField key={label} label={label} value={mm} editable={can} check={positionProblem} onSet={onSet} />;
  const size = (label: string, mm: number, onSet: (mm: number) => void) => <LengthField key={label} label={label} value={mm} editable={can} check={sizeProblem} onSet={onSet} />;
  const corner = (name: string, k: number) => [at(`${name} X`, g.points[k]![0], (x) => editor.moveCorner(index, k, { x })), at(`${name} Y`, g.points[k]![1], (y) => editor.moveCorner(index, k, { y }))];
  const reshape = (points: Ring) => set({ points: points.map(([x, y]) => [round6(x), round6(y)] as const) }, "size and place");
  const rows = (): ReactNode => {
    switch (g.shape) {
      case "line":
        return [...corner("Start", 0), ...corner("End", 1), <Prop key="length" label="Length" value={len(Math.hypot(b[0] - a[0], b[1] - a[1]))} />];
      case "arc":
        return [...corner("Start", 0), ...corner("Through", 1), ...corner("End", 2), <Prop key="radius" label="Radius" value={len(circleThrough(a, b, c)?.r)} />];
      case "circle": {
        const r = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const move = (x: number, y: number) => reshape([[x, y], [b[0] + x - a[0], b[1] + y - a[1]]]);
        return [at("Centre X", a[0], (x) => move(x, a[1])), at("Centre Y", a[1], (y) => move(a[0], y)), size("Diameter", round6(2 * r), (d) => reshape([a, [a[0] + ((b[0] - a[0]) * d) / (2 * r), a[1] + ((b[1] - a[1]) * d) / (2 * r)]]))];
      }
      case "rect": {
        const [x, y, w, h] = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
        const box = (x: number, y: number, w: number, h: number) => reshape([[x, y], [x + w, y + h]]);
        return [at("Left", x, (v) => box(v, y, w, h)), at("Top", y, (v) => box(x, v, w, h)), size("Width", round6(w), (v) => box(x, y, v, h)), size("Height", round6(h), (v) => box(x, y, w, v))];
      }
      default:
        return <Prop label="Area" value={formatArea(ringArea(g.points), units)} />;
    }
  };
  return (
    <>
      <SectionTitle>Placement</SectionTitle>
      <dl className="py-1">{rows()}</dl>
      {g.shape === "polygon" ? <Corners index={index} points={g.points} /> : null}
    </>
  );
}

/** The corners of a zone or polygon, to be typed. */
function Corners({ index, points }: { index: number; points: Ring }) {
  const { editor, live, units, free } = useObjects<ZoneNow | GraphicNow, never>([index]);
  const own = live.ownAt(index)!;
  const grips = gripsOf(own).filter((g) => g.what === "corner" && !g.ring);
  if (own.kind !== "text" && own.now.rounded) return <p className="px-3 text-[11px] leading-relaxed text-subtle">Its edges are rounded. VIA can move it, but not turn or reshape it yet.</p>;
  if (!free || !grips.length || grips.length > MAX_LISTED) return <dl><Prop label="Corners" value={points.length} /></dl>;
  const check = (t: string) => positionProblem(parseLength(t, units));
  const field = (k: number, axis: "x" | "y", mm: number) => (
    <SmallField label={`Corner ${k + 1} ${axis.toUpperCase()}`} unit={units} value={exactLength(mm, units)} check={check} onCommit={(t) => editor.moveCorner(index, k, { [axis]: parseLength(t, units)! })} />
  );
  return (
    <details className="px-3 text-xs">
      <summary className="min-h-6 cursor-pointer text-muted">{points.length} corners</summary>
      <ol aria-label="Corners" className="space-y-0.5 py-0.5">
        {grips.map(({ k, at }) => <li key={k} className="flex items-center gap-1.5"><span className="w-6 shrink-0 text-right font-mono text-subtle tabular-nums">{k + 1}</span>{field(k, "x", at.x)}{field(k, "y", at.y)}</li>)}
      </ol>
    </details>
  );
}

// ------------------------------------------------------------------ texts

function TextProperties({ items }: { items: readonly number[] }) {
  const { live, all, editable, free, single, has, set } = useObjects<TextNow, TextState>(items);
  const text = has("text");
  const layer = has("layer");
  const flags = [["Bold", "bold"], ["Italic", "italic"], ["Mirrored", "mirrored"]] as const;
  const wrongWay = all.some((t) => {
    const side = live.layers.find((l) => l.name === t.layer)?.side;
    return t.mirrored ? side === "top" : side === "bottom";
  });
  const size = (label: string, key: "width" | "height" | "thickness") => <LengthField label={label} value={has(key)} editable={editable} check={sizeProblem} onSet={(mm) => set({ [key]: mm }, label.toLowerCase())} />;
  const place = (label: string, key: "x" | "y") => <LengthField label={label} value={has(key)} editable={free} check={positionProblem} onSet={(mm) => set({ [key]: mm }, "place")} />;
  const rotation = has("rotation");
  const font = single === null ? null : live.text(single).font;
  return (
    <>
      {wrongWay ? <Warning>It reads mirrored when you look at its side of the board.</Warning> : null}
      <dl className="py-1">
        <LinesField
          label="Text" value={text ?? ""} placeholder={text === undefined ? "Different" : undefined} editable={editable}
          check={(t) => (!t.trim() ? "A text can't be empty. Delete it instead." : t.length > 2000 ? "A text can have up to 2000 characters." : null)} onCommit={(t) => set({ text: t }, "text")}
        />
        {editable ? (
          <SelectField label="Layer" value={layer ?? null} options={live.layers.filter((l) => l.name !== EDGE).map((l) => [l.name, l.name] as const)} onChange={(l) => set({ layer: l }, "layer")} />
        ) : (
          <Prop label="Layer" value={layer ?? "Different"} />
        )}
        {size("Width", "width")}
        {size("Height", "height")}
        {size("Line width", "thickness")}
        {font ? <Prop label="Font" value={font} mono={false} /> : null}
        {editable ? null : <Prop label="Style" value={flags.filter(([, key]) => all.every((t) => t[key])).map(([l]) => l).join(", ") || "Plain"} mono={false} />}
      </dl>
      {editable ? flags.map(([label, key]) => <CheckField key={key} label={label} checked={each(all.map((t) => t[key]))} onChange={(on) => set({ [key]: on }, label.toLowerCase())} />) : null}
      <SectionTitle>Placement</SectionTitle>
      <dl className="py-1">
        {place("X", "x")}
        {place("Y", "y")}
        <TextField
          label="Rotation" unit="°" value={rotation === undefined ? "" : String(Number(rotation.toFixed(6)))} shown={rotation === undefined ? "Different" : `${Number(rotation.toFixed(3))}°`} placeholder="Different" editable={free}
          check={(t) => (Math.abs(parseAngle(t) ?? Infinity) > 360 ? "Type an angle between -360 and 360." : null)} onCommit={(t) => set({ rotation: angle(parseAngle(t)!) }, "rotation")}
        />
        {(["align", "valign"] as const).map((key) => {
          const label = key === "align" ? "Across" : "Upwards";
          const value = has(key);
          if (!free) return <Prop key={key} label={label} value={value ? SIDES[key].find(([v]) => v === value)![1] : "Different"} mono={false} />;
          return <SelectField key={key} label={label} value={(value ?? null) as string | null} options={SIDES[key] as readonly (readonly [string, string])[]} onChange={(v) => set({ [key]: v }, "anchor")} />;
        })}
      </dl>
    </>
  );
}
