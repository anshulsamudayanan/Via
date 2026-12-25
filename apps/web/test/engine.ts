/** VIA's own Python engine, for tests that hold Studio to the same results. */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { PCBDesign } from "@via/types";

const root = path.resolve(process.cwd(), "../..");
const python = path.join(root, ".venv/bin/python");
/** Real KiCad 5.1 to 9.0 boards. They are CC BY-SA and never committed: python scripts/fetch_real_fixtures.py */
const real = path.join(root, "tests/engineering/real");
const own = path.join(root, "tests/engineering/fixtures");

const boardsIn = (dir: string, extension = ".kicad_pcb") => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(extension)).map((f) => path.join(dir, f)) : []);

export const realBoards = fs.existsSync(python) ? boardsIn(real) : [];
export const ownBoards = fs.existsSync(python) ? boardsIn(own) : [];
/** EAGLE and IPC-2581 boards: VIA's own, and real ones. They can be looked at, but not edited. */
export const viewOnlyBoards = fs.existsSync(python)
  ? [...boardsIn(own, ".brd"), ...boardsIn(real, ".brd"), ...boardsIn(own, ".xml"), ...boardsIn(path.join(own, "kicad_ipc2581"), ".xml"), ...boardsIn(path.join(own, "altium"), ".cvg")]
  : [];
/** Those with a project file, which has their rules and net classes. Their objects have lasting ids. */
export const projectBoards = realBoards.filter((f) => fs.existsSync(f.replace(/pcb$/, "pro")));
if (process.env.VIA_REQUIRE_REAL_BOARDS && !projectBoards.length) throw new Error("Real boards are required here: run scripts/fetch_real_fixtures.py");

/** Runs a Python module or script, and reads the JSON it prints. `input`: a file for it to read, or what is in one. */
export function engine<T>(args: string[], input?: string | Buffer): T {
  const out = execFileSync(python, ["-I", "-B", ...args], { input: typeof input === "string" ? fs.readFileSync(input) : input, maxBuffer: 1 << 28 });
  return JSON.parse(out.toString()) as T;
}

/** One of `projectBoards`, read together with its project file. */
export const parseProject = (board: string): PCBDesign => engine([path.join(process.cwd(), "test/parse_project.py"), board]);
