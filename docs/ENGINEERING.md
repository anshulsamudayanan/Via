# VIA PCB Engine

Package: `services/pcb-engine` (`via_pcb`). Pure Python, depends only on Pydantic.

```python
from via_pcb import parse_pcb

design = parse_pcb("board.kicad_pcb")  # or .brd, or parse_pcb(raw_bytes, filename="board.kicad_pcb")
design.stats.component_count
design.model_dump_json()  # persisted form
```

## Layers of the engine

| Module | Responsibility |
|---|---|
| `parser.sexpr` | Tokenise + build an S-expression tree. Iterative (no recursion limit), never evaluates input, reports line/column on errors. Knows nothing about PCBs. |
| `parser.xmltree` | Read XML into a small tree, strictly: no entities, nothing outside the file, limited nesting, errors with their line. |
| `adapters.base` | `PCBAdapter` contract (`sniff`, `parse`, and whether VIA can write the format) and `AdapterRegistry` (detect by extension + header). |
| `adapters.kicad` | KiCad semantics → normalized model. |
| `adapters.eagle` | EAGLE semantics → normalized model. |
| `adapters.ipc2581` | IPC-2581 semantics → normalized model; its shapes are in `adapters.ipc2581_shapes`. |
| `convert` | A board from another tool in KiCad's terms, and what is different then (see "Converting to KiCad"). |
| `kicad_write` | A new KiCad board, project and rules from the model. Only for converted boards: a KiCad board is edited in its own file (`patch`). |
| `adapters.common` | What adapters share: warnings, object ids, outline, bounds. |
| `models` | The normalized `PCBDesign` model: the only thing the rest of VIA consumes. |
| `geometry` | Pure functions: rotation (Y-down convention), arcs through 3 points, legacy arc conversion, shoelace area, bounding boxes, Edge.Cuts outline assembly. |

## Normalized model conventions

- Millimetres, mm², degrees. Absolute board coordinates (footprint-local coordinates are resolved). Y counts down, as in KiCad, for every format. `source.y_axis` says how the tool that made the file counts it (`down` for KiCad, `up` for EAGLE and IPC-2581).
- Rotations (components, pads) are normalized to `[0, 360)`; positive is counter-clockwise on screen.
- `schema_version` (semver) and `engine_version` are embedded in every design. Current: schema **1.3.0**, engine 0.2.0 (the EAGLE and IPC-2581 adapters added no field, only the pad shape `octagon`, so boards that are stored already aren't outdated). Designs stored with an older 1.x still load (everything added since is optional), and an analysis reads their file again first.
- `source.sha256` and `source.size_bytes` identify the exact input bytes (for a project archive: the `.zip` as uploaded; `source.board_file` and `source.project_files` name the members used).
- **Object identity (1.1):** components, pads, tracks, vias, zones, and (1.3) the board's drawings and texts carry `uuid` (exactly as in the source, `null` when absent: KiCad 5 tracks and vias, pads before KiCad 8) and `id`, a stable reference within the design: the source UUID when present and unique, otherwise a content-derived id (`trk:…`, `via:…`, `fp:…`, `zone:…`, `gfx:…`, `txt:…`; pads `<component id>/pad:<number>`), with `~n` for duplicates. Re-parsing the same file gives the same ids. KiCad's DRC reports objects by UUID, so its findings map onto these ids.
- Fields that a source does not contain are `null`/empty, never zero-filled or guessed.
- `warnings[]` lists everything skipped or suspicious (codes below). Repeated warnings are capped at 5 per code plus a summary line.

## KiCad support matrix

**Validation status.** The adapter has been validated against real KiCad-generated boards
from KiCad **5.1.12, 6.0.11, 7.0.11, 8.0.8 and 9.0.0** (two official demo projects per
release: `pic_programmer`, 2 copper layers, 63 footprints; `video`, 4 copper layers,
189 footprints, ~8k tracks). That is evidence for those releases and board styles, **not a
claim of full KiCad 5–9 compatibility**. Features those boards don't use (blind/micro vias,
keep-out zones, KiCad 9 layer numbering with more than 2 copper layers, custom pad shapes) are
covered only by hand-authored fixtures or not at all.

Accepted file versions: anything that parses. Outside `20171130`…`20250324` a
`old_version`/`new_version` warning is added.

| Data | Extracted | Notes |
|---|---|---|
| Board outline | ✅ | `Edge.Cuts` lines, arcs (modern and legacy centre/angle form), circles, rects, polygons, incl. footprint-level Edge.Cuts. Chained into loops; `closed` flag; area = largest loop − inner loops. Arcs are approximated at 10° steps for area (≈0.01% error). |
| Board dimensions | ✅ | From outline bounding box; falls back to content bounds if no outline (with `missing_outline` warning). |
| Thickness | ✅ | `(general (thickness))`. |
| Layers | ✅ | Index, name, kind (copper, silkscreen, mask, paste, adhesive, fab, courtyard, edge, margin, documentation, user), side, raw type, user name. Classification is by **name** (KiCad 9 renumbered layers), plus the layer **type**: KiCad 5 allowed renaming copper layers (e.g. `top_layer`), so any `signal`/`power`/`mixed`/`jumper` layer is copper; renamed legacy copper layers get their side from the fixed KiCad 5 ordinals (0 front, 31 back). |
| Nets | ✅ | Net table; when absent (expected in KiCad 10), net names are collected from pads. |
| Footprints | ✅ | `footprint` (6+) and `module` (5). Library id, reference, value, other non-empty properties, layer/side, position, rotation, attributes (`smd`, `through_hole`, `dnp`, `exclude_from_bom` …), uuid/tstamp, `locked` (bare token in KiCad ≤ 7, `(locked yes)` in 8+). |
| Pads | ✅ | Number, type (smd, through_hole, npth, connect), shape, absolute position, rotation, size, layers (wildcards like `*.Cu` expanded), net, drill (round / oval slot; the offset moves the copper, along the pad's own axes, and the hole stays at the pad's position), uuid, roundrect ratio, local clearance, solder mask/paste margins and paste ratio, zone connection. Custom pad primitives and chamfer settings are not modelled, except that a square with all four corners cut to a regular octagon is one. |
| Footprint graphics | ✅ | `fp_line/arc/circle/rect/poly` transformed to board space; rotated rects become polygons. |
| Tracks | ✅ | Segments and arcs: start, end, mid, width, layer, net, length (true arc length), uuid, `locked` (a bit of the `status` in KiCad 5, bare token in 6 and 7, `(locked yes)` in 8+). A KiCad 9 track with an open solder mask is read with its copper layer; the mask layer isn't modelled. |
| Vias | ✅ | Position, diameter, drill, layers, net, type (through/blind/micro), uuid, `locked`. KiCad 5 omits the drill when a via uses its net class default: VIA resolves it from the net's class `via_drill` (else `setup via_drill`) and notes `via_default_drill` (found in Stage 2: 750 of 815 vias in the KiCad 5.1 `video` demo had been recorded with drill 0). |
| Zones | ✅ | Net, layers, outline polygon, outline area, filled flag, keep-out flag and rules (tracks, vias, pads, copper pour, footprints: allowed / not allowed), name, uuid, priority, clearance, minimum thickness. Since 1.3 also: cut-outs, `locked`, how it connects to pads, thermal gap and spoke width, what happens to islands, corner smoothing, whether it is hatched, and whether its outline has rounded edges (`arcs`; those are stored as short lines). **Filled copper (1.2):** every island with its layer, its corners to 0.1 µm (stored as steps, so a 180,000-corner pour adds about 0.15 MB) and, for KiCad 5, the pen its edge is drawn with. KiCad's DRC (Stage 2) checks the fills as stored in the file; KiCad 9.0.6's CLI doesn't refill them. |
| Stackup | ✅ | `(setup (stackup ...))`: each layer's name, type, thickness, material, εr, loss tangent; copper finish; dielectric constraints. Only the first sub-layer of a multi-material dielectric is recorded (`stackup_sublayers` warning). No stackup in the file → `null`, never assumed. |
| Board graphics | ✅ | `gr_line/arc/circle/rect/poly` on non-Edge layers, with the net of a drawing on copper (KiCad 8+; schema 1.2); identity, `locked` and rounded polygon edges since 1.3. A file without a fill setting (KiCad 5) is read by KiCad's own rule: polygons are filled unless they are the outline. |
| Board texts | ✅ | `gr_text` (schema 1.3): text as stored (variables such as `${REVISION}` are not replaced), position, rotation, layer, character size, line thickness, bold, italic, alignment, mirroring, font name, `locked`. |
| Design constraints | ✅ with a project archive; ⚠️ board file alone | From the board file: thickness, `pad_to_mask_clearance`, `solder_mask_min_width`, `pad_to_paste_clearance`, legacy in-file net classes (KiCad 5). From a project `.zip` (see below): board-wide minimums, net classes with resolved nets, custom rules. `constraints.rules_source` says which (`board_file` or `project_file`). |
| Dimensions, text boxes, tables, images, targets, barcodes | ❌ | Not read. A `not_shown` note counts them ("2 dimensions stay in the file but aren't shown"), and they stay in the file through every edit. |
| Groups, texts inside footprints other than reference and value, 3D models | ❌ | Not read (no electrical meaning); kept in the file. A group forgets an object that is deleted. |
| Bezier curves (`gr_curve`, `fp_curve`) | ❌ | Skipped with `unsupported_curve` warning. |
| Unknown top-level objects | ❌ | Skipped with `unsupported_object` warning. |

## EAGLE support matrix

Boards of EAGLE 6 and later and of Fusion (`.brd`, XML). VIA reads them and can't write them, so they can be viewed and
checked but not edited or optimized ([CONNECT_ARCHITECTURE.md](CONNECT_ARCHITECTURE.md)).

**Validation status.** Every value of a hand-made board (`via_reference_v9.brd`) is checked against numbers derived by
hand. That board, a real one (Adafruit AHT20) and two of KiCad's own test files were also compared object by object with
KiCad 10.0.9's import of the same files (below). That is evidence for these boards, **not a claim of full
compatibility**: inner layers, blind vias and Fusion's managed libraries are covered only by hand-made examples.

EAGLE's Y axis points up. The model counts down, so a point (x, y) is stored as (x, −y), with `source.y_axis = "up"`;
the web app shows coordinates the way EAGLE does. EAGLE computes some sizes from the board's design rules when it
opens a file. VIA computes them in the same way:

| Data | Extracted | Notes |
|---|---|---|
| Board outline | ✅ | What is drawn on layer 20 (Dimension), on the board and in parts. A slot drawn there as one thick line (the AHT20 board has one) isn't a closed shape, so such an outline is reported as open and its area isn't computed, as for KiCad boards |
| Layers | ✅ | The copper layers of the board's layer setup, and every other layer something is drawn on. EAGLE's own layers get the model's names (1 → `F.Cu`, 2 to 15 → `In1.Cu` and so on, 16 → `B.Cu`, 20 → `Edge.Cuts`, 21 and 25 → `F.SilkS`, 29 → `F.Mask`, 51 → `F.Fab` …), with EAGLE's name as `user_name`. The others keep theirs |
| Signals, elements | ✅ | Name, value, library and package, position, rotation, side, `locked`, attributes, not populated in the current assembly variant (`dnp`). A part on the bottom is mirrored like EAGLE does it: turned first, then flipped |
| Pads with holes | ✅ | Round, square, octagon (exact), long and offset. The diameter is the drawn one or the hole plus the ring of the design rules, whichever is larger; the rules can also set the shape. EAGLE's name of a pad is its number |
| SMD pads | ✅ | Size, roundness from the pad or the rules, solder mask and paste margins from the rules |
| Tracks, vias | ✅ | Straight and curved tracks. Vias with their layers (through or blind) and the ring of the rules on the outer layers. Square and octagonal vias are recorded as round (`via_shape`) |
| Polygons of signals | ⚠️ outline only | Outline, pen, isolation, rank, thermals, orphans, hatch, cut-outs. **EAGLE computes the copper when it opens a board and doesn't store it**, so a net with a polygon isn't reported as unconnected where the polygon could join it |
| Restrict areas (41 to 43) | ✅ | As keep-out areas: no copper, or no vias |
| Holes of the board | ✅ | As parts named HOLE1, HOLE2 … that nobody buys or places (`board_holes`) |
| Drawings, texts of the board | ✅ | Lines, arcs, circles, rectangles, polygons; texts with EAGLE's rule that keeps them readable from below or from the right |
| Net classes | ✅ | Width (a **minimum** in EAGLE, not a default), clearance, drill. Clearances between two classes aren't recorded (`class_clearances`) |
| Design rules | ⚠️ those the model has a field for | Clearance (the smallest of the six between different signals, `clearance_matrix`), track width, ring of vias, drill, hole to hole, copper to edge |
| Stackup | ⚠️ two-layer boards | Thickness of copper and isolation. How EAGLE's lists count the layers of a thicker board isn't documented, so nothing is recorded for those |
| Names, values and other texts of parts, dimensions, frames | ❌ | Not drawn. `not_shown` counts dimensions and frames |
| Line styles, 3D packages, autorouter setup, approved errors, schematics, `.dru` files | ❌ | Not read |
| Files of EAGLE 5 and older | ❌ | A binary format; refused with what to do about it |

**Comparison with KiCad.** `scripts/kicad_import.py` has KiCad 10 import EAGLE boards and compares the two readings
(`tests/engineering/kicad_reading.py`): positions, sizes, angles, nets and layers of parts, pads, tracks, vias and
polygons. KiCad's import of VIA's own board is kept as a fixture, so the test runs without Docker. They agree except for:

- pads of the "offset" kind, which KiCad makes as long as the "long" ones, although EAGLE has a rule of their own for them;
- the ring of the design rules: KiCad uses the diameter in the file also when the rules ask for a larger one;
- octagons, which KiCad writes as chamfered rectangles: the same shape in other words;
- polygon outlines, which KiCad makes larger by half the pen; VIA keeps the line as drawn and records the pen;
- filled rectangles on the silkscreen, which KiCad turns into zones, and restrict areas of parts, which it drops;
- parts without a number in their name: KiCad renames `PWR` to `PWR0`, VIA keeps EAGLE's name.

**Size.** A real board (0.2 MB) takes 0.3 s and 50 MB of memory. An EAGLE file needs about 60 times its size in memory, more
than a KiCad file: 24 MB take 13 s and 1.5 GB, and **a file at the 50 MB upload limit doesn't fit the default 3 GB**. It fails
with "exceeded the CPU or memory limit"; `VIA_PARSER_MEMORY_LIMIT_MB` raises it. Measured with 340,000 and 690,000
tracks added to the reference board.

## IPC-2581 support matrix

IPC-2581 (also DPMX) is the open XML format that design tools export for making a board: `.xml`, `.cvg`, revisions A, B
and C. VIA reads it and can't write it, so such boards can be viewed and checked but not edited or optimized.

**Validation status.** Every value of a hand-made board (`via_reference_c.xml`, valid against IPC's schema for revision C)
is checked against numbers derived by hand. A real board from Altium Designer (`LDO-PCB.cvg`, revision A) is checked
against its file. KiCad can't read the format but writes it, so the same boards were read through both adapters: VIA's own
and the real KiCad 6 to 9 boards, exported by KiCad 9.0.6 and 10.0.9 in revisions B and C (below). Four test boards that the
IPC-2581 consortium published, exported by Cadence Allegro in revision C, were read by hand: up to 18 copper layers, 1,656
parts and 57 MB, one of them rigid-flex. No object is refused, and every net that VIA calls unconnected was looked up in the
file and has no copper that joins it. They have no licence, so they aren't in the repository and no test covers them; what
they taught is tested with small hand-written files. All this is evidence for these tools and boards, **not a claim of full
compatibility**: exporters differ in what they fill in, and the files of Xpedition, PADS, Zuken and others haven't been tried.

An IPC-2581 file says what is on each layer, not which object it belongs to. VIA puts the objects together again: what lies at
one place for the same pin is one pad, with the hole there; a plated hole without a pin is a via. Its Y axis points up, as in EAGLE.

| Data | Extracted | Notes |
|---|---|---|
| Units | ✅ | Millimetres, inches, microns; converted to mm |
| Board outline | ✅ | The profile of the step with its cut-outs. KiCad leaves openings out of the profile; they are taken from the outline layer when it has the same outline |
| Layers | ✅ | Copper in the order of the stackup, whatever the file calls it (`F.Cu`, `In1.Cu` … `B.Cu`, with the file's name as `user_name`); mask, paste, silkscreen, courtyard, assembly and documentation layers by their function and side. A layer that the file doesn't list is shown under its own name (`unlisted_layer`) |
| Stackup | ✅ | Order, thickness, type, material, permittivity and loss tangent from the specifications, thickness of the board. Of several stackups one is shown (`other_stackups`) |
| Nets | ✅ | From the netlist and from the objects. Altium's "No Net" and the names that Allegro makes up for things without a net (`Unused_` and a number) aren't nets. Revision B has fewer characters for names: KiCad writes `/DQ` as `_DQ`, and VIA shows what the file says |
| Parts | ✅ | Reference, package, value, position, rotation, side, height, mounting, not populated (`dnp`); value and description from the parts list. The standard turns a part and then mirrors it, KiCad does the opposite: VIA finds out from where the pads are |
| Pads | ✅ | Round, oval, rectangular, rounded, chamfered and octagonal, also when the file has them as outlines, with rotation, layers, mask and paste margins. The copper of any other shape is drawn and checked exactly, with a rectangle inside it as the pad (`custom`). A pad has one shape in the model: where it differs between copper layers that is the smallest, and the larger ones are drawn on their layer |
| Holes, slots | ✅ | Plated or not, also off the pad's centre. A slot is recorded with its two sizes; one with corners is drawn, but isn't a hole in the model (`hole_shape`). Slots that end inside the board are listed as going through (`slot_depth`) |
| Tracks, vias | ✅ | Lines, arcs and polylines with round ends. Vias with their layers (through, blind, buried) from the drill layer's span. A via has one ring in the model, the smallest: what is larger or not round on a layer, such as a test pad, is drawn there and counts as copper |
| Copper areas | ⚠️ each on its own | The copper as it was poured, with cut-outs. **The format doesn't have the zones it came from**, so each separate area is a zone, without clearance, priority or thermal settings (`poured_copper`) |
| Hatched copper | ⚠️ outline only | How much of it is copper isn't worked out, so what its net misses there is unknown |
| Copper drawn as a negative | ⚠️ outline only | A plane that is described by what is taken away. VIA doesn't compute the rest (`negative_copper`), and what its nets miss is unknown, not "unconnected". Its nets are those of the pins that are joined to it: a thermal relief, or a shape that leaves copper at the edge of the hole. A clearance goes all the way round the hole |
| Exports for assembly or test | ⚠️ outer copper only | Allegro leaves the inner layers and the stackup out of them. The board is shown, `outer_copper_only` says so, and connections aren't checked |
| Drawings | ✅ | Lines, arcs, circles, polygons and the standard's shapes. Texts are lines in this format, so they are drawings here too. Targets, thermals and moirés are counted in `not_shown` |
| Panels, other steps | ⚠️ one board | The board in the panel is read and the copies are named (`panel`, `other_steps`) |
| Design rules, net classes | ❌ | The format has none. `netclass_track_width` and `design_rules_source` are skipped with that reason |
| Test points, impedance and other specifications, approved vendors, wire bonds, bend areas, DfM results, contact data | ❌ | Not read. `not_shown` counts wire bonds, bend areas and stackup zones |
| Files with only a parts list, stackup, solder paste or netlist | ❌ | Refused with what they hold |

**Comparison with KiCad.** `scripts/kicad_ipc2581.py` has KiCad export boards and compares VIA's two readings of each: positions,
sizes, angles, nets and layers of parts, pads, tracks, vias and zones. VIA's reference board gives no difference, with either
version and revision, and the poured copper has the same area. What differs elsewhere comes from the format or from KiCad's export:

- whether zones join a pad solidly or with spokes, and that a pad is an edge connector's, isn't in the format;
- trapezoid pads are any other shape there, and rounded pads with a chamfered corner lose the rounding;
- **KiCad 9 and 10 put the copper of a turned pad with an off-centre hole in the wrong place** (`pads_misplaced`). VIA shows what
  the file says, because that is what a manufacturer gets;
- a track that touches copper of another net gets that net when KiCad exports the board;
- KiCad 9 writes a slot as large as its pad (`slot_size`; right in KiCad 10), so VIA leaves its size out;
- KiCad writes one shape for rectangles on the silkscreen or courtyard of parts that stand at different angles, so some are
  turned wrongly in the file. That can't be seen from the file, so there is no warning.

**Size.** 31 MB take 4.2 s and 0.4 GB, 47 MB take 6.2 s and 0.6 GB (KiCad's export of the video demo, two and three times over), so
files at the upload limit fit the defaults.

## Converting to KiCad

A board from another tool can become a KiCad board, which VIA can edit and optimize and KiCad can check. `via_pcb.convert`
puts the model into KiCad's terms, `via_pcb.kicad_write` writes it, and `via_opt.export.convert_board` reads the file again
and compares everything the model holds with what was meant: a file that doesn't match is never handed out. The result is
in the format of KiCad 8, which KiCad 9 and 10 open too: a project (`.zip`) when the original has design rules, or else the
board alone, because rules that nobody chose would look like the designer's.

Nothing moves: every part, track, via and drawing keeps its coordinates. EAGLE and IPC-2581 count Y upwards and KiCad
downwards, so a board can lie above KiCad's sheet. The same file always converts to the same bytes.

| What | In the KiCad board |
|---|---|
| Copper layers | The same, called as before (`user_name`). KiCad needs an even number, so an odd one gets an empty layer (`empty_layer`) |
| Other layers | KiCad's own where they mean the same, else `User.1` to `User.9` under their old names; what doesn't fit goes to `Cmts.User` (`merged_layers`) |
| Pads | As they are, with holes, rotation, net, mask and paste. Any shape is a custom pad. A pad with other shapes on some layers is several pads of the same number, because KiCad 8 has one shape per pad (`several_pads`). Cut corners aren't kept (`pad_corners`) |
| Rings | KiCad gives a hole a ring on every layer. Where the original has none, the pad is set to have rings on the outer layers and where something joins it |
| Zones of EAGLE | With their clearance, width, rank and thermal settings. KiCad fills them right after the conversion, by the rules of the original. EAGLE's copper goes half the width of the polygon's line further out (`polygon_edges`), and hatched copper gets KiCad's grid (`hatched`) |
| Poured copper of IPC-2581 | Zones that hold exactly the copper of the file (`poured_copper`). When KiCad fills them again, it makes clearances and thermal reliefs anew. Openings with nothing in them, which somebody drew on purpose, are cut-outs of the zone |
| Planes drawn as a negative | A zone all over the board for the net of the plane, without copper until it is filled (`empty_zones`). A plane with several nets gets none, because VIA can't tell where it is split (`split_plane`) |
| Net classes and rules of EAGLE | In the project. EAGLE's widths and drills of a class are the least it allows and KiCad's are what new tracks get, so the least ones are custom rules besides (`least_widths`). A rule that EAGLE doesn't have is 0, so that KiCad's defaults don't come in |
| Keep-out areas | The same. An area in an EAGLE part lets the part's own pads be, as in EAGLE |
| Stackup | With one dielectric between each two copper layers. Left out when thicknesses are missing (`stackup`) |
| Names of the parts | On the fabrication layers. What EAGLE prints next to the parts isn't read, so it isn't there (`part_names`); in IPC-2581 those are drawings and stay |

Whatever is different or missing is said on the new revision (`conversion.notes`), together with what VIA didn't read in the
original (`not_shown`, `panel` and so on). What the converted board shows in VIA is a little less exact in one respect: of a
custom pad VIA draws and checks the rectangle inside it, as for every KiCad board. KiCad's own check has the exact copper.

**Validation.** Real KiCad 6 to 9 boards that are read, written anew and read again are the same in everything the model
holds (`tests/engineering/test_convert.py`). `scripts/kicad_convert.py` has KiCad 9 and 10 open every converted fixture and
one real EAGLE board, count its objects and add up its copper: by net and layer it is the copper that VIA reads in the
original. Expected differences are rings on planes that were drawn as a negative, and a deliberate short in a hand-made
board. The EAGLE boards are also compared with KiCad 10's own import; only the pads differ that differ in the reading (see
the EAGLE matrix). Four Allegro boards with up to 18 copper layers were converted and compared by hand in the same way.

**Size.** An IPC-2581 file of 20 MB takes 5 s and 0.3 GB, one of 57 MB takes 20 s and 0.7 GB, plus the time for KiCad to open it.

## Board viewer (Checkpoint 5)

The web viewer renders `GET /api/v1/pcb/{design_id}/normalized` through its own render model
(`apps/web/lib/pcb/render-model.ts`); the normalized model never changes for rendering.

| Drawn | How |
|---|---|
| Board outline | `Edge.Cuts` graphics (lines, arcs, circles, rects, polygons) |
| Tracks | Segments and arcs (arcs sampled at 8° chords; < 0.003 mm error on the test arc), true widths |
| Pads | Rotated outlines on every copper layer they're on: `circle` as a circle, `oval` as a stadium (a circle when its sides are equal), `roundrect` with its real corner radius (schema 1.1+). `rect` and `octagon` are exact; `trapezoid`, `chamfered_rect`, `custom`, and `roundrect` without a stored ratio are drawn as their rotated bounding rectangle, because their exact outlines aren't in the normalized model |
| Drills | Round and slotted (oval) holes, punched out in the background colour |
| Vias | Annular ring + drill |
| Zones | The copper KiCad filled them with, and the outline at low opacity. A zone without copper in the file shows its outline only |
| Silkscreen, fab, courtyard, mask, paste, user layers | Their graphics, and the board's own texts in a plain typeface of KiCad's size. Text of footprints is not in the model, so it isn't drawn |
| Components | Selection box from the courtyard (falls back to fab/silk graphics, then pads) |

Performance (Chromium, 1440×900): the 8k-track `video` board renders at about 32 ms per
zoom step. Boards with more than 40,000 tracks + pads switch to a snapshot preview while you
zoom or pan and redraw in full detail when you stop (351k tracks: about 31 ms per
interactive frame instead of about 536 ms).

VIA Studio draws the same render model with the same renderer and adds a pickable scene of individual
objects beside it. Its architecture, limits and measurements are in
[STUDIO_ARCHITECTURE.md](STUDIO_ARCHITECTURE.md).

### Loading off the main thread and overlays (Stage 2, Milestone 7)

- **Web Worker.** `lib/pcb/board-loader.ts` loads the board in a Web Worker
  (`lib/pcb/board.worker.ts`). The worker fetches the normalized design (same origin, session cookie),
  parses the JSON and builds the render model there. Only the render model and stats come back, so a
  large board no longer freezes the page while it loads. The parsed design stays in the worker, which
  computes net highlights on request. Without `Worker` (tests, or a worker that fails to start), the
  same code runs on the main thread.
- **Overlays.** `lib/pcb/overlay.ts` and `drawOverlay` in the renderer draw, on top of everything else:
  - a finding's region (its bounding box, dashed, in the severity colour, plus its points);
  - the components it names (outlined);
  - the copper of the nets it names: tracks, vias and pads. Arcs are drawn as two chords through
    their midpoint.

  Selecting a finding zooms to all of this. Geometry comes only from the parsed design and the
  finding's stored region.

## Stage 2 performance (measured)

Measured with `scripts/bench_stage2.py`: each step runs in its own process, and peak memory is that
process's max RSS. The machine is the development container (x86-64, shared CPU). Times are wall clock.
"Parse" is reading the board file; the step column is the work after parsing.

| Board | Size | Tracks | Parse | Analysis (all checks without KiCad DRC) | Optimization (area, manufacturability, placement) | Export (patch + verify) |
|---|---|---|---|---|---|---|
| KiCad `pic_programmer` 9.0 | 0.7 MB | 370 | 0.2 s | 0.06 s | 1.4 s | 0.6 s |
| KiCad `video` 7.0 | 8.5 MB | 7,951 | 2.0 s, 206 MB | 0.6 s | 8.8 s | 4.2 s, 290 MB |
| Stress board | 49.7 MB | 356,940 | 23–27 s, 1.9 GB | 37 s | 135 s, 2.6 GB | 64 s |

Measured again with Studio 5.3. Optimization includes the placement search that came with Phase 3. The analysis now works
out connections with the filled copper, by KiCad's rules; that is most of its time on the stress board (12 s before),
whose nets are in thousands of pieces. A real board takes a second at most, also with nothing routed yet.

- **Stress board.** `scripts/bench_stage2.py --make-stress 47 out.kicad_pcb` builds it by repeating
  the `video` board's tracks and vias 44 times beside the original. It's for timing only; its
  geometry isn't a meaningful design.
- **Studio on large boards**, with a 47 MB panel that has everything real boards have:
  [STUDIO_ARCHITECTURE.md](STUDIO_ARCHITECTURE.md#8-measurements).
- **Export on the 50 MB board.**
  - Before the M8 work: 83 s and 4.7 GB, which failed inside the sandbox's 3 GB limit.
  - The verifier now parses the original once, and the patcher shares that tree with the adapter.
  - It keeps only a compact digest of the expected result before re-parsing the patched file.
  - Run through the real sandbox (`run_exporter`, 3 GB address-space limit), it succeeds in 55 s with 2.2 GB.
  - The export job gets twice the parser time limit (120 s by default).
- **Limits in production.**
  - Parser: 60 s and 3 GB per file (`VIA_PARSER_TIMEOUT_SECONDS`, `VIA_PARSER_MEMORY_LIMIT_MB`).
  - Analysis and optimization jobs: up to parser time + `VIA_ANALYSIS_TIMEOUT_SECONDS` (300 s) +
    120 s; a heartbeat lets the reaper recover a run whose worker died.
  - Uploads: 50 MB.
  - At the upload limit, the slowest step is optimization on dense boards (about 2 minutes). It runs
    in the worker, never in a request.
- **Load test.** `scripts/load_test.py`, run against the Docker Compose stack with one worker:
  - 6 concurrent uploads of the 6.5 MB KiCad 8 `video` board: all accepted in under 2 s each;
    parsing all six took 23 s.
  - 6 analyses started at the same moment, including KiCad 9 DRC: all succeeded in 55 s
    (6.5 per minute).
  - A burst of 5 identical starts produced exactly one run.
  - 5,685 API reads during processing: median 57 ms, p95 81 ms, max 195 ms, no errors.
  - Throughput scales with the number of worker containers; API latency doesn't depend on queue
    length, because the work is in the worker.
- **Board viewer.** The browser loads boards in a Web Worker, and boards with more than 40,000
  tracks and pads use snapshot previews while zooming (see "Board viewer").

## Running inside VIA (Checkpoint 4)

The API never parses in-process. The worker runs `python -I -B -m via_pcb.cli --filename <name>`
in a sandbox (`apps/api/src/via_api/parsing/sandbox.py`): file bytes on stdin, one JSON object
on stdout (`{"ok": true, "design": ...}` or `{"ok": false, "error": {code, message}}`), validated
against `PCBDesign` before anything is stored. See docs/SECURITY.md for the sandbox limits.

### Performance and memory (measured)

| Input | Content | Peak RSS | Time (parse + JSON) |
|---|---|---|---|
| 6.2 MB | KiCad 8 `video` demo: 189 footprints, 7,932 tracks, 808 vias | 160 MB | 1.5 s |
| 45 MB | synthetic: reference board + 351,408 segments | 1.65 GB | 15 s |

Peak memory is roughly **35× the file size** (S-expression tree + Pydantic models + JSON
output). The worker's default limit is therefore 3 GiB (`VIA_PARSER_MEMORY_LIMIT_MB`), which
covers the 50 MB upload limit; larger limits need more memory per worker. Reducing the engine's
memory footprint (streaming tokenizer, slots-based nodes) is future work.

## Real-board validation (Checkpoint 2)

Run `python scripts/fetch_real_fixtures.py` to download the boards (pinned by tag and SHA-256,
listed in `tests/engineering/real_fixtures.json`). They are CC BY-SA 4.0, so they live in the
git-ignored `tests/engineering/real/` folder and are never committed; see
`tests/engineering/fixtures/README.md`. `tests/engineering/test_real_kicad_boards.py` checks:

1. **Counts vs an independent text scan:** footprints, segments, arc tracks, vias, zones and nets counted by regex on the raw file must equal the parser's counts. No warnings, closed outline.
2. **Cross-version stability:** reference designators, copper layer count and bottom-side component count are identical across all five releases. Placement is identical for 7.0 → 8.0 → 9.0. The demos were edited between 5.1 and 7.0, and three footprints (P3, BUS1, POT1) were re-imported from updated libraries in 8.0, with different raw local pad coordinates. These were traced by hand in the raw files.
3. **Electrical consistency:** for every routed pad on a net without a copper zone, a track of the same net must end inside the pad (≥ 99% required; observed 100%). A wrong rotation or pad transform would break this immediately.

### Pad angle investigation

*Question:* is a pad's stored `(at x y angle)` angle absolute (footprint rotation included) or relative?

*Method:* for every pad in a rotated footprint in the ten real boards, compare the stored pad angle with the footprint angle.

*Findings:*
- 100% of pads either equal the footprint angle, or differ by their own intrinsic rotation (e.g. +90° for QFP side pads). The angle is **absolute**.
- In KiCad 5/6 files, a TQFP-100 rotated −90° has 50 pads with **no angle at all**. Those are pads with local +90°, so absolute −90 + 90 = 0, and KiCad omits a zero angle. **A missing angle therefore means 0°, not the footprint angle.** The Checkpoint 1 code fell back to the footprint angle, which was wrong for these pads; fixed and covered by `test_kicad_edge_cases.py` and `test_pad_angles_are_absolute_and_missing_means_zero`.
- Pad *positions* (local coordinates rotated by the footprint angle and translated) are confirmed by the track-endpoint check above, for both top and bottom footprints.
- Bottom-side footprint children are stored pre-mirrored: confirmed indirectly, since bottom-side pads in `video` (103 bottom components) pass the track-endpoint check with rotation + translation only.

### Bugs found by real boards
| Bug | Effect | Fix |
|---|---|---|
| Renamed KiCad 5 copper layers (`top_layer`, `bottom_layer`) classified as `user` | `copper_layer_count = 0`; bottom components reported as top; `*.Cu` expanded to nothing | Copper by layer type; side via the layer table |
| Missing pad angle fell back to footprint angle | Wrong pad orientation for pads whose absolute angle is 0 | Missing angle = 0° |

## KiCad project archives (Stage 2, Milestone 1)

KiCad 6+ stores design rules and net classes in `<name>.kicad_pro` and custom rules in
`<name>.kicad_dru`. Without them, rule checks use KiCad's defaults: on the KiCad 9 `video` demo,
KiCad's own DRC reported 54 false violations without the project file and none with it
(docs/STAGE_2_AUDIT.md §5). So VIA accepts a `.zip` of the project (`via_pcb/project.py`):

- **Board selection:** the only `.kicad_pcb`; with several, the one with a matching `.kicad_pro`; otherwise refused (ambiguous). KiCad's `*-backups/` folders, hidden files and `__MACOSX` are ignored.
- **`.kicad_pro`:** `board.design_settings.rules` → `constraints.rules` (only known keys with the right JSON type; nothing is coerced). `net_settings.classes` → net classes (clearance, track width, via size/drill, microvia size/drill, diff-pair width/gap). Nets are resolved per class from KiCad 6's per-class `nets` lists, KiCad 8's `netclass_assignments`, or KiCad 7+'s `netclass_patterns` (wildcards `*` and `?`, case-sensitive). Unmatched nets go to `Default`.
- **`.kicad_dru`:** each rule's name, condition, layer, severity and constraints. Values are converted to mm only when a unit is written (`mm`, `mil`, `in`, `um`). The raw text is always kept. VIA records custom rules and doesn't evaluate them; KiCad's DRC does (Milestone 3).
- **KiCad 5 `.pro`** (INI) isn't read (`legacy_project_file` warning); a board with no project file gets `missing_project_file`.
- **Safety:** never extracted to disk; at most 5,000 entries; members over 1 MiB with a compression ratio above 200 are refused (zip bombs); encrypted entries, absolute paths, drive letters and `..` are refused; the board may be at most `VIA_MAX_UPLOAD_BYTES` uncompressed (checked from the central directory at upload and again while reading in the sandbox, in case the declared size lies); project/rule files at most 16 MiB.
- **Validation:** real KiCad 6.0–9.0 projects for both demos. KiCad 6 (explicit lists) and 7+ (patterns) resolve to the same classes on each board. (The 8.0 demo re-imported BUS1, after which `+12V` became `unconnected-(BUS1-+12V-PadA2)`, so the boards really differ: `tests/engineering/test_kicad_project.py`.)

## Warning codes

`via_default_drill`, `via_drill_unknown`, `missing_version`, `old_version`, `new_version`, `missing_layers`, `missing_outline`, `open_outline`, `unknown_net`, `unknown_pad_type`, `missing_reference`, `invalid_track`, `invalid_zone`, `invalid_text`, `unsupported_curve`, `unsupported_object`, `not_shown`, `footprint_side`, `stackup_sublayers`; for project archives `missing_project_file`, `legacy_project_file`, `invalid_project_file`, `invalid_rules_file`; for EAGLE and IPC-2581 boards `invalid_object`, `unlisted_layer`, `board_holes`; for EAGLE boards `invalid_layer`, `via_shape`, `missing_rules`, `unknown_pad`, `missing_package`, `clearance_matrix`, `class_clearances`; for IPC-2581 boards `poured_copper`, `negative_copper`, `outer_copper_only`, `pads_misplaced`, `slot_size`, `slot_depth`, `hole_shape`, `via_land`, `plated_holes`, `missing_drill`, `unknown_part`, `duplicate_reference`, `other_stackups`, `panel`, `other_steps`, `unknown_revision`.

A conversion to KiCad has notes in the same form: some of the codes above, `zones_filled` and `zones_not_filled`, and those under "Converting to KiCad", with `fonts`, `no_rules`, `mask_openings`, `pad_openings` and `missing_holes`.

## Errors

- `AdapterNotFoundError` — no adapter recognises the file (wrong extension or header). Message lists supported extensions.
- `UnsupportedFormatError` — recognised but unusable: invalid UTF-8, malformed S-expression or XML (with the line), wrong root node, an EAGLE schematic or library, a file of EAGLE 5 or older, an IPC-2581 file without a board.

## Adding a format

1. Implement `PCBAdapter` in `adapters/<format>.py` (`format_id`, `display_name`, `extensions`, `sniff`, `parse`; `y_axis` when the tool counts Y up). Leave `writable` off: it promises that `via_pcb.patch` can edit the original file.
2. Register it in `adapters/__init__.py:get_registry`.
3. Add fixtures + expected-value tests in `tests/engineering/`, and compare the reading with another program's.
4. Add the support matrix here and the plan's status in [CONNECT_ARCHITECTURE.md](CONNECT_ARCHITECTURE.md).

## Tests

- `tests/unit/pcb_engine/` — parser and geometry.
- `tests/engineering/` — fixtures parsed and checked against **hand-computed** expected values; failure modes.
- Fixture provenance and licences: `tests/engineering/fixtures/README.md`.
