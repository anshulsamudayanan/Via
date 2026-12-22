import path from "node:path";

import type { Footprint, PCBDesign, PcbLayerDef } from "@via/types";
import { describe, expect, it } from "vitest";

import { engine, ownBoards, realBoards } from "@/test/engine";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { type ComponentState, type NewComponentState, takesNet } from "./component-state";
import { type Edit, EditHistory } from "./edits";
import { LiveBoard } from "./live-board";
import { exists, type Scene } from "./scene";

/*
 * Every part of every board is moved, turned, flipped, renamed, rewired and copied twice: by the engine that writes
 * the file when a draft is saved, and by Studio, which shows the edit at once. What people see has to be what they get.
 */
interface Result {
  layers: PcbLayerDef[];
  nets: string[];
  parts: Footprint[];
  takes_net: boolean[][];
  edits: { kind: "edit_component" | "add_component"; id: string; after: ComponentState | NewComponentState }[];
  result: Footprint[];
}

/** Paths where two values differ. Numbers may differ by a rounding in the last of six decimals. */
function differences(a: unknown, b: unknown, at = ""): string[] {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 2e-6 ? [] : [`${at}: ${a} != ${b}`];
  if (a && b && typeof a === "object" && typeof b === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].flatMap((k) => differences((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${at}.${k}`));
  }
  return a === b ? [] : [`${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
}

/** Compares what exists in two scenes, object by object. */
function sceneDifferences(a: Scene, b: Scene): string[] {
  const objects = (s: Scene) =>
    s.ids.flatMap((id, i) => (exists(s, i) ? [{
      id, label: s.labels[i], kind: s.kind[i], shape: s.shape[i], source: s.source[i], locked: s.locked[i], parent: s.ids[s.parent[i]!], net: s.nets[s.net[i]!]?.name, layers: s.layerSets[s.layers[i]!],
      bounds: [...s.bounds.subarray(4 * i, 4 * i + 4)], geom: [...s.geom.subarray(s.geomStart[i], s.geomStart[i + 1])],
    }] : []));
  const nets = (s: Scene) => s.nets.map((n, k) => ({ ...n, objects: [...s.netItems.subarray(s.netStart[k], s.netStart[k + 1])].map((i) => s.ids[i]) }));
  return [...differences(objects(a), objects(b)), ...differences(nets(a), nets(b), "nets")].slice(0, 5);
}

const empty: PCBDesign = { ...(fixture as unknown as PCBDesign), tracks: [], vias: [], zones: [], graphics: [], outline: { graphics: [], closed: false, bbox: null, area: null } };
const boards = [...ownBoards, ...realBoards];

describe.skipIf(!boards.length)("Studio and the engine edit a part the same way", () => {
  it.each(boards.length ? boards.map((b) => [path.basename(b), b]) : [["(no engine)", ""]])("%s", (_name, file) => {
    const { layers, nets, parts, takes_net, edits, result } = engine<Result>([path.join(process.cwd(), "test/edit_parity.py"), file]);
    const board = (components: Footprint[]) => openBoard({ ...empty, layers, components, nets: nets.map((name, code) => ({ code, name })) });
    const live = new LiveBoard(board(parts));
    const before = board(parts);
    const history = new EditHistory();
    const changes = edits.map(({ kind, id, after }) => ({ kind, target: { kind: "component", id }, after }) as Edit);
    live.update(history.set([{ label: "Everything", changes }], 1), history);
    expect(live.components()).toHaveLength(result.length);
    expect(live.components().flatMap((c, i) => differences(c.source, result[i], c.reference)).slice(0, 5)).toEqual([]);

    // Edited object by object, or built from the engine's result: the same to pick from and the same to draw.
    const fresh = board(result);
    expect(sceneDifferences(live.scene, fresh.scene)).toEqual([]);
    expect(differences(live.model.layers.map((l) => l.parts), fresh.model.layers.map((l) => l.parts)).slice(0, 5)).toEqual([]);
    expect(differences(live.model.holes, fresh.model.holes).slice(0, 5)).toEqual([]);

    // And back: undone, nothing is left of it.
    live.update(history.set(history.transactions, 0), history);
    expect(sceneDifferences(live.scene, before.scene)).toEqual([]);
    expect(differences(live.model.layers, before.model.layers).slice(0, 5)).toEqual([]);

    const copper = new Set(layers.filter((l) => l.kind === "copper").map((l) => l.name));
    expect(parts.map((c) => c.pads.map((p) => takesNet(p, (l) => copper.has(l))))).toEqual(takes_net);
  }, 60_000);
});
