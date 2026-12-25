# VIA Connect: architecture

VIA Connect opens VIA to boards from other PCB tools. This document records what was found in the existing
system, the decisions that follow from it, and the plan per checkpoint. Checkpoint status is at the end.

## 1. Assessment of the existing system

As it was before Connect.

| Area | What exists | Fit for other formats |
|---|---|---|
| Adapters (`via_pcb.adapters`) | One contract (`sniff`, `parse`) and a registry; KiCad is the only one | Good. A format is one class. Nothing outside the adapter looked at the file |
| PCB model (`via_pcb.models`, schema 1.3) | Tool-independent, but its layers are called what KiCad calls them (`F.Cu`, `Edge.Cuts`) | Kept. The names are VIA's own vocabulary by now; what the tool calls a layer is in `user_name` |
| Import, sandbox, storage | By format id, with the adapter's name and extensions | Reused unchanged |
| Checks (`via_pcb.analysis`) | Run on the model | Reused. Some texts named KiCad's layers, and `netclass_track_width` took KiCad's meaning of a class for granted |
| KiCad's DRC, opening and filling (`eda-runner`) | On the uploaded file | Only for KiCad boards. Nothing said so |
| Studio edits, change sets, Optimize | Patch the **original file** and verify it by reading it again | Only for formats that VIA can write. Nothing said so either |
| Web app | Showed "KiCad" as the format of every board | Labels, and what is offered for which board |

So the import side needs one adapter per format, and everything that *changes* a board needs a second, much larger
part per format: a patcher that edits the original file without losing what VIA doesn't read (for KiCad that is
`patch.py`, `footprint_edit.py`, `track_edit.py`, `zone_edit.py`, `drawing_edit.py` and `layer_edit.py`).

## 2. Decisions

1. **Reading comes first, writing is a property of the format.** Every adapter says whether VIA can write its
   format (`PCBAdapter.writable`). KiCad: yes. All others: no, until somebody writes and verifies a patcher.
2. **One rule for boards that VIA can't write: they can be looked at, searched, compared and analysed, but not
   changed.** The API refuses drafts, change sets and optimization runs with `409 format_read_only` in the service
   layer, so the rule doesn't depend on the web app. Optimize is refused as well, although it could compute
   something: a proposal that nobody can apply isn't worth the run.
3. **The model keeps its conventions.** Y points down, angles are counter-clockwise, layers have VIA's names. An
   adapter converts. How the tool counts is recorded (`source.y_axis`, `user_name`), and the web app shows
   coordinates and layers the way the tool does, so a finding can be looked up there.
4. **What a format doesn't hold stays empty and is said.** EAGLE doesn't store the copper of its polygons, so what
   a net with a polygon still misses is "unknown", not zero and not "unconnected".
5. **KiCad says nothing about other tools' boards.** Its DRC is skipped with the reason. It isn't run on a
   copy that is converted for that: the findings would be about the conversion. Once somebody has converted a board, the
   result is a KiCad board like any other, and is checked as one.
6. **An adapter is held to a second reader.** Hand-derived tests say what the numbers must be; besides, the
   reading is compared object by object with another program's reading of the same file
   (`scripts/kicad_import.py` for EAGLE: KiCad 10's importer). Where no such program is at hand, the same board is read
   through two adapters (`scripts/kicad_ipc2581.py`). Differences are explained or fixed.
7. **No schema bump for checkpoint 1.** No field was added, only a new value of a free-text one (`octagon` for
   `Pad.shape`). A bump would mark every stored board as outdated and read it again for nothing. The same for
   checkpoint 2.
8. **A file is shown as it is, also where the tool that wrote it made a mistake.** An IPC-2581 file is what a manufacturer
   gets. When KiCad's export puts copper in the wrong place, correcting it would hide the one thing worth knowing; VIA
   shows it there and says so.

9. **Converting is VIA's own work, and a one-way move that people decide on.** KiCad 10 can import EAGLE, but not
   IPC-2581, and it is a 3.5 GB image; one writer from VIA's model serves every format, also those to come, and is
   proven on real KiCad boards by writing them anew. The board becomes the next revision of the same design, so the
   original stays, can be compared with and restored. Whatever is different or missing is listed on that revision. This is
   the one case in which VIA writes a board from its model: a KiCad board is always edited in its own file.
10. **A converted board doesn't move and doesn't get rules that nobody chose.** Coordinates stay, so the two revisions can be
   compared object by object. A board whose format has no rules comes without a KiCad project, and VIA doesn't fill its
   zones on its own.

## 3. Formats

| Format | File | Why | Effort and risk |
|---|---|---|---|
| **EAGLE** (6 and later, Fusion) | `.brd`, XML with a published DTD | Autodesk announced the end of EAGLE's sale and support for 7 June 2026. Its boards stay behind and need a tool that opens them | Small. Documented and textual |
| **IPC-2581** | `.xml`, `.cvg`; one open standard | Most larger tools can export it, KiCad 8 and later too. One adapter opens VIA to all of them | Medium. The standard is large and exporters differ in what they fill in |
| **Altium** | `.PcbDoc`, a binary OLE file | The most used commercial tool | Large. Not documented by Altium; what is known comes from other projects' work |
| **ODB++** | `.zip`/`.tgz` of a folder tree | What manufacturers get | Large. A freely available specification under its own licence terms, many files per board |

EAGLE 5 and older wrote a binary format with the same extension. Those files are recognised and refused with what to
do: save them with EAGLE 6 or later, or with Fusion.

## 4. What the owner has to decide

- **Which format comes next:** Altium's `.PcbDoc`, or ODB++. See the table above for effort and risk.
- **Names printed next to EAGLE parts.** VIA doesn't read them, so a converted board has the names of its parts only on the
  fabrication layers. To keep them, the model needs the texts of parts, which is a schema bump (1.4): every stored board is
  read again when somebody opens it.
- **Writing EAGLE files** would keep people in their tool, but the tool is at its end. Not recommended.

## 5. Checkpoints

- **C1: foundation and EAGLE ✅**
  - `PCBAdapter.writable` and `y_axis`; `format_name`, `writable` and `y_axis` on revisions; `409 format_read_only`.
  - EAGLE adapter with a strict XML reader (`via_pcb.parser.xmltree`). What it reads:
    [ENGINEERING.md](ENGINEERING.md#eagle-support-matrix).
  - Checks: octagonal pads measured exactly, `netclass_track_width` 1.1.0 and `copper_islands` 1.2.0 say the right
    thing about boards that aren't KiCad's, and texts call layers what the tool calls them.
  - Web: uploads name both formats; an EAGLE board opens in Studio to look at and check, with the reason why it can't
    be edited; coordinates as in EAGLE.
  - Not done: schematics, EAGLE projects as an archive, Fusion's `.f3z`, custom design rule files (`.dru`).
- **C2: IPC-2581 ✅**
  - Adapter for revisions A, B and C. What it reads: [ENGINEERING.md](ENGINEERING.md#ipc-2581-support-matrix).
  - Read and compared: VIA's hand-made board, a real one from Altium Designer, and the real KiCad 6 to 9 boards as KiCad
    9.0.6 and 10.0.9 export them, against VIA's reading of the KiCad files. Four Allegro boards of the IPC-2581 consortium
    were read by hand; they have no licence, so no test covers them.
  - Checks: `netclass_track_width` 1.1.1 says that the format has no net classes. `copper_islands` 1.3.0 is skipped when a
    file has the outer copper only, as Allegro's exports for assembly.
  - Web: uploads name the format; Studio says of a zone what the file says, which for poured copper is only its shape.
  - Not done: the files of Xpedition, PADS and Zuken haven't been tried, planes drawn as a negative aren't computed, panels
    are shown as one board.
- **C3: converting to KiCad ✅**
  - `via_pcb.convert` and `via_pcb.kicad_write`, verified by `via_opt.export.convert_board`: what becomes of what is in
    [ENGINEERING.md](ENGINEERING.md#converting-to-kicad).
  - `POST /revisions/{id}/convert` makes the next revision in the background, in the parser's sandbox. KiCad fills the
    zones if the original has rules, and opens the result; a board that it refuses isn't stored. Migration `0014`.
  - Web: "Convert to KiCad" on the design's page and in Studio, with what is different on the new revision.
  - Along the way: pads that an IPC-2581 file has as outlines of a rectangle, oval or circle are read as those (Allegro writes
    most pads like that), and openings in the solder mask that differ by the rounding of inches are recognised.
  - Not done: names printed next to EAGLE parts (see section 4), the split of negative planes, and going back to the
    original's format.
- **C4: Altium `.PcbDoc`**. KiCad 10 imports it, so it can be compared like EAGLE.
- **C5: ODB++**. KiCad 9.0.6 exports it, so it can be compared like IPC-2581.

Each checkpoint needs a real board with a clear licence, tests with hand-derived values, a second reader to compare
with, and an update of the support matrix.
