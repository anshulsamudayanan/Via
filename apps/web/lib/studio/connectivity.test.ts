import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import { engine, realBoards } from "@/test/engine";
import fixture from "@/test/fixtures/reference-board.json";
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

describe("the lines that would join a net are the shortest there are", () => {
  type Point = { x: number; y: number };
  /** The two ends of a short track. */
  type Ends = (next: (below: number) => number) => [Point, Point];
  const along = (k: number, x: number, y: number) => ({ x: 100 + k * x, y: 100 + k * y });
  const places: [string, Ends][] = [
    ["anywhere", (next) => ((x, y) => [{ x, y }, { x: x + next(3e6) / 1e6, y: y + next(3e6) / 1e6 }])(100 + next(5e7) / 1e6, 100 + next(3e7) / 1e6)],
    ["often at the same place, on the other side", (next) => ((x, y, across) => [{ x, y }, { x: x + across, y: y + 1 - across }])(100 + next(12), 100 + next(12), next(2))],
    ["on one straight line", (next) => ((k) => [along(k, 0.5, 0), along(k + 1, 0.5, 0)])(next(200))],
    ["on a slanted line", (next) => ((k) => [along(k, 0.1, 0.3), along(k + 1, 0.1, 0.3)])(next(200))],
  ];
  it.each(places)("with tracks that end %s", (_, ends) => {
    for (const seed of [1, 2, 3, 4, 5]) {
      let last = seed;
      const next = (below: number) => (last = (last * 48271) % 2147483647) % below; // repeatable
      const d = structuredClone(fixture) as unknown as PCBDesign;
      Object.assign(d, { components: [], vias: [], zones: [], graphics: [] });
      d.tracks = Array.from({ length: 60 }, (_, k) => {
        const [start, end] = ends(next);
        return { ...d.tracks[0]!, id: `track-${k}`, net: "SIG", width: 0.01, layer: ["F.Cu", "B.Cu"][next(2)]!, start, end };
      });
      const live = new LiveBoard(openBoard(d));
      const connectivity = new Connectivity(live);
      const { missing } = connectivity;
      const pieces = connectivity.groups(live.scene.nets.findIndex((n) => n.name === "SIG")).map((g) => g.flatMap((i) => [live.track(i).start, live.track(i).end]));
      expect(missing).toHaveLength(pieces.length - 1);
      expect(pieces.length).toBeGreaterThan(20); // or this wouldn't test much
      for (const { from, to, length } of missing) {
        for (const { x, y, group } of [from, to]) expect(pieces[group]).toContainEqual({ x, y });
        expect(length).toBe(Math.hypot(from.x - to.x, from.y - to.y));
      }
      // Every pair of points tried: whichever piece is nearest to what is joined already comes next.
      const joined = pieces.shift()!;
      let shortest = 0;
      while (pieces.length) {
        const away = pieces.map((g) => Math.min(...g.flatMap((p) => joined.map((q) => Math.hypot(p.x - q.x, p.y - q.y)))));
        shortest += Math.min(...away);
        joined.push(...pieces.splice(away.indexOf(Math.min(...away)), 1)[0]!);
      }
      expect(missing.reduce((sum, m) => sum + m.length, 0)).toBeCloseTo(shortest, 6);
    }
  });
});
