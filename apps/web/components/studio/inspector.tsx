"use client";

import type { Footprint, NetClassInfo, Pad } from "@via/types";
import type { ReactNode } from "react";

import { errorMessage } from "@/lib/errors";
import type { SourceObject } from "@/lib/pcb/board-protocol";
import { formatLength, type Units } from "@/lib/studio/grid";
import { KIND, KIND_NAMES, objectBounds } from "@/lib/studio/scene";
import { useAsync } from "@/lib/use-async";

import { useStudio } from "./context";
import { Prop, Row, SectionTitle } from "./parts";

const PAD_TYPES: Record<Pad["type"], string> = { smd: "SMD", through_hole: "Through-hole", npth: "Unplated hole", connect: "Edge connector" };
const TITLES = { pad: "Pad", via: "Via", track: "Track", graphic: "Drawing", component: "Component", zone: "Zone" } as const;
const PLURALS = { pad: "Pads", via: "Vias", track: "Tracks", graphic: "Drawings", component: "Components", zone: "Zones" } as const;
/** "through_hole" as people write it. */
const words = (v: string) => (v === "smd" ? "SMD" : v.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()));

/** Properties of what is selected, or of the board when nothing is. Read-only until Milestone 5.2. */
export function Inspector() {
  const { controller, state } = useStudio();
  const { selection } = state;
  const single = selection.length === 1 ? selection[0]! : null;
  const net = single !== null && controller.scene.net[single]! >= 0 ? controller.scene.net[single]! : selection.length ? null : state.net;
  return (
    <section aria-label="Properties" className="flex h-full min-h-0 flex-col">
      <h2 className="flex h-8 shrink-0 items-center border-b border-border px-3 text-xs font-medium">
        {single !== null ? TITLES[KIND_NAMES[controller.scene.kind[single]!]!] : selection.length ? `${selection.length} objects` : net !== null ? "Net" : "Board"}
      </h2>
      <div className="min-h-0 flex-1 overflow-y-auto pb-4">
        {single !== null ? <SingleObject key={single} index={single} /> : selection.length ? <Many /> : net === null ? <BoardFacts /> : null}
        {net !== null ? <NetFacts net={net} /> : null}
      </div>
    </section>
  );
}

function useLength() {
  const { units } = useStudio().state;
  // Undefined: this revision was stored before VIA read the field. Null: the file doesn't set it.
  return (mm: number | null | undefined, digits?: number) => (mm === undefined ? "Unknown" : mm === null ? "Not set" : `${formatLength(mm, units, digits)} ${units}`);
}

function Position({ x, y, units }: { x: number; y: number; units: Units }) {
  return (
    <>
      <Prop label="X" value={`${formatLength(x, units)} ${units}`} />
      <Prop label="Y" value={`${formatLength(y, units)} ${units}`} />
    </>
  );
}

function SingleObject({ index }: { index: number }) {
  const { controller } = useStudio();
  const { scene, board } = controller;
  const source = scene.source[index]!;
  switch (scene.kind[index]) {
    case KIND.component:
      return <ComponentFacts index={index} c={board.model.components[source]!.source} />;
    case KIND.pad: {
      const parent = scene.parent[index]!;
      return <PadFacts component={parent} c={board.model.components[scene.source[parent]!]!.source} pad={board.model.components[scene.source[parent]!]!.source.pads[source]!} />;
    }
    default:
      return <FetchedObject kind={KIND_NAMES[scene.kind[index]!] as SourceObject["kind"]} source={source} />;
  }
}

function ComponentFacts({ index, c }: { index: number; c: Footprint }) {
  const { controller, state } = useStudio();
  const { scene } = controller;
  const properties = Object.entries(c.properties).filter(([, v]) => v);
  return (
    <>
      <dl className="py-1">
        <Prop label="Reference" value={c.reference || "(none)"} />
        <Prop label="Value" value={c.value ?? "Not set"} />
        <Prop label="Footprint" value={c.footprint} />
        <Prop label="Locked" value={c.locked === undefined ? "Unknown" : c.locked ? "Yes" : "No"} mono={false} />
        {c.attributes.length ? <Prop label="Attributes" value={c.attributes.map(words).join(", ")} mono={false} /> : null}
      </dl>
      <SectionTitle>Placement</SectionTitle>
      <dl className="py-1">
        <Position {...c.position} units={state.units} />
        <Prop label="Rotation" value={`${Number(c.rotation.toFixed(3))}°`} />
        <Prop label="Layer" value={c.layer} />
      </dl>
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
      {properties.length ? (
        <>
          <SectionTitle>Component data</SectionTitle>
          <dl className="py-1">{properties.map(([k, v]) => <Prop key={k} label={k} value={v} mono={false} />)}</dl>
        </>
      ) : null}
      <Identity id={scene.ids[index]!} />
    </>
  );
}

function PadFacts({ component, c, pad }: { component: number; c: Footprint; pad: Pad }) {
  const { controller, state } = useStudio();
  const len = useLength();
  return (
    <>
      <dl className="py-1">
        <Prop label="Pad" value={pad.number || "(no number)"} />
        <Prop
          label="Component"
          value={<button type="button" onClick={() => controller.reveal([component], true)} className="text-accent hover:underline">{c.reference || "(none)"}</button>}
        />
        <Prop label="Type" value={PAD_TYPES[pad.type]} mono={false} />
        <Prop label="Shape" value={words(pad.shape)} mono={false} />
        {pad.roundrect_ratio ? <Prop label="Corner ratio" value={pad.roundrect_ratio} /> : null}
        <Prop label="Size" value={`${formatLength(pad.size.x, state.units)} × ${len(pad.size.y)}`} />
        {pad.drill ? <Prop label="Drill" value={pad.drill.slot_length ? `${formatLength(pad.drill.diameter, state.units)} × ${len(pad.drill.slot_length)}` : len(pad.drill.diameter)} /> : null}
        <Prop label="Layers" value={pad.layers.join(", ")} />
      </dl>
      <SectionTitle>Placement</SectionTitle>
      <dl className="py-1">
        <Position {...pad.position} units={state.units} />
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
    </>
  );
}

/** Tracks, vias, zones and drawings stay in the worker, so one is fetched when it is looked at. */
function FetchedObject({ kind, source }: { kind: SourceObject["kind"]; source: number }) {
  const { controller, state } = useStudio();
  const len = useLength();
  const { units } = state;
  const { data: found, error } = useAsync(() => controller.board.object(kind, source), [controller, kind, source]);
  if (error) return <p className="px-3 py-2 text-xs text-danger">{errorMessage(error)}</p>;
  if (!found) return null;
  const point = (p: { x: number; y: number }) => `${formatLength(p.x, units)}, ${formatLength(p.y, units)}`;
  let rows: ReactNode;
  if (found.kind === "track") {
    const t = found.object;
    rows = (
      <>
        <Prop label="Type" value={t.kind === "arc" ? "Arc" : "Straight"} mono={false} />
        <Prop label="Layer" value={t.layer} />
        <Prop label="Width" value={len(t.width)} />
        <Prop label="Length" value={len(t.length)} />
        <Prop label="Start" value={point(t.start)} />
        <Prop label="End" value={point(t.end)} />
        <Prop label="Locked" value={t.locked === undefined ? "Unknown" : t.locked ? "Yes" : "No"} mono={false} />
      </>
    );
  } else if (found.kind === "via") {
    const v = found.object;
    rows = (
      <>
        <Prop label="Type" value={words(v.via_type)} mono={false} />
        <Position {...v.position} units={units} />
        <Prop label="Diameter" value={len(v.diameter)} />
        <Prop label="Drill" value={len(v.drill)} />
        <Prop label="Annular ring" value={len((v.diameter - v.drill) / 2)} />
        <Prop label="Layers" value={v.layers.join(", ")} />
        <Prop label="Locked" value={v.locked === undefined ? "Unknown" : v.locked ? "Yes" : "No"} mono={false} />
      </>
    );
  } else if (found.kind === "zone") {
    const z = found.object;
    const rules = z.keepout_rules ? Object.entries(z.keepout_rules).filter(([, allowed]) => allowed === false).map(([k]) => words(k)) : [];
    rows = (
      <>
        {z.name ? <Prop label="Name" value={z.name} /> : null}
        <Prop label="Type" value={z.keepout ? "Keep-out area" : "Copper zone"} mono={false} />
        {rules.length ? <Prop label="Keeps out" value={rules.join(", ")} mono={false} /> : null}
        <Prop label="Layers" value={z.layers.join(", ")} />
        <Prop label="Outline area" value={`${z.area.toFixed(2)} mm²`} />
        {z.keepout ? null : (
          <>
            <Prop label="Filled" value={z.filled ? "Yes, in the source file" : "No"} mono={false} />
            <Prop label="Priority" value={z.priority === undefined ? "Unknown" : (z.priority ?? 0)} />
            <Prop label="Clearance" value={len(z.clearance)} />
            <Prop label="Min. width" value={len(z.min_thickness)} />
          </>
        )}
      </>
    );
  } else {
    const g = found.object;
    rows = (
      <>
        <Prop label="Shape" value={words(g.kind)} mono={false} />
        <Prop label="Layer" value={g.layer} />
        <Prop label="Line width" value={len(g.width)} />
        <Prop label="Filled" value={g.filled ? "Yes" : "No"} mono={false} />
      </>
    );
  }
  return <dl className="py-1">{rows}</dl>;
}

function Many() {
  const { controller, state } = useStudio();
  const { scene } = controller;
  const len = useLength();
  const counts = new Array<number>(KIND_NAMES.length).fill(0);
  const nets = new Set<number>();
  for (const i of state.selection) {
    counts[scene.kind[i]!]!++;
    if (scene.net[i]! >= 0) nets.add(scene.net[i]!);
  }
  const b = objectBounds(scene, state.selection);
  return (
    <dl className="py-1">
      {KIND_NAMES.map((k, i) => (counts[i] ? <Prop key={k} label={PLURALS[k]} value={counts[i]} /> : null))}
      {nets.size ? <Prop label="Nets" value={nets.size} /> : null}
      {b ? (
        <>
          <Prop label="Extent" value={`${formatLength(b.maxX - b.minX, state.units)} × ${len(b.maxY - b.minY)}`} />
          <Prop label="Centre" value={`${formatLength((b.minX + b.maxX) / 2, state.units)}, ${formatLength((b.minY + b.maxY) / 2, state.units)}`} />
        </>
      ) : null}
    </dl>
  );
}

function NetFacts({ net }: { net: number }) {
  const { controller, state } = useStudio();
  const len = useLength();
  const n = controller.scene.nets[net]!;
  const { constraints } = controller.board.info;
  // KiCad 8 and later can put a net in several classes.
  const classes = constraints.net_classes?.filter((c) => c.nets.includes(n.name)) ?? [];
  return (
    <>
      {state.selection.length ? <SectionTitle>Net</SectionTitle> : null}
      <dl className="py-1">
        <Prop
          label="Name"
          value={
            <button type="button" onClick={() => controller.highlightNet(state.net === net ? null : net)} aria-pressed={state.net === net} title="Highlight this net" className="text-left break-all text-accent hover:underline">
              {n.name}
            </button>
          }
        />
        <Prop label="Pads" value={n.pads} />
        <Prop label="Tracks" value={n.tracks} />
        <Prop label="Vias" value={n.vias} />
        {n.zones ? <Prop label="Zones" value={n.zones} /> : null}
        <Prop label="Track length" value={len(n.length)} />
      </dl>
      <SectionTitle>Constraints</SectionTitle>
      {classes.length ? classes.map((c) => <ClassFacts key={c.name} c={c} />) : <p className="px-3 py-2 text-xs text-muted">This revision has no net class for this net.</p>}
    </>
  );
}

function ClassFacts({ c }: { c: NetClassInfo }) {
  const len = useLength();
  return (
    <dl className="py-1">
      <Prop label="Net class" value={c.name} />
      <Prop label="Clearance" value={len(c.clearance)} />
      <Prop label="Track width" value={len(c.track_width)} />
      <Prop label="Via diameter" value={len(c.via_diameter)} />
      <Prop label="Via drill" value={len(c.via_drill)} />
    </dl>
  );
}

function BoardFacts() {
  const { controller, state } = useStudio();
  const len = useLength();
  const { info } = controller.board;
  const { stats, constraints, source } = info;
  const rules = Object.entries(constraints.rules ?? {}).filter((e): e is [string, number] => typeof e[1] === "number");
  return (
    <>
      <dl className="py-1">
        {info.title ? <Prop label="Title" value={info.title} mono={false} /> : null}
        <Prop label="Size" value={stats.board_width === null || stats.board_height === null ? "No outline" : `${formatLength(stats.board_width, state.units, 2)} × ${len(stats.board_height, 2)}`} />
        <Prop label="Thickness" value={len(stats.board_thickness)} />
        <Prop label="Copper layers" value={stats.copper_layer_count} />
        <Prop label="Components" value={`${stats.components_top} front, ${stats.components_bottom} back`} />
        <Prop label="Pads" value={stats.pad_count} />
        <Prop label="Nets" value={stats.net_count} />
        <Prop label="Tracks, vias" value={`${stats.track_count}, ${stats.via_count}`} />
        <Prop label="Track length" value={len(stats.total_track_length, 1)} />
      </dl>
      <SectionTitle>Smallest on the board</SectionTitle>
      <dl className="py-1">
        <Prop label="Track width" value={stats.min_track_width === null ? "No tracks" : len(stats.min_track_width)} />
        <Prop label="Via drill" value={stats.min_via_drill === null ? "No vias" : len(stats.min_via_drill)} />
      </dl>
      {constraints.net_classes?.length ? (
        <>
          <SectionTitle>Net classes</SectionTitle>
          {constraints.net_classes.map((c) => <ClassFacts key={c.name} c={c} />)}
        </>
      ) : null}
      {rules.length ? (
        <>
          <SectionTitle>Design rules</SectionTitle>
          <dl className="py-1">{rules.map(([k, v]) => <Prop key={k} label={words(k)} value={k.endsWith("ratio") || k.endsWith("count") ? v : len(v)} />)}</dl>
        </>
      ) : null}
      {constraints.custom_rules?.length ? (
        <>
          <SectionTitle>Custom rules</SectionTitle>
          <dl className="py-1">{constraints.custom_rules.map((r, i) => <Prop key={i} label={r.name || "(unnamed)"} value={r.constraints?.map((c) => c.raw).join(" ") || "No constraint"} />)}</dl>
        </>
      ) : null}
      {info.stackup?.layers.length ? (
        <>
          <SectionTitle>Stackup</SectionTitle>
          <dl className="py-1">{info.stackup.layers.map((l, i) => <Prop key={i} label={l.name} value={[l.material, l.thickness === null ? null : len(l.thickness)].filter(Boolean).join(", ") || words(l.type)} />)}</dl>
        </>
      ) : null}
      <SectionTitle>Source</SectionTitle>
      <dl className="py-1">
        <Prop label="File" value={source.filename ?? "Unknown"} />
        <Prop label="Written by" value={[source.generator, source.generator_version].filter(Boolean).join(" ") || "Unknown"} />
        <Prop label="Model" value={`schema ${info.schema_version}`} />
      </dl>
    </>
  );
}

function Identity({ id }: { id: string }) {
  return (
    <>
      <SectionTitle>Identity</SectionTitle>
      <dl className="py-1"><Prop label="VIA id" value={id} /></dl>
    </>
  );
}
