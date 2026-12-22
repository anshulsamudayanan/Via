import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import { engine, realBoards } from "@/test/engine";
import { openBoard } from "@/test/studio-board";

import { Connectivity } from "./connectivity";
import { type Edit, EditHistory } from "./edits";
import { LiveBoard } from "./live-board";
import { KIND } from "./scene";

/*
 * What KiCad 9 itself says is unconnected on real boards, as they are and with tracks and vias taken out
 * (scripts/kicad_connectivity.py). tests/engineering/test_connectivity.py holds VIA's engine to the same numbers.
 */
type Every = [n: number, k: number];
interface Variant {
  tracks?: Every;
  vias?: Every;
  /** Of which nets: every n-th, or those with a filled zone. All by default. */
  nets?: Every | "filled";
}
interface Reference {
  variants: Record<string, Variant>;
  boards: Record<string, Record<string, { missing: number; nets: number; digest: string }>>;
}
const kicad = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "../../tests/engineering/fixtures/kicad_connectivity.json"), "utf8")) as Reference;

/** The tracks and vias that a variant leaves out, as edits. */
function taken(design: PCBDesign, { tracks, vias, nets }: Variant): Edit[] {
  const picked = new Set(
    nets === "filled" ? design.zones.flatMap((z) => (z.filled ? [z.net] : [])) : design.nets.flatMap((n, i) => (!nets || i % nets[0] === nets[1] ? [n.name] : [])),
  );
  const from = (list: PCBDesign["tracks"] | PCBDesign["vias"], kind: "track" | "via", every?: Every): Edit[] =>
    every ? list.filter((o, i) => i % every[0] === every[1] && picked.has(o.net!)).map((o) => ({ kind: `remove_${kind}`, target: { kind, id: o.id! }, after: {} })) : [];
  return [...from(design.tracks, "track", tracks), ...from(design.vias, "via", vias)];
}

const boards = realBoards.filter((b) => path.basename(b, ".kicad_pcb") in kicad.boards);

describe.skipIf(!boards.length)("Studio finds the same connections missing as KiCad", () => {
  it.each(boards.length ? boards.map((b) => [path.basename(b, ".kicad_pcb"), b]) : [["(not fetched)", ""]])("%s", (name, file) => {
    const { design } = engine<{ design: PCBDesign }>(["-m", "via_pcb.cli", "--filename", path.basename(file)], file);
    const live = new LiveBoard(openBoard(design));
    const history = new EditHistory();
    const connectivity = new Connectivity(live);
    const count = () => {
      const { nets } = live.scene;
      const missing = nets.map((_, n) => connectivity.missing.filter((m) => m.net === n).length);
      const lines = nets.flatMap((n, i) => (missing[i] ? [`${n.name}\t${missing[i]}`] : [])).sort((a, b) => (a < b ? -1 : 1));
      return { missing: missing.reduce((a, b) => a + b, 0), nets: lines.length, digest: createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16) };
    };
    const before = count();
    // One after the other on the same board, so what Studio keeps from before an edit is put to the test as well.
    for (const [variant, expected] of Object.entries(kicad.boards[name]!)) {
      const edits = taken(design, kicad.variants[variant]!);
      live.update(history.set([{ label: variant, changes: edits }], 1), history);
      expect({ [variant]: count() }).toEqual({ [variant]: expected });
      // Nothing was missing before, so whatever is now came apart by these edits.
      if (!before.missing) expect(connectivity.missing.every((m) => m.apart)).toBe(true);
    }
    live.update(history.set([], 0), history);
    expect(count()).toEqual(before);
    expect(connectivity.shorts).toEqual([]);
    expect(live.scene.kind.filter((k, i) => k === KIND.track && live.scene.net[i]! >= 0).length).toBe(design.tracks.filter((t) => t.net).length);
  }, 120_000);
});
