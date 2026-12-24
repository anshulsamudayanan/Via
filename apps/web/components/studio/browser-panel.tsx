"use client";

import { cn } from "@via/ui";
import { CircuitBoard, Eye, EyeOff, Search } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";

import { useApi } from "@/components/api-context";
import { errorMessage } from "@/lib/errors";
import { layerColor } from "@/lib/pcb/palette";
import type { RenderComponent } from "@/lib/pcb/render-model";
import type { LayerPreset, StudioController } from "@/lib/studio/controller";
import { formatLength } from "@/lib/studio/grid";
import { BROWSE_TABS, type PanelPrefs } from "@/lib/studio/preferences";
import { exists, KIND, KIND_NAMES, type KindName } from "@/lib/studio/scene";
import { useAsync } from "@/lib/use-async";
import { useTheme } from "@/lib/use-theme";

import { useBoard, useStudio } from "./context";
import { missingByNet } from "./inspector";
import { EditLayers } from "./layers-dialog";
import { byName, PanelTabs, Row, VirtualList } from "./parts";

const LABELS = { project: "Project", parts: "Components", footprints: "Footprints", nets: "Nets" };
const TABS = BROWSE_TABS.map((id) => ({ id, label: LABELS[id] }));

export function BrowserPanel({ tab, onTab }: { tab: PanelPrefs["browse"]; onTab: (tab: PanelPrefs["browse"]) => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 flex-[3] flex-col">
        <PanelTabs label="Browse the board" tabs={TABS} value={tab} onChange={onTab}>
          {tab === "project" ? <ProjectTree /> : tab === "parts" ? <Parts /> : tab === "footprints" ? <Footprints /> : <Nets />}
        </PanelTabs>
      </div>
      <div className="flex min-h-0 flex-[2] flex-col border-t border-border">
        <LayersAndObjects />
      </div>
    </div>
  );
}

/** `onEnter`: goes to the first match. Then the keys are for the board again. */
function Filter({ label, value, onChange, onEnter, count, total }: { label: string; value: string; onChange: (v: string) => void; onEnter: () => void; count: number; total: number }) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-3">
      <Search className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        placeholder="Filter"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) onChange("");
          else if (e.key === "Enter" && count) onEnter();
          else if (e.key !== "Escape") return;
          e.preventDefault();
          if (e.key === "Enter" || !value) e.currentTarget.blur();
        }}
        className="h-full min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-subtle"
      />
      <span className="text-[11px] text-subtle tabular-nums">{count === total ? total : `${count} of ${total}`}</span>
    </div>
  );
}

const parts = (c: StudioController) => c.live.components();

function Parts() {
  const { controller, state } = useStudio();
  const [q, setQ] = useState("");
  const all = useBoard(parts);
  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    const matches = (c: RenderComponent) => [c.reference, c.value ?? "", c.footprint].some((v) => v.toLowerCase().includes(term));
    return (term ? all.filter(matches) : [...all]).sort((a, b) => byName(a.reference, b.reference));
  }, [all, q]);
  const show = (c: RenderComponent) => controller.reveal([controller.live.partAt[c.index]!]);
  return (
    <>
      <Filter label="Filter components" value={q} onChange={setQ} onEnter={() => show(list[0]!)} count={list.length} total={all.length} />
      <VirtualList
        items={list}
        label="Components"
        empty={all.length ? "No component matches." : "This board has no components."}
        render={(c) => (
          <Row selected={state.selection.includes(controller.live.partAt[c.index]!)} onClick={() => show(c)}>
            <span className="w-14 shrink-0 truncate font-mono">{c.reference || "(none)"}</span>
            <span className="min-w-0 flex-1 truncate text-muted">{c.value ?? ""}</span>
            <span className="text-[11px] text-subtle">{c.side === "bottom" ? "Back" : "Front"}</span>
          </Row>
        )}
      />
    </>
  );
}

/** The footprints of this revision, each with the components that have it now. One without any can still be placed. */
function footprints({ board, live }: StudioController) {
  const groups = new Map<string, number[]>(board.model.components.map((c) => [c.footprint, []]));
  for (const c of live.components()) groups.get(c.footprint)!.push(live.partAt[c.index]!);
  return [...groups].map(([name, items]) => ({ name, items })).sort((a, b) => byName(a.name, b.name));
}

function Footprints() {
  const { controller, state, readOnly } = useStudio();
  const [q, setQ] = useState("");
  const groups = useBoard(footprints);
  const term = q.trim().toLowerCase();
  const list = term ? groups.filter((g) => g.name.toLowerCase().includes(term)) : groups;
  const selected = new Set(state.selection);
  return (
    <>
      <Filter label="Filter footprints" value={q} onChange={setQ} onEnter={() => controller.reveal(list[0]!.items)} count={list.length} total={groups.length} />
      <VirtualList
        items={list}
        label="Footprints"
        empty={groups.length ? "No footprint matches." : "This board has no footprints."}
        render={(g) => {
          const name = g.name.slice(g.name.indexOf(":") + 1) || "(unnamed)";
          return (
            <div className="flex h-full">
              <div className="min-w-0 flex-1">
                <Row selected={g.items.length > 0 && g.items.every((i) => selected.has(i))} onClick={() => controller.reveal(g.items)}>
                  <span className="min-w-0 flex-1 truncate font-mono" title={g.name}>{name}</span>
                  <span className="text-[11px] text-subtle tabular-nums">{g.items.length}</span>
                </Row>
              </div>
              {readOnly === null ? (
                <button type="button" disabled={!state.editable} aria-label={`Place ${name}`} title="Add one more of this footprint, connected to nothing" onClick={() => controller.editor.place(g.name)} className="shrink-0 px-3 text-xs text-accent hover:bg-surface-hover focus-visible:outline-offset-[-2px] disabled:text-subtle">
                  Place
                </button>
              ) : null}
            </div>
          );
        }}
      />
    </>
  );
}

function nets(c: StudioController) {
  const missing = missingByNet(c);
  return c.scene.nets.map((n, index) => ({ ...n, index, missing: missing[index]! })).sort((a, b) => byName(a.name, b.name));
}

function Nets() {
  const { controller, state } = useStudio();
  const [q, setQ] = useState("");
  const all = useBoard(nets);
  const term = q.trim().toLowerCase();
  const list = term ? all.filter((n) => n.name.toLowerCase().includes(term)) : all;
  return (
    <>
      <Filter label="Filter nets" value={q} onChange={setQ} onEnter={() => controller.highlightNet(list[0]!.index, true)} count={list.length} total={all.length} />
      <VirtualList
        items={list}
        label="Nets"
        empty={all.length ? "No net matches." : "This board has no nets."}
        render={(n) => (
          <Row selected={state.net === n.index} onClick={() => controller.highlightNet(state.net === n.index ? null : n.index, true)}>
            <span className="min-w-0 flex-1 truncate font-mono" title={n.name}>{n.name}</span>
            {n.missing ? <span className="text-[11px] text-warning tabular-nums" title={`${n.missing} connection${n.missing === 1 ? "" : "s"} not routed`}>{n.missing} open</span> : null}
            <span className="text-[11px] text-subtle tabular-nums" title={`${n.pads} pads, ${n.tracks} tracks, ${n.vias} vias`}>
              {n.pads} pads{n.length ? ` · ${formatLength(n.length, state.units, state.units === "mm" ? 1 : 0)} ${state.units}` : ""}
            </span>
          </Row>
        )}
      />
    </>
  );
}

function ProjectTree() {
  const { project, design, revision } = useStudio();
  const client = useApi();
  const designs = useAsync((s) => client.designs.list(project.id, s), [client, project.id]);
  const base = `/projects/${project.id}`;
  const item = "flex h-6 items-center gap-2 px-3 text-xs hover:bg-surface-hover";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto py-1">
      <Link href={base} className={cn(item, "font-medium")}><span className="truncate">{project.name}</span></Link>
      {designs.error ? <p className="px-3 py-1 text-xs text-danger">{errorMessage(designs.error)}</p> : null}
      {(designs.data ?? [design]).map((d) => (
        <div key={d.id}>
          <Link href={`${base}/designs/${d.id}/studio`} aria-current={d.id === design.id ? "page" : undefined} className={cn(item, "pl-6", d.id === design.id ? "text-foreground" : "text-muted")}>
            <CircuitBoard className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
            <span className="truncate">{d.name}</span>
          </Link>
          {d.id === design.id
            ? design.revisions.filter((r) => r.status === "ready").map((r) => (
                <Link
                  key={r.id}
                  href={`${base}/designs/${d.id}/studio?revision=${r.id}`}
                  aria-current={r.id === revision.id ? "true" : undefined}
                  className={cn(item, "pl-11", r.id === revision.id ? "bg-accent-soft text-foreground" : "text-muted")}
                >
                  <span className="shrink-0 font-mono">r{r.revision_number}</span>
                  <span className="min-w-0 flex-1 truncate">{r.source_file?.original_filename ?? ""}</span>
                  {r.id === design.current_revision?.id ? <span className="text-[11px] text-subtle">Current</span> : null}
                </Link>
              ))
            : null}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ layers and objects

const PRESETS: [LayerPreset, string][] = [["default", "Default"], ["front", "Front"], ["back", "Back"], ["copper", "Copper"], ["all", "All"]];

const OBJECTS: { kind: KindName; label: string; show?: "tracks" | "pads" | "vias" | "zones" }[] = [
  { kind: "component", label: "Components" },
  { kind: "pad", label: "Pads", show: "pads" },
  { kind: "track", label: "Tracks", show: "tracks" },
  { kind: "via", label: "Vias", show: "vias" },
  { kind: "zone", label: "Zones", show: "zones" },
  { kind: "graphic", label: "Drawings" },
  { kind: "text", label: "Texts" },
];

function LayersAndObjects() {
  const [tab, setTab] = useState<"layers" | "objects">("layers");
  return (
    <PanelTabs label="Visibility" tabs={[{ id: "layers", label: "Layers" }, { id: "objects", label: "Objects" }]} value={tab} onChange={setTab}>
      {tab === "layers" ? <Layers /> : <Objects />}
    </PanelTabs>
  );
}

function EyeButton({ on, label, onClick }: { on: boolean; label: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} aria-pressed={on} onClick={onClick} className={cn("flex size-6 shrink-0 items-center justify-center rounded-[4px] hover:text-foreground [&>svg]:size-3.5", on ? "text-muted" : "text-subtle/60")}>
      {on ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
    </button>
  );
}

/** The layers with their names, copper first. Draw order is back to front; people read a stack from the front. */
function stackOf({ live }: StudioController) {
  const order = (k: string) => (k === "copper" ? 0 : k === "edge" ? 1 : 2);
  const names = new Map(live.layers.map((l) => [l.name, l.user_name]));
  return live.model.layers.map((l) => ({ ...l, called: calledSo(l.name, names.get(l.name)) })).reverse().sort((a, b) => order(a.kind) - order(b.kind));
}

/** What the board calls a layer, unless that is only KiCad's longer word for its own name: F.Silkscreen for F.SilkS. */
const calledSo = (name: string, called: string | null | undefined) => (!called || /^[FB]\.(Adhesive|Silkscreen|Courtyard)$|^User\.(Drawings|Comments|Eco1|Eco2)$/.test(called) ? null : called);

function Layers() {
  const { controller, state } = useStudio();
  const theme = useTheme();
  const layers = useBoard(stackOf);
  return (
    <>
      <div className="flex h-7 shrink-0 items-center gap-0.5 border-b border-border px-1.5" role="group" aria-label="Layer presets">
        {PRESETS.map(([id, label]) => (
          <button key={id} type="button" onClick={() => controller.applyPreset(id)} className="rounded-[4px] px-1.5 py-0.5 text-[11px] text-muted hover:bg-surface-hover hover:text-foreground">{label}</button>
        ))}
        <EditLayers />
      </div>
      <ul aria-label="Layers" className="min-h-0 flex-1 overflow-y-auto py-0.5">
        {layers.map((l) => {
          const active = l.name === state.activeLayer;
          const visible = state.visibleLayers.has(l.name);
          return (
            <li key={l.name} className={cn("flex h-6 items-center pr-1", active ? "bg-accent-soft" : "hover:bg-surface-hover")}>
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => controller.setActiveLayer(l.name)}
                className={cn("flex h-full min-w-0 flex-1 items-center gap-2 px-3 text-left font-mono text-xs focus-visible:outline-offset-[-2px]", visible ? "text-foreground" : "text-subtle")}
              >
                <span aria-hidden="true" className="size-2.5 shrink-0" style={{ background: layerColor(l.name, l.kind, l.side, l.innerIndex, theme) }} />
                <span className="shrink-0">{l.name}</span>
                {l.called ? <span className="truncate font-sans text-muted" title={l.called}>{l.called}</span> : null}
                {active ? <span className="ml-auto font-sans text-[11px] text-muted">Active</span> : null}
              </button>
              <EyeButton on={visible} label={`Show ${l.name}`} onClick={() => controller.toggleLayer(l.name)} />
            </li>
          );
        })}
      </ul>
    </>
  );
}

function countObjects({ scene }: StudioController): number[] {
  const counts = new Array<number>(KIND_NAMES.length).fill(0);
  for (let i = 0; i < scene.count; i++) if (exists(scene, i)) counts[scene.kind[i]!]!++;
  return counts;
}

function Objects() {
  const { controller, state } = useStudio();
  const counts = useBoard(countObjects);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="h-7 border-b border-border text-left text-[11px] text-subtle">
            <th className="px-3 font-normal">Object</th>
            <th className="px-1 text-right font-normal">Count</th>
            <th className="w-14 px-1 text-center font-normal">Show</th>
            <th className="w-16 px-1 text-center font-normal">Select</th>
          </tr>
        </thead>
        <tbody>
          {OBJECTS.map(({ kind, label, show }) => (
            <tr key={kind} className="h-6 hover:bg-surface-hover">
              <td className="px-3">{label}</td>
              <td className="px-1 text-right font-mono text-muted tabular-nums">{counts[KIND[kind]]}</td>
              <td className="px-1"><div className="flex justify-center">
                {show ? <EyeButton on={state.show[show]} label={`Show ${label.toLowerCase()}`} onClick={() => controller.setShow(show, !state.show[show])} /> : <span className="text-[11px] text-subtle">by layer</span>}
              </div></td>
              <td className="px-1 text-center">
                <input type="checkbox" aria-label={`Allow selecting ${label.toLowerCase()}`} checked={state.filter[kind]} onChange={(e) => controller.setFilter(kind, e.target.checked)} className="align-middle accent-[var(--color-accent)]" />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
