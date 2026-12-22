"use client";

import type { Pad } from "@via/types";

import { type ComponentState, copperStack, type Flag, isEditableField, type Placement, takesNet } from "@/lib/studio/component-state";
import type { StudioController } from "@/lib/studio/controller";
import { exactLength, formatLength, parseAngle, parseLength } from "@/lib/studio/grid";

import { useBoard, useLength, useStudio } from "./context";
import { AddField, CheckField, SelectField, TextField } from "./fields";
import { Prop, Row, SectionTitle, words } from "./parts";

const PAD_TYPES: Record<Pad["type"], string> = { smd: "SMD", through_hole: "Through-hole", npth: "Unplated hole", connect: "Edge connector" };
const FLAG_LABELS: [Flag, string][] = [["exclude_from_bom", "Leave out of the BOM"], ["exclude_from_pos_files", "Leave out of position files"], ["dnp", "Do not populate"]];
/** Board file versions from which fields and settings exist: KiCad 6 and 8. As in via_pcb/footprint_edit.py. */
const FIELDS_SINCE = 20211014;
const DNP_SINCE = 20230410;
/** Farther out than any board is a typing mistake. The server draws the same line. */
const MAX_COORDINATE = 2000;

const isText = (what: string, max: number) => (text: string) => (text.length > max ? `${what} can have up to ${max} characters.` : null);
const degrees = (v: number) => String(Number(v.toFixed(6)));

/** What to know before changing something that the schematic also has. */
const BoardOnly = () => (
  <p className="px-3 py-2 text-[11px] leading-relaxed text-subtle">VIA changes the board, not the schematic. &quot;Update PCB from Schematic&quot; in KiCad sets reference, value and nets back to what the schematic says.</p>
);

export function ComponentProperties({ index }: { index: number }) {
  const { controller, state, readOnly } = useStudio();
  const { editor, live, scene, board } = controller;
  const { units } = state;
  const editable = readOnly === null;
  const c = live.part(index).source;
  const format = Number(board.info.source.format_version) || 0;
  const loose = editable && !c.locked;
  const set = (after: ComponentState, what: string) => editor.edit(index, after, what);
  const place = (to: Partial<Placement>) => editor.moveTo(index, to);

  const checkReference = (r: string) =>
    !r ? "A component needs a reference." : live.components().some((p) => p.source.id !== c.id && p.reference === r) ? `${r} is already used.` : isText("A reference", 128)(r);
  const checkLength = (text: string) => {
    const v = parseLength(text, units);
    return v === null ? "Type a length, like 12.5 or 100 mil." : Math.abs(v) > MAX_COORDINATE ? `Between -${MAX_COORDINATE} and ${MAX_COORDINATE} mm.` : null;
  };
  const checkAngle = (text: string) => {
    const v = parseAngle(text);
    return v === null || Math.abs(v) > 360 ? "Type an angle between -360 and 360." : null;
  };
  const checkName = (name: string) =>
    !name ? "Give it a name." : !isEditableField(name) ? `KiCad uses ${name} itself.` : name in c.properties ? `There is a field ${name} already.` : isText("A name", 128)(name);
  const position = (label: string, axis: "x" | "y") => (
    <TextField
      label={label} value={exactLength(c.position[axis], units)} shown={`${formatLength(c.position[axis], units)} ${units}`} unit={units}
      editable={loose} check={checkLength} onCommit={(t) => place({ [axis]: parseLength(t, units)! })}
    />
  );
  // KiCad repeats the footprint's name in a field.
  const fields = Object.entries(c.properties).filter(([name, v]) => (v || (editable && isEditableField(name))) && v !== c.footprint);
  const attributes = c.attributes.filter((a) => !editable || !FLAG_LABELS.some(([f]) => f === a));
  return (
    // Off while the board is being saved.
    <fieldset disabled={editable && !state.editable} className="contents">
      <dl className="py-1">
        <TextField label="Reference" value={c.reference} shown={c.reference || "(none)"} editable={editable} check={checkReference} onCommit={(reference) => set({ reference }, "reference")} />
        <TextField label="Value" value={c.value ?? ""} shown={c.value ?? "Not set"} editable={editable && c.value !== null} check={isText("A value", 2000)} onCommit={(value) => set({ value }, "value")} />
        <Prop label="Footprint" value={c.footprint} />
        {editable ? null : <Prop label="Locked" value={c.locked === undefined ? "Unknown" : c.locked ? "Yes" : "No"} mono={false} />}
        {attributes.length ? <Prop label="Attributes" value={attributes.map(words).join(", ")} mono={false} /> : null}
      </dl>
      <SectionTitle>Placement</SectionTitle>
      <dl className="py-1">
        {position("X", "x")}
        {position("Y", "y")}
        <TextField label="Rotation" value={degrees(c.rotation)} shown={`${Number(c.rotation.toFixed(3))}°`} unit="°" editable={loose} check={checkAngle} onCommit={(t) => place({ rotation: parseAngle(t)! })} />
        {loose && copperStack(board.info.layers).length > 1 ? (
          <SelectField label="Side" value={c.side === "bottom" ? "bottom" : "top"} options={[["top", "Front"], ["bottom", "Back"]]} onChange={(side) => place({ side })} />
        ) : null}
        <Prop label="Layer" value={c.layer} />
      </dl>
      {editable ? (
        <>
          <CheckField label="Locked: can't be moved or deleted" checked={Boolean(c.locked)} onChange={(locked) => set({ locked }, locked ? "locked" : "unlocked")} />
          <SectionTitle>Production</SectionTitle>
          <div className="py-1">
            {FLAG_LABELS.map(([flag, label]) => (
              <CheckField
                key={flag} label={label} checked={c.attributes.includes(flag)} onChange={(on) => set({ flags: { [flag]: on } }, label.toLowerCase())}
                cant={format < FIELDS_SINCE ? "KiCad 5 files have no place for this." : flag === "dnp" && format < DNP_SINCE ? "Files from before KiCad 8 have no place for this." : undefined}
              />
            ))}
          </div>
        </>
      ) : null}
      <SectionTitle>Pads ({c.pads.length})</SectionTitle>
      <ul aria-label="Pads" className="py-0.5">
        {c.pads.map((p, k) => (
          <li key={k} className="h-6">
            {/* A component's pads directly follow it in the scene. */}
            <Row onClick={() => controller.reveal([index + 1 + k], true)}>
              <span className="w-10 shrink-0 truncate font-mono">{p.number || "-"}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-muted">{p.net ?? "No net"}</span>
            </Row>
          </li>
        ))}
      </ul>
      {fields.length || (editable && format >= FIELDS_SINCE) ? (
        <>
          <SectionTitle>Component data</SectionTitle>
          <dl className="py-1">
            {fields.map(([name, v]) => (
              <TextField key={name} label={name} value={v} editable={editable && format >= FIELDS_SINCE && isEditableField(name)} mono={false} check={isText("A field", 2000)} onCommit={(t) => set({ properties: { [name]: t || null } }, name)} />
            ))}
          </dl>
          {editable && format >= FIELDS_SINCE ? <AddField label="Add a field" check={checkName} onAdd={(name, v) => set({ properties: { [name]: v } }, name)} /> : null}
        </>
      ) : null}
      {editable ? <BoardOnly /> : null}
      <SectionTitle>Identity</SectionTitle>
      <dl className="py-1"><Prop label="VIA id" value={scene.ids[index]!} /></dl>
    </fieldset>
  );
}

const netNames = (c: StudioController) => c.scene.nets.map((n) => n.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

export function PadProperties({ index }: { index: number }) {
  const { controller, state, readOnly } = useStudio();
  const { editor, live, scene } = controller;
  const { units } = state;
  const editable = readOnly === null;
  const len = useLength();
  const nets = useBoard(netNames);
  const component = scene.parent[index]!;
  const c = live.part(component).source;
  const pad = c.pads[scene.source[index]!]!;
  const connects = takesNet(pad, (l) => live.kindOf(l) === "copper");
  const same = c.pads.filter((p) => p.number === pad.number).length;
  return (
    <fieldset disabled={editable && !state.editable} className="contents">
      <dl className="py-1">
        <Prop label="Pad" value={pad.number || "(no number)"} />
        <Prop
          label="Component"
          value={<button type="button" onClick={() => controller.reveal([component], true)} className="text-accent hover:underline">{c.reference || "(none)"}</button>}
        />
        {editable && connects ? (
          <TextField
            label="Net" value={pad.net ?? ""} options={nets} editable
            check={(name) => (!name || nets.includes(name) ? null : "There is no net with this name on the board.")}
            onCommit={(name) => editor.connect(index, name || null)}
          />
        ) : null}
        {editable && !connects ? <Prop label="Net" value="None: KiCad keeps nets only on pads with copper." mono={false} /> : null}
        {editable && connects && same > 1 ? <Prop label="" value={`Goes for all ${same} pads with this number.`} mono={false} /> : null}
        <Prop label="Type" value={PAD_TYPES[pad.type]} mono={false} />
        <Prop label="Shape" value={words(pad.shape)} mono={false} />
        {pad.roundrect_ratio ? <Prop label="Corner ratio" value={pad.roundrect_ratio} /> : null}
        <Prop label="Size" value={`${formatLength(pad.size.x, units)} × ${len(pad.size.y)}`} />
        {pad.drill ? <Prop label="Drill" value={pad.drill.slot_length ? `${formatLength(pad.drill.diameter, units)} × ${len(pad.drill.slot_length)}` : len(pad.drill.diameter)} /> : null}
        <Prop label="Layers" value={pad.layers.join(", ")} />
      </dl>
      <SectionTitle>Placement</SectionTitle>
      <dl className="py-1">
        <Prop label="X" value={len(pad.position.x)} />
        <Prop label="Y" value={len(pad.position.y)} />
        <Prop label="Rotation" value={`${Number(pad.rotation.toFixed(3))}°`} />
      </dl>
      {pad.clearance != null || pad.solder_mask_margin != null || pad.solder_paste_margin != null || pad.zone_connection ? (
        <>
          <SectionTitle>Overrides</SectionTitle>
          <dl className="py-1">
            {pad.clearance != null ? <Prop label="Clearance" value={len(pad.clearance)} /> : null}
            {pad.solder_mask_margin != null ? <Prop label="Mask margin" value={len(pad.solder_mask_margin)} /> : null}
            {pad.solder_paste_margin != null ? <Prop label="Paste margin" value={len(pad.solder_paste_margin)} /> : null}
            {pad.zone_connection ? <Prop label="Zone contact" value={words(pad.zone_connection)} mono={false} /> : null}
          </dl>
        </>
      ) : null}
      {editable && connects ? <BoardOnly /> : null}
    </fieldset>
  );
}
