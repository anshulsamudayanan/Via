# Change management, comparison and export (Stage 2, Milestone 6)

VIA turns explicit design changes into a new revision by **editing the user's original file in
place**. It never regenerates a board from its normalized model, which deliberately leaves things out. The one exception
is a board of another tool that is [converted to KiCad](#converting-a-board-of-another-tool): there is no KiCad file to edit yet.
The exported file is the original upload with only the changed objects' text edited.

## Flow

1. **Change set.** `POST /designs/{id}/change-sets` collects:
   - the changes of *accepted* optimization candidates made for the current revision, and/or
   - changes entered by the user.

   Each change names its target by the stable model id. VIA reads the `before` value from the parsed
   design; it is never taken from the client. VIA rejects:
   - unknown targets (422);
   - invalid values (422);
   - kinds that can't be exported (422, `not_exportable`);
   - two changes to the same object (409, `conflicting_changes`);
   - unaccepted or outdated candidates (409).
2. **Preview.** `GET /change-sets/{id}/preview` gives the metrics before and after, computed by
   applying the changes to VIA's model (`source: "simulated"`). This is not the exported file.
3. **Undo.** While a set is a draft (or failed), any change can be removed, or the set discarded.
4. **Apply.** `POST /change-sets/{id}/apply` queues a `pcb_export` job. It shares the worker
   lifecycle: heartbeat, reaper, retries, `worker_lost`. The job:
   - patches the original upload in the credential-free parser sandbox (`python -I -m via_opt.cli`);
   - verifies the patch (below);
   - has KiCad [fill the zones](#filling-zones) again when copper moved;
   - has KiCad [open the finished file](#opened-by-kicad);
   - stores the result as a new revision with `parent_revision_id = base`;
   - imports it through the normal pipeline.

   A change set applies as a whole or not at all. If any change is refused, the set fails and each
   refused change records why. The one exception is `fill_zones`: when KiCad can't fill the zones, the
   other changes are applied and that one is refused with the reason. Applying needs the base to still be the design's current revision
   (409, `base_not_current`).
5. **Follow-up analysis.** If the base revision had a successful analysis, the same analysis
   configuration (checks, options and profile snapshot, including KiCad DRC when it ran) is queued on
   the new revision.
6. **Compare.** `GET /designs/{id}/compare?base=&head=` compares two revisions:
   - object counts;
   - findings from each revision's latest analysis, matched by fingerprint: introduced, resolved,
     persisting.

   The response notes when the two analyses ran different checks.
7. **Download.** `GET /change-sets/{id}/download` returns the exported file, named
   `<original>-via-r<N>.<ext>`.
8. **Going back.** `POST /change-sets/{id}/rollback` makes the base revision current again. Only the
   current revision's change set can be rolled back. `POST /revisions/{id}/restore` makes any parsed
   revision current, whichever way it came about. Neither deletes anything: the revisions, their findings
   and the change sets stay in the history. Re-importing an already parsed revision (for
   example after a parser upgrade) never changes which revision is current.
9. **History.** `GET /designs/{id}/change-sets` lists change sets newest first.
   `GET /designs/{id}/lineage` lists every revision with its parent, the change set that produced it, and
   how many findings its last analysis has. `PATCH /revisions/{id}` gives a revision a name.

## Converting a board of another tool

VIA can't write EAGLE or IPC-2581 files, so their boards can't be changed. `POST /revisions/{id}/convert` makes a KiCad
board from one, as the design's next revision with the original as its parent. The import job makes the file before it
reads it (`services/conversion.py`), so waiting, retries and `worker_lost` work as for an upload:

- the converter runs in the parser's sandbox and verifies its result ([ENGINEERING.md](ENGINEERING.md#converting-to-kicad));
- KiCad fills the zones when the original has design rules. Without KiCad the zones stay empty, and a note says so;
- KiCad opens the file. One that it can't open isn't stored, and the revision fails with `kicad_cannot_open`.

`conversion.notes` of the new revision says what is different or missing. The original stays as it is; "Make current" goes
back to it. A revision is converted once: asking again answers `409 already_converted` with the revision that has the
board, unless that failed.

## What can be exported

The patcher is `services/pcb-engine/src/via_pcb/patch.py`; next to it `footprint_edit.py` handles footprints,
`track_edit.py` tracks and vias, `zone_edit.py` zones, `drawing_edit.py` drawings and texts, and `layer_edit.py` the
layer table. The values each kind accepts are declared in `via_opt.states`; what a board can take is checked in
`via_opt.changes` and `via_opt.board_objects`.

| Change | Edit made in the file |
|---|---|
| `edit_component` | Any of: position, rotation, side, lock, reference, value, fields, the BOM / position file / DNP settings, pad nets. See [Editing footprints](#editing-footprints) |
| `add_component` | A copy of a footprint that is on the board, behind the last one, in a state of its own. New identifiers throughout, and no link to a schematic symbol |
| `remove_component` | The footprint's text goes, and its id from the board groups that listed it |
| `move_component`, `rotate_component` | The position or the rotation alone (what VIA Optimize proposes) |
| `edit_track` | Any of: start, end, width, layer, net, lock. See [Editing tracks and vias](#editing-tracks-and-vias) |
| `add_track` | A straight track behind the last track or via of the file, written as the board's KiCad version writes it |
| `remove_track`, `remove_via` | The object's text goes, and its id from the groups and tuning patterns that listed it |
| `edit_via` | Any of: position, diameter, drill, net, lock. KiCad 5 vias without a drill get an explicit one when it is set |
| `add_via` | A through via, behind the last track or via |
| `set_track_width`, `set_track_ends`, `move_via`, `set_via_size` | One of these values alone (what VIA Optimize proposes, and older Studio drafts) |
| `set_outline_rect` | All top-level Edge.Cuts graphics are replaced by a rectangle in the file's own style: a copy of its first `gr_rect`, or four copies of its first `gr_line` (layer, width, stroke kept, fresh UUIDs or KiCad 5 tstamps). Refused when the outline includes footprint edges |
| `edit_zone` | Any of: outline, cut-outs, net, layers, name, lock, priority, clearance, minimum width, pad connection, thermal gap and spokes, islands, corner smoothing; for a keep-out area its rules. See [Editing zones](#editing-zones) |
| `add_zone` | A copper zone, or a keep-out area when it comes with rules, behind the last zone |
| `edit_graphic`, `add_graphic` | A line, arc, circle, rectangle or polygon of the board: points, line width, layer, filled, net, lock. On Edge.Cuts it is a piece of the outline. See [Editing drawings and texts](#editing-drawings-and-texts) |
| `edit_text`, `add_text` | A text of the board: text, place, rotation, layer, size, thickness, bold, italic, alignment, mirroring, lock |
| `fill_zones` | The copper of all zones, computed by KiCad for the board with all other changes. See [Filling zones](#filling-zones) |
| `remove_zone`, `remove_graphic`, `remove_text` | The object's text goes, and its id from the groups that listed it |
| `edit_layer` | The name shown for a layer, and the type of a copper layer (signal, power, mixed, jumper) |
| `set_copper_layer_count` | Inner copper layers are added or taken away in front of the back layer. See [Changing the number of copper layers](#changing-the-number-of-copper-layers) |

Targets are found by mapping VIA's stable ids to source nodes in file order, the same order the
adapter assigns ids in. If the object counts don't line up with VIA's parse, the patch is refused.
Numbers are written with up to 6 decimals, trailing zeros trimmed.

For project archives, only the board member is replaced. Every other member keeps its bytes and order.

## Studio drafts

Edits made in VIA Studio are stored on the server as they are made, so a closed tab, a crash or a lost
connection loses at most what hadn't been sent yet. An edit made right before the page is left is sent
while it closes. The board's file is not touched, or copied, until the draft is saved.

- A **transaction** is what one action changed: a label and a list of changes. Values are absolute
  (`x` *is* 12.5, not "moved by 2"), so replaying them can't drift.
- The **cursor** says how many transactions are in effect. Undo and redo only move it. A new edit after
  an undo replaces the undone ones.
- **Saving** merges the transactions in effect into one change per object, reads the values they replace
  from the base revision, leaves out what ends up unchanged, and applies the result as a change set:
  patch, verify, import, new revision. The draft is removed on success and kept on failure.
- A draft belongs to one user and one revision. Two tabs can't overwrite each other: every write names
  the version it started from. The tab that comes second is asked which edits count (`draft_conflict`).
- No draft can be begun on a revision that isn't current any more. A tab that is still open on one says so
  at the first edit (`base_not_current`), not only when it is saved.
- Two people can each have a draft. Whoever saves second is told that the design has a newer revision,
  and nothing is merged silently.
- **Edits to another revision** can be brought over to the current one. `POST /designs/{id}/draft/bring-over` takes the
  edits, the revision they were made on, and answers which of them can be made on the current one, which can't and
  why, and where both sides have changed the same value (`via_opt/rebase.py`). It stores nothing: the browser adds what
  can be made to the draft, as one step. The old draft goes when all of it fits; otherwise it stays until it is discarded.
- **While VIA can't be reached**, or nobody is signed in any more, what hasn't been sent is kept in the browser and sent
  later. Signing out removes it, after a question.
- Limits: 2,000 transactions, 50,000 changes per draft, 10,000 changes per save.

The service is `via_api/services/drafts.py`; the endpoints are in [API_SPEC.md](API_SPEC.md#studio-drafts-stage-5).

## Editing tracks and vias

- **Lock:** KiCad 8 and later write `(locked yes)`, KiCad 6 and 7 a bare `locked` behind the name, and KiCad 5 a
  bit of the track's `(status ...)`. VIA reads and writes all three. KiCad 6 and later ignore the KiCad 5 bit.
- **Net:** written as the number the board's net table gives it, or as "no net". When KiCad opens a board, tracks
  and vias that touch pads of one net only take that net, whatever the file says. Studio doesn't do that
  silently: it shows where different nets touch.
- What VIA doesn't model stays as it is: teardrops, unused layers, tenting, free vias.
- Refused with a reason: moving the ends of an arc; another layer for a track whose solder mask is open; another
  size for a via that has one per layer (KiCad 9 pad stacks); a drill as large as its via; a track without length;
  layers and nets the board doesn't have. New vias go through the whole board: no blind, buried or micro vias.

## Editing zones

- A zone loses its filled copper when anything but its name or lock changes, because the copper would come out
  differently. It is there again after [filling](#filling-zones).
- An outline with rounded edges can be moved as a whole, not reshaped: VIA knows it only as short lines.
- Settings at KiCad's default are left out of the file, as KiCad does. Hatch pattern, border style, teardrop and
  placement settings stay as they are.
- Refused with a reason: an outline that crosses itself or has no area, a cut-out outside the outline, spokes
  narrower than the minimum width, a net for a keep-out area, and what the board's KiCad version can't store: names,
  locks, island settings, several layers, and rules for pads and footprints need KiCad 6.

## Filling zones

VIA doesn't compute fills. KiCad does it, in the [KiCad tool service](ARCHITECTURE.md#5c-kicad-tool-service-stage-2-milestone-3),
and VIA puts the copper into the original file and checks that nothing else changed (`via_pcb.zone_fill`,
`via_opt.export.fill_board`).

**When a save fills the zones:**

- Copper moved, or what copper keeps away from: parts, pads and their nets, tracks, vias, zones, drawings and texts on
  copper, the outline, the number of layers. Names, values, locks and drawings on other layers don't count
  (`via_opt.changes.moves_copper`).
- And a zone was filled before, or a copper zone was drawn or changed. A board whose zones were left unfilled stays so.
- And VIA knows the clearances: from the project file (`.kicad_pro`) in an uploaded archive, or from a KiCad 5 board,
  which has them itself. A KiCad 6 or later board on its own doesn't. KiCad would take its default clearances for it,
  which may be less than the board needs, so there the zones are filled only when the draft or change set has a
  `fill_zones` change, which is what "Fill zones" in Studio adds.

All zones are filled, as with B in KiCad. The result of the change set says what happened (`zones`: `null` when there was
nothing to do, or `filled` with KiCad's version and the source of the rules, or the reason why not). A save never fails
because of the zones: without KiCad their copper stays as it was, changed and new zones have none, and the result says so.

**For a draft** the worker does the same without saving: it makes the edited file, has KiCad fill it, and hands the
copper to the browser that asked.

**KiCad 5 boards:** KiCad 5 draws the edge of a fill with a pen as wide as the zone's minimum width, and takes a pad as
connected when its centre is in the copper. The copper is stored smaller by half of that width, and runs on under the
pads it reaches, so that KiCad 5 shows the shape KiCad 9 computed and finds the same connections.

Teardrops are zones too and get filled, but their shape doesn't follow a track that moved: KiCad makes them anew when it
fills zones itself.

## Editing drawings and texts

- What VIA doesn't model stays: dash patterns, mask margins, knockout, line spacing.
- KiCad 5 stores an arc as centre, start and angle, has no rectangles, and fills every polygon that isn't part of the
  outline. VIA writes it that way and refuses what it can't store. Drawings can be locked since KiCad 6, texts since
  KiCad 7, and a drawing can have a net since KiCad 8.
- A drawing that moves from or to the outline goes behind all other drawings in the file.
- The glyphs KiCad stores for a text in a TrueType font are dropped when the text changes. KiCad draws them again.

## Changing the number of copper layers

- Layers come in pairs, 2 to 32. New ones go in front of the back layer; the layers that are there keep their name and
  place. Only the last inner layers can go, and only when nothing is on them: VIA looks at the design and searches the
  file itself, so that objects it doesn't show are found too.
- A stackup in the file follows with as little change as possible: new layers split the last dielectric into equal
  parts, with 0.035 mm of copper each, and removed ones give their thickness back to it. The board stays as thick as
  it is. Whether a manufacturer offers such a stackup is for the designer to check.
- Refused: a last dielectric made of several sheets, or one too thin to split.

## Editing footprints

Moving a part is more than changing one coordinate. The rules below are KiCad's own, for its Move,
Rotate and Flip commands:

- Pads, texts and drawings are stored relative to the footprint and follow by themselves. Pad and text
  *angles* are absolute and turn with the part. Keep-out zones inside a footprint and the glyph cache of
  outline fonts are stored in board coordinates: keep-outs are carried point by point, the cache is
  moved, or dropped after a turn (KiCad rebuilds it).
- A flip mirrors the part about its own X axis: local Y changes sign, F.* and B.* layers swap, text is
  mirrored on layers that have a side. Inner copper layers are counted from the other side, which is
  what happens physically and what KiCad 8 does; KiCad 9.0 leaves inner layers alone.
- Text marked "keep upright" that would end up upside down is turned by 180° and its justification
  swapped, so it stays in place and readable.

Refused with a reason, never approximated:

- moving, turning or flipping a footprint that contains a dimension, a picture, a table or anything
  VIA doesn't know;
- flipping a footprint with pads that have a different shape per layer (KiCad 9 pad stacks), or with
  drawings on a KiCad 9 user layer that is assigned to one board side;
- fields and BOM settings on a KiCad 5 board, and "do not populate" before KiCad 8: the format has no
  place for them;
- fields the schematic or the library owns (`Footprint`, `Sheetname`, `ki_*`...);
- a net on a pad without copper: KiCad drops it when it opens the file.

VIA edits the board only. KiCad's *Update PCB from Schematic* would set a changed reference, value or
net back to what the schematic says.

### Checked against KiCad

`scripts/kicad_compare.py` has KiCad perform the same operations with its own code, opens VIA's file in
KiCad and compares the two: position, copper shape, text placement and justification, drawings,
keep-outs, layers and nets, to within 3 nm, and every number of every track and via exactly. Over the
fixture that holds every construct and the ten real boards (KiCad 5.1 to 9.0), 97,598 edits give 0
differences with KiCad 9.0.6. With `--open`, KiCad 5.1.5, 6.0.2, 7.0.11, 8.0.9 and 9.0.6 open VIA's edits of
the boards made for them and read the same parts, pads, tracks, vias and nets. The same run edits, adds and removes
zones, keep-out areas, drawings and texts, renames layers and changes their number, and each KiCad version reads every
corner, setting, layer and the stackup as VIA wrote them. The script needs Docker, so it is run by hand when one of the
`*_edit.py` modules changes, not in CI.

## Opened by KiCad

KiCad 9 opens every file that VIA stores, in the `eda` service (`via_eda/open_board.py`), and counts its parts, pads, tracks,
vias, zones, nets and copper layers.

- **After a save**, before the result is stored: if KiCad can't open it, but opens the file it was made from, the change set
  fails with `kicad_cannot_open` and there is no new revision. If KiCad can't open the original either, the edits aren't to
  blame, and the save goes on.
- **After an upload:** a file that KiCad can't open is still shown when VIA can read it, with a warning.
- Different counts never stop anything. They are kept with the revision (`kicad` in its answer) and said where versions are listed.
- Without the service, when it is too busy, or when a board takes longer than its limits, nothing is claimed: `kicad` is null,
  and the version says that KiCad hasn't opened the file.

This is about whether a file is valid KiCad. That it says what it should is the next section.

## Verification

`via_opt.export.export_changes` parses the patched board again and compares it with
`apply(original, changes)`:

- everything `edit_component` can set, for every component: position, rotation, side, lock, reference,
  value, fields, settings, and each pad's position, angle, layers and net; plus the points and layers
  of its drawings;
- every track (width, ends, layer, net, lock);
- every via (position, diameter, drill, layers, net, lock);
- every zone (corners, cut-outs, layers, net, settings, rules, lock), drawing and text of the board;
- the layer table and the stackup;
- the copper of zones, when KiCad has filled them;
- outline bounding box and closure;
- object counts.

Tolerance is 0.1 µm, and 0.001° for angles. Any mismatch fails the export
(`export_verification_failed`). VIA never hands out a file it hasn't verified.

The tests:

- An empty change set reproduces every test board byte for byte. These are the fixtures plus the real
  KiCad 5.1, 6, 7, 8 and 9 demo boards, up to 8.5 MB.
- Every kind of change is applied to every real board and verified: in one go to all parts, plus
  copies, a removal and a track end.
- For moves and sizes, the line diff stays within the edited objects.
- `tests/integration/test_drafts_api.py` goes from the edits a browser sends to the KiCad file that comes
  out, and covers undo, repeated and conflicting writes, refusals, failed saves, newer revisions, and
  that one person's draft stays out of everybody else's reach.
- `tests/engineering/test_zone_fill.py` compares the copper in the file with text written by hand for KiCad 5, 7 and 9,
  and lists what makes filling necessary. `tests/integration/test_zone_filling.py` saves and fills drafts with a
  stand-in for KiCad. `scripts/kicad_fill.py` uses KiCad itself: it fills real boards through the service, and the
  KiCad version each board is from opens the result. It finds the same copper and no missing connection in both demo
  boards of KiCad 5.1, 6, 7, 8 and 9.
- `apps/web/lib/studio/edit-parity.test.ts` edits every part of every test board in the engine and in the
  browser's code, and compares the two: what is shown has to be what is written.
- `tests/unit/optimization/test_rebase.py` and `tests/engineering/test_rebase_real.py` bring edits over to a board that
  somebody else has changed, on real boards of KiCad 5.1 to 9: what is refused is what isn't there any more, and
  everything else means what it meant.
- `edit-parity.test.ts` also compares the edited board with the saved one, and expects no difference, and with the one before
  (KiCad 6 to 9), and expects what was edited and nothing else.
- `apps/web/e2e/studio.spec.ts` drags, turns, edits, places, reloads and saves in a browser, then downloads
  the file and compares everything it didn't touch with the original, character for character.

## Data

Migration `0008` adds:

- `change_sets` (base/result revision, export run, status `draft|applying|applied|failed|rolled_back`,
  result, error, who/when for apply and rollback);
- `design_changes.change_set_id`, `origin_candidate_id`, `status` (`proposed|applied|refused`) and
  `status_reason`, with a CHECK that a change belongs to exactly one candidate or change set;
- `design_revisions.parent_revision_id`;
- `pcb_export` as an `analysis_runs.kind`.

Migration `0012` adds `design_drafts` and `draft_transactions` for Studio. Migration `0013` adds
`design_revisions.name` and `design_revisions.kicad` (what KiCad found in the file).

## Not done

- Exporting to formats other than KiCad.
- Teardrops that follow an edited track (see [Filling zones](#filling-zones)).
