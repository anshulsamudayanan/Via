import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { PCBDesign } from "@via/types";
import { describe, expect, it } from "vitest";

import { buildRenderModel } from "@/lib/pcb/render-model";

import { objectsAt, objectsIn } from "./hit-test";
import { buildScene, KIND } from "./scene";
import { SpatialIndex } from "./spatial-index";

/*
 * Real KiCad 5.1 to 9.0 boards, parsed by VIA's own engine. They are CC BY-SA and never committed:
 *   python scripts/fetch_real_fixtures.py
 * The engine counts objects and totals per net in Python; Studio builds its scene separately in TypeScript,
 * so the two have to agree. (tests/engineering checks the engine's counts against the raw files.)
 */
const root = path.resolve(process.cwd(), "../..");
const dir = path.join(root, "tests/engineering/real");
const python = path.join(root, ".venv/bin/python");
const boards = fs.existsSync(dir) && fs.existsSync(python) ? fs.readdirSync(dir).filter((f) => f.endsWith(".kicad_pcb")) : [];
if (process.env.VIA_REQUIRE_REAL_BOARDS && !boards.length) throw new Error("Real boards are required here: run scripts/fetch_real_fixtures.py");

type WithTotals = PCBDesign & { net_stats: { name: string; pad_count: number; track_count: number; via_count: number; track_length: number }[] };

function parse(file: string): WithTotals {
  const out = execFileSync(python, ["-I", "-B", "-m", "via_pcb.cli", "--filename", file], { input: fs.readFileSync(path.join(dir, file)), maxBuffer: 1 << 28 });
  const result = JSON.parse(out.toString()) as { ok: boolean; design: WithTotals };
  if (!result.ok) throw new Error(`${file} didn't parse`);
  return result.design;
}

describe.skipIf(!boards.length)("real KiCad boards", () => {
  it.each(boards.length ? boards : ["(not fetched)"])("%s: every object is in the scene, can be picked, and adds up", (file) => {
    const design = parse(file);
    const model = buildRenderModel(design);
    const scene = buildScene(design, model);
    const index = new SpatialIndex(scene);
    const count = (k: keyof typeof KIND) => scene.kind.filter((v) => v === KIND[k]).length;
    const { stats } = design;
    expect([count("component"), count("pad"), count("track"), count("via"), count("zone")]).toEqual([
      stats.component_count, stats.pad_count, stats.track_count, stats.via_count, stats.zone_count,
    ]);
    expect(new Set(scene.ids).size).toBe(scene.count);

    const totals = new Map(scene.nets.map((n) => [n.name, n]));
    for (const s of design.net_stats) {
      if (!s.name) continue; // KiCad's "no net"
      const n = totals.get(s.name)!;
      expect([s.name, n.pads, n.tracks, n.vias]).toEqual([s.name, s.pad_count, s.track_count, s.via_count]);
      expect(Math.abs(n.length - s.track_length)).toBeLessThan(1e-3);
    }

    // Pointing at an object's own position, with no tolerance, always finds it.
    const missed: string[] = [];
    for (let i = 0; i < scene.count; i++) {
      const source = scene.source[i]!;
      const positions: Partial<Record<number, () => { x: number; y: number }>> = {
        [KIND.pad]: () => design.components[scene.source[scene.parent[i]!]!]!.pads[source]!.position,
        [KIND.via]: () => design.vias[source]!.position,
        [KIND.track]: () => design.tracks[source]!.mid ?? design.tracks[source]!.start,
        [KIND.zone]: () => design.zones[source]!.outline[0]!,
        [KIND.component]: () => ({ x: (scene.bounds[4 * i]! + scene.bounds[4 * i + 2]!) / 2, y: (scene.bounds[4 * i + 1]! + scene.bounds[4 * i + 3]!) / 2 }),
      };
      const at = positions[scene.kind[i]!]?.();
      if (at && !objectsAt(scene, index, at.x, at.y, 0.001, () => true).includes(i)) missed.push(`${scene.kind[i]}:${scene.labels[i]}`);
    }
    expect(missed).toEqual([]);

    // A box around everything holds everything; pads go with their component.
    const all = objectsIn(scene, index, index.extent!, true, () => true);
    expect(all).toHaveLength(scene.count - count("pad"));
  }, 60_000);
});
