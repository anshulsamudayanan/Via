"use client";

import type { PcbLayerDef } from "@via/types";
import { Dialog, DialogContent, DialogTrigger } from "@via/ui";
import { useState } from "react";

import { copperCountProblem, KICAD5_NO_PLACE, LAYER_TYPES, layerNameProblem, type LayerState } from "@/lib/studio/board-objects";
import { STACKUP } from "@/lib/studio/edits";

import { useStudio } from "./context";
import { NameField } from "./fields";
import { words } from "./parts";

const MAX_COPPER = 32;
const SELECT = "h-7 cursor-pointer rounded-[4px] border border-border bg-background px-1.5 text-xs text-foreground hover:border-border-strong disabled:text-subtle";

/** How many copper layers the board has, and what its layers are called. Each change is a step that can be undone. */
export function EditLayers() {
  const { controller, state, readOnly } = useStudio();
  if (readOnly !== null) return null;
  const { live, editor } = controller;
  const set = (l: PcbLayerDef, after: LayerState, what: string) => editor.commit(`${what} ${l.name}`, [{ kind: "edit_layer", target: { kind: "layer", id: l.name }, after }]);
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" disabled={!state.editable} aria-label="Edit layers" title="How many copper layers there are, and what layers are called" className="ml-auto rounded-[4px] px-1.5 py-0.5 text-[11px] text-accent hover:bg-surface-hover disabled:text-subtle">Edit</button>
      </DialogTrigger>
      <DialogContent title="Layers" description="What you change here is part of your edits: it can be undone, and is saved with the board." className="max-w-xl">
        <fieldset disabled={!state.editable} className="space-y-4 text-[13px]">
          <CopperCount />
          <div className="max-h-[45vh] overflow-y-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="h-7 border-b border-border text-left text-[11px] text-subtle">
                  <th className="pr-3 font-normal">Layer</th>
                  <th className="pr-3 font-normal">Called</th>
                  <th className="w-32 font-normal">Used for</th>
                </tr>
              </thead>
              <tbody>
                {live.layers.map((l) => (
                  <tr key={l.name} className="border-b border-border/60">
                    <td className="py-1 pr-3 font-mono whitespace-nowrap">{l.name}</td>
                    <td className="py-1 pr-3">
                      {live.can.layerNames ? (
                        <NameField label={`Name of ${l.name}`} value={l.user_name ?? ""} placeholder={l.name} check={(name) => layerNameProblem(live.layers, l.name, name)} onCommit={(user_name) => set(l, { user_name }, "Name")} />
                      ) : (
                        <span className="text-subtle" title={KICAD5_NO_PLACE}>{l.user_name ?? l.name}</span>
                      )}
                    </td>
                    <td className="py-1">
                      {l.kind === "copper" ? (
                        <select aria-label={`Type of ${l.name}`} value={l.source_type ?? "signal"} onChange={(e) => set(l, { type: e.target.value as NonNullable<LayerState["type"]> }, "Set the type of")} className={`${SELECT} w-full`}>
                          {LAYER_TYPES.map((t) => <option key={t} value={t}>{words(t)}</option>)}
                        </select>
                      ) : (
                        <span className="text-muted">{words(l.kind)}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </fieldset>
      </DialogContent>
    </Dialog>
  );
}

function CopperCount() {
  const { controller } = useStudio();
  const { live, editor, board: { info } } = controller;
  const [problem, setProblem] = useState<string | null>(null);
  const now = live.stack.length;
  const change = (count: number) => {
    const gone = live.stack.slice(1, -1).slice(count - 2);
    const users = live.usersOf(gone);
    const wrong = users.length ? `${gone.join(" and ")} can't go while something is on ${gone.length > 1 ? "them" : "it"}: ${users.join(", ")}.` : copperCountProblem(info, count);
    setProblem(wrong);
    if (!wrong) editor.commit(`Change to ${count} copper layers`, [{ kind: "set_copper_layer_count", target: { kind: "stackup", id: STACKUP }, after: { count } }]);
  };
  return (
    <div>
      <label className="flex items-center gap-3">
        Copper layers
        <select value={now} onChange={(e) => change(Number(e.target.value))} className={`${SELECT} font-mono`}>
          {now % 2 ? <option value={now}>{now}</option> : null}
          {Array.from({ length: MAX_COPPER / 2 }, (_, k) => 2 * k + 2).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      {problem ? <p role="alert" className="mt-1.5 text-xs text-danger">{problem}</p> : null}
      <p className="mt-1.5 text-xs leading-relaxed text-muted">
        Inner layers come and go in front of the back layer.{info.stackup ? " VIA divides the last dielectric of the stackup among them, so the board stays as thick as it is. Check the stackup with your manufacturer before you order." : ""}
      </p>
    </div>
  );
}
