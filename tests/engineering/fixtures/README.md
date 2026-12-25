# Engineering test fixtures

Every fixture must have a clear licence that allows redistribution in this
repository. Record provenance here **before** adding a file.

| File | Source | Licence | What it exercises |
|---|---|---|---|
| `via_reference_v8.kicad_pcb` | Hand-authored for VIA (KiCad 8 syntax, file version 20240108) | Same as this repository | Rectangular outline, SMD + THT + NPTH pads, rotated bottom-side footprint, segment + arc tracks, via, filled zone, footprint graphics, setup rule |
| `via_legacy_v5.kicad_pcb` | Hand-authored for VIA (KiCad 5 syntax, file version 20171130) | Same as this repository | `module`/`fp_text`, unquoted tokens, legacy centre/angle arc in the outline, oval drill, in-file net class, unsupported bezier curve |
| `via_features_v9.kicad_pcb` | Hand-authored for VIA (KiCad 9 syntax, file version 20241229) | Same as this repository | Schema 1.1 fields: both `locked` syntaxes (footprints and tracks), `tstamp` vs `uuid`, duplicate UUID and identical uuid-less tracks (id derivation), pad margins/roundrect/zone connection, 4-layer stackup incl. a dielectric with sub-layers, keep-out rules, zone priority/clearance/min thickness. Not electrically meaningful. |
| `via_everything_v9.kicad_pcb` | Hand-authored for VIA, then opened and saved by KiCad 9.0.6 (file version 20241229) | Same as this repository | Editing footprints: one part with every construct a footprint can hold (all text cases, text box, arcs, curve, polygons, pad with a displaced hole, chamfered/trapezoid/custom/NPTH/back-side pads, keep-outs, group, model), a part on the back at an odd angle, a locked part with an outline font and its glyph cache, a board group, four copper layers. Not electrically meaningful. |
| `via_reference_v8.kicad_drc.json` | Output of `kicad-cli pcb drc --format json --severity-error --severity-warning --units mm` (KiCad 9.0.6, official image) on `via_reference_v8.kicad_pcb` (renamed `board.kicad_pcb`; `date` blanked) | Same as this repository (derived from our own board) | Real KiCad DRC report for testing the `kicad_drc` mapping: 2 shorts, 6 clearance, 3 hole clearance, 4 solder mask bridge errors, 4 footprint-library warnings (suppressed as environment checks) |
| `kicad_connectivity.json` | Output of `scripts/kicad_connectivity.py`: `kicad-cli pcb drc` (KiCad 9.0.6, official image) on the real boards below with tracks and vias taken off by the recipes in the file | Same as this repository (counts and digests of KiCad's reports; nothing of the boards) | How many connections each net misses, for VIA's own connectivity in the engine and in the browser |
| `kicad_clearance.json` | Output of `scripts/kicad_clearance.py`: `kicad-cli pcb drc` (KiCad 9.0.6, official image) on the real KiCad 6 to 9 boards below, as they are, with stricter project rules, and with tracks and vias moved and widened by the recipes in the file | Same as this repository (counts and digests of KiCad's reports; nothing of the boards) | Which tracks and vias are too close to something, for the spacing rules of Studio's Route tool |
| `via_reference_v9.brd` | Hand-authored for VIA (EAGLE 9.6.2 syntax) | Same as this repository | The EAGLE adapter: parts turned, at an odd angle and on the bottom, every shape of pad, curved tracks, vias, polygons with a cut-out, restrict areas, board holes, texts with and without `spin`, a layer of the board's own, design rules in several units, net classes |
| `kicad10/via_reference_v9.kicad_pcb` | KiCad 10.0.9's import of the file above (`scripts/kicad_import.py`) | Same as this repository (derived from our own board) | A second reading of the same board, to compare VIA's with. In a folder of its own because it isn't an example of a KiCad board: KiCad 10 writes some objects on a layer `UNDEFINED` that the board doesn't have, and VIA refuses to edit those |

Expected values in `../test_kicad_fixtures.py`, `../test_model_v1_1.py` and `../test_eagle.py` were derived by hand from these
files (see comments in the tests), not copied from parser output.

## Third-party real boards (not committed)

Licence policy (project owner decision, CP2): prefer CC0, CC-BY, MIT, CERN-OHL-P, which may be
committed here with provenance. Copyleft boards (GPL, CC BY-SA, CERN-OHL-S) may be used only
for isolated internal testing: fetched on demand, pinned by SHA-256, documented, never committed
or redistributed.

| Files | Source | Licence | Handling |
|---|---|---|---|
| `pic_programmer_<tag>.kicad_pcb`, `video_<tag>.kicad_pcb` for tags 5.1.12, 6.0.11, 7.0.11, 8.0.8, 9.0.0 | KiCad official demos, `gitlab.com/kicad/code/kicad`, `demos/<project>/<project>.kicad_pcb` at each tag | CC BY-SA 4.0 (per KiCad `LICENSE.README`) | Copyleft: internal testing only. `scripts/fetch_real_fixtures.py` → git-ignored `tests/engineering/real/`. Manifest with SHA-256: `../real_fixtures.json` |
| `adafruit_aht20.brd` | Adafruit AHT20 breakout (EAGLE 9.6.1), from KiCad's test data: `qa/data/pcbnew/plugins/eagle/Adafruit-AHT20-PCB/` at tag 9.0.0, with its `license.txt` | CC BY-SA 3.0 | As above |

Still wanted: permissively licensed (CC0/CC-BY/MIT/CERN-OHL-P) real boards that can be
committed, ideally with blind/micro vias, keep-outs and more than 2 copper layers on KiCad 9.
