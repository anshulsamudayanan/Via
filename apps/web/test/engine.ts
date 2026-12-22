/** VIA's own Python engine, for tests that hold Studio to the same results. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(process.cwd(), "../..");
const python = path.join(root, ".venv/bin/python");
/** Real KiCad 5.1 to 9.0 boards. They are CC BY-SA and never committed: python scripts/fetch_real_fixtures.py */
const real = path.join(root, "tests/engineering/real");
const own = path.join(root, "tests/engineering/fixtures");

const boardsIn = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".kicad_pcb")).map((f) => path.join(dir, f)) : []);

export const realBoards = fs.existsSync(python) ? boardsIn(real) : [];
export const ownBoards = fs.existsSync(python) ? boardsIn(own) : [];
if (process.env.VIA_REQUIRE_REAL_BOARDS && !realBoards.length) throw new Error("Real boards are required here: run scripts/fetch_real_fixtures.py");

/** Runs a Python module or script, and reads the JSON it prints. */
export function engine<T>(args: string[], input?: string): T {
  const out = execFileSync(python, ["-I", "-B", ...args], { input: input ? fs.readFileSync(input) : undefined, maxBuffer: 1 << 28 });
  return JSON.parse(out.toString()) as T;
}
