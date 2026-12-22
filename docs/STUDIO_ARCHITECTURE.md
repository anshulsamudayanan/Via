# VIA Studio: architecture

VIA Studio is the native PCB engineering environment (Stage 5). This document records what was found
in the existing system, the decisions that follow from it, and the plan per milestone. Milestone status
is at the end.

## 1. Assessment of the existing system

As it was before Stage 5. What was added since is in sections 3 to 7.

| Area | What exists | Fit for Studio |
|---|---|---|
| PCB model (`via_pcb.models`, schema 1.1) | Millimetres, absolute positions; stable `id` on components, pads, tracks, vias and zones | Good base. Board graphics and outline segments have **no id**; revisions stored with schema 1.0 have `id = null` |
| Parser (`via_pcb.adapters.kicad`) | KiCad 5 to 9, sandboxed | Reused unchanged. It is lossy by design (see 1.1) |
| Change model (`via_opt.changes`) | `Change` = kind, target id, before, after, reason, source. `apply()` returns a new design. Written "for VIA Optimize and later VIA Studio" | The editing operation. Extended, not replaced |
| Export (`via_pcb.patch`, `via_opt.export`) | Edits the **original file** in place, re-parses and compares with `apply()` | The only acceptable save path (see 1.1). Handles existing objects only: no insert, no delete |
| Change sets and revisions | Draft set, apply as a background job, child revision, lineage, compare, rollback | Version history. Two changes to one object are rejected today |
| Viewer (`lib/pcb/*`, `BoardViewer`) | Canvas 2D, Web Worker load, Path2D batches per layer and width | Fast to draw. **Not selectable**: tracks are flattened into width groups with no identity; only component bounding boxes can be picked |
| Analysis, Optimize, Learn, AI | Run per revision, referencing objects by stable id | Reachable from Studio through the same ids (5.5) |

### 1.1 What the model leaves out

Measured on the real KiCad 9 `video` demo (189 components, 2118 pads, 7932 tracks, 808 vias):

| In the file | In VIA's model |
|---|---|
| 1052 text items (silkscreen, fab, properties) | Property values only; text is not placed or drawn |
| 8 filled copper areas, 119,163 points | A `filled` flag only |
| Custom pad primitives, chamfers, trapezoid deltas | The bounding size only |
| Dimensions, groups, images, 3D models | Nothing |

Two consequences:

1. **Studio must never save by regenerating a board from the model.** That would silently delete all of
   the above. Saving stays "patch the original file, then verify by re-parsing".
2. **Connectivity through copper pours can't be computed yet.** Until fills are stored, a pad that is
   connected only by a pour must be reported as "unknown", never as unconnected.

## 2. Boundaries

| # | Boundary | Home | Status |
|---|---|---|---|
| 1 | PCB data model | `services/pcb-engine` `via_pcb.models`; mirrored in `packages/types` | exists |
| 2 | Rendering engine | `apps/web/lib/pcb` (render model, batches) and `apps/web/lib/studio` (scene, overlay) | 5.1 |
| 3 | Editing engine | Operations in `via_opt.changes`, written to the file by `via_pcb.patch` and `via_pcb.footprint_edit`; client document in `apps/web/lib/studio` | 5.2 |
| 4 | Connectivity engine | `via_pcb` (deterministic, server and tests), with a client copy for live feedback | 5.3 |
| 5 | Routing engine | `apps/web/lib/studio` for interaction; the server validates the result | 5.3 |
| 6 | Validation engine | `via_pcb.analysis` and KiCad DRC (`eda-runner`) | exists, wired in 5.5 |
| 7 | Optimization engine | `services/optimization` | exists, wired in 5.5 |
| 8 | AI integration | `services/ai-engine`; may only produce *proposed* changes | exists, wired in 5.5 |

No new service, queue or database is needed.

## 3. Editing (5.2)

**One operation type.** An edit is a `Change`: it names an object by its stable id and says what its state *is*
afterwards. The server reads the value before from the parsed design. A client value is never trusted.

```
gesture, key or typed value
  -> transaction: a label and one or more changes, one undo step
  -> EditHistory: transactions and a cursor -> LiveBoard: what is drawn and picked, at once
  -> DraftSync: the new transactions, in a small request -> the person's draft on the server
save -> one change per object -> patch the original file -> parse it again and compare -> next revision
```

| Decision | Why |
|---|---|
| **Absolute values** | `x` *is* 12.5, never "moved by 2.5". Undoing, replaying a draft and repeating a request can't drift |
| **Undo moves a cursor** | The board is always the revision plus the transactions up to the cursor, worked out per object. No inverse operations to get wrong |
| **The draft is on the server, one per person and revision** | A crash or a closed tab loses nothing that was sent. Every write names the version it started from, so two tabs can't overwrite each other. Rules: [CHANGE_MANAGEMENT.md](CHANGE_MANAGEMENT.md#studio-drafts) |
| **Saving is a change set** | Lineage, comparison, roll-back, follow-up analysis and the download come with it. A board file is stored per save, never per edit |
| **The browser works out an edit by itself** | Dragging can't wait for a server. `component-state.ts` is the counterpart of `footprint_edit.py`; `edit-parity.test.ts` holds both to the same result on every part of every test board. What is written is the server's result alone |
| **Objects keep their place in the scene** | New parts get places behind the others, and removed ones keep theirs. Selection and undo never have to look for an object that has moved in the list |

### What moves with a part

Pads and drawings follow their footprint ([rules, checked against KiCad](CHANGE_MANAGEMENT.md#editing-footprints)).
The copper attached to it can follow too ("Tracks follow moved parts", on by default): vias centred in one of its
pads, and the ends of straight tracks that lie in one of its pads or in such a via, on the same net. They stay
behind when they are locked, are arcs, or are on a layer that the pad leaves in a flip. Nothing is re-routed: a
track that follows is stretched in a straight line, and can end up crossing other copper.

### Connections

After each edit Studio compares the nets it touched with the revision, by the exact shapes of pads, tracks and
vias, and lists what came apart and what touches copper of another net now. It looks at nothing else:

- copper pours are left out, because VIA doesn't keep the fill and KiCad has to fill again anyway;
- clearances aren't checked. That is what DRC is for, after saving.

The connectivity of the whole board is Milestone 5.3.

### Placing footprints

A new part is a copy of one that the revision has: the same footprint, text for text, with identifiers of its own
and the next free reference. **Place** (in the Footprints list) starts it with no nets and no fields; **Duplicate**
keeps value, fields and nets. Neither has a symbol in the schematic. Footprints that the board doesn't use yet
can't be placed: VIA has no footprint library, and importing `.kicad_mod` files isn't built.

### Next

| Gap | Milestone |
|---|---|
| Insert and delete of tracks and vias in the file | 5.3 |
| Ids for board graphics and outline segments; stored zone fills and text (additive schema 1.2) | 5.4 |
| Proposals from Optimize and the AI in a draft, each with an explicit accept | 5.5 |

These need API, database and schema changes, so each is confirmed with the project owner first.

## 4. Canvas architecture

```
Web Worker                         main thread
fetch normalized JSON
  -> buildRenderModel  ----------> base canvas    drawBoard(), then highlighted net and labels
  -> buildScene        ----------> scene          ids, kind, net, layers, bounds, geometry
                                   LiveBoard keeps both up to date with the edits in effect
                                     -> spatial grid -> hit test, box select
                                     -> selection canvas: selected objects
                                     -> pointer canvas: hover, marquee, crosshair
                       StudioController (no React) <-> React panels (useSyncExternalStore)
```

| Decision | Why |
|---|---|
| **Canvas 2D stays** | It already draws the largest boards VIA accepts, and the renderer is behind the render model, so WebGL stays possible. Section 6 has measurements |
| **Three stacked canvases** | Board (with a highlighted net and labels), selection, pointer (hover, marquee, crosshair). Moving the pointer repaints only the last one, whatever the size of the board or the selection. With two canvases, hovering with everything selected cost 466 ms a frame on the stress board; with three it is one 16.7 ms frame |
| **Scene separate from the render model** | The render model merges objects to draw fast; selection needs identity. One structure can't do both well |
| **Scene is a structure of typed arrays** | Moves out of the worker without copying, and hit tests allocate nothing per object |
| **Uniform grid index** | Board objects are small and evenly spread. Rebuilding one is a linear pass, which suits edits better than a packed R-tree. Objects that cover many cells (zones, large footprints) go in a separate list so they don't fill the grid |
| **Exact hit tests** | Distance to the real copper shape (rotated pad, round track end, via ring), not to a bounding box |
| **Controller outside React** | Pointer moves and zooming must not re-render panels, and the interaction logic can be tested without a DOM |
| **No new dependencies** | Panel resizing is a few lines of pointer handling, and the context menu reuses the Radix menu already in `@via/ui` |

**Editing on this canvas.** Parts that are being carried, and the copper that follows them, are taken out of the
base canvas once and drawn on the pointer canvas, so a move repaints only those. After an edit, only the changed
objects are rewritten in the scene, and only the layers they are on are collected again for drawing. The connection
check runs after the edit is on screen (`useDeferredValue`).

### Interaction rules

- **Pick order** at a point: pad, via, track, board drawing, component, zone. The active layer wins within a
  kind, then the smaller object. Clicking again at the same place cycles through what is underneath.
- **Only what is visible can be selected**, and the selection filter can exclude kinds.
- **Box selection:** left to right selects what is fully inside; right to left selects everything touched
  (the KiCad and AutoCAD convention).
- **Snapping** affects the crosshair, the coordinates shown and parts that are being moved. The part under the pointer
  is put on the grid by its anchor, and the others keep their distance to it. Nothing else is ever rounded.
- **Moving:** drag a part that is selected, or press M and click where it goes. Dragging from anywhere else draws a
  selection box. Esc or a right click puts everything back. On a touch screen one finger pans, so parts are moved with
  the Move button and then a finger.
- **Turning and flipping** go around the anchor of a single part, and around the middle of several. They work while
  moving too.
- **A pad stands for its component**: it can't leave its footprint. Pads with the same number are one pin and share
  their net; pads without a number are each their own.
- **Locked parts** aren't moved, turned, flipped or deleted.

## 5. Known limits

- Silkscreen and fab **text is not drawn**; reference designators can be shown as labels.
- **Copper pours are drawn as outlines**, not as filled copper.
- **Custom, trapezoid and chamfered pads** are drawn and picked by their bounding rectangle.
- Board drawings are selected by position in the file, because they have no stable id.
- Revisions stored with schema 1.0 have no object ids. They can be viewed. To edit one, upload the board again.
- **Only components can be edited**, with the tracks and vias attached to them. Tracks, vias, zones, drawings and the
  outline by themselves follow in 5.3 and 5.4.
- **The schematic isn't changed.** *Update PCB from Schematic* in KiCad sets references, values and nets back.
- **Copper pours are out of date after a move** until they are filled again in KiCad (B).
- Only footprints that the board uses can be placed (section 3).
- Some edits are refused when saving, with the reason, because VIA would have to guess: see
  [Editing footprints](CHANGE_MANAGEMENT.md#editing-footprints). The draft is kept.
- KiCad 5 boards have no place for custom fields or BOM settings. A part placed on one isn't selected any more after
  saving, because its identifier in the file is a shorter one.
- iOS Safari sends no long-press menu event, so the object menu doesn't open there. Its editing actions are in the toolbar and
  the properties too. Not tested on a device.

Studio says so where it matters: in the Messages panel, next to the field, or when an action can't be done.

## 6. Measurements

### Viewing (5.1)

In Chromium (headless, software rendering) at 1440 x 900, Next.js development build. `video` is
KiCad 9's demo board. The stress board is that board's tracks and vias copied 44 times
(`scripts/bench_stage2.py --make-stress 47`), a timing board and not a meaningful design.

| | `video` (KiCad 9) | Stress, 49.7 MB |
|---|---|---|
| Objects (tracks) | 11,085 (7,932) | 395,645 (356,940) |
| Open Studio, from navigation to a usable board | 1.2 s | 2.5 s |
| Build the scene (in the worker) | 23 ms | 787 ms |
| Build the spatial index | 3 ms | 42 ms |
| Find what is under the pointer | 3 µs | 3 µs |
| Hover, frame time (median / 95th) | 16.7 / 16.7 ms | 16.7 / 16.8 ms |
| Hover with everything selected | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Pan | 16.7 / 33.3 ms | 16.7 / 16.8 ms, also with the whole board in view |
| Wheel zoom | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Drag a panel edge (the canvas resizes on every step) | 16.7 / 50 ms | 16.7 / 33.3 ms |
| Full redraw when the view settles | not measured | 183 ms, once, whole board in view |
| Select everything | 150 ms, once | 900 ms, once |

Above 40,000 tracks and pads, or 3,000 selected objects, moving the view shows the last full frame scaled, and
the exact drawing follows 140 ms after the movement stops.

### Editing (5.2)

The same browser and boards, Next.js production build. The part is U20, with the board around it in view.

| | `video` (KiCad 9) | Stress, 49.7 MB |
|---|---|---|
| Carry a part, frame time (median / 95th) | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Pick up a part, once | 70 ms | 350 ms |
| Turn it on the way, once | under 50 ms | 280 ms |
| Put it down, once | 60 ms | 400 ms for the longest step, 900 ms until all is drawn |
| Undo, redo or a nudge | 50 to 57 ms | about 400 ms |
| Work out what it did to connections, after it is on screen | under 50 ms | 220 ms |
| Delete | 52 ms | 330 ms |
| Save, until the next revision exists | 5.5 s | 85 s |

On the stress board nearly all of an edit's time is the browser drawing the 100,000 and more tracks of a layer
again. Drawing the board in tiles would avoid that; it is left for 5.6, because boards of that size are rare.
Saving parses three times (the original, the edited file to verify it, and once more to import it), in the
background worker.

Real graphics hardware wasn't available to measure.

## 7. Milestones

| M | Scope | Status |
|---|---|---|
| 5.1 | Studio foundation: workspace, canvas, layers, navigation, object selection, rendering architecture | done |
| 5.2 | Component editing: move, turn, flip, copy, place, delete, properties, fields, nets; draft with undo and redo; saving into the original file | done |
| 5.3 | Routing: ratsnest, tracks, vias, connectivity | planned |
| 5.4 | Outline, zones and fills, more object editing | planned |
| 5.5 | Analysis, Optimize, Learn and AI inside Studio, with approvals | planned |
| 5.6 | Version history, export validation in KiCad, performance, shortcuts, documentation | planned |

Undo, redo and drafts were moved from 5.6 to 5.2: an editor that can't undo isn't usable, and adding history later
would mean rewriting every operation. 5.6 keeps version history, recovery tests and polish.

### What 5.1 consists of

1. `lib/studio/scene.ts`: objects from the parsed design, built in the worker.
2. `lib/studio/spatial-index.ts`, `hit-test.ts`: grid index, exact picking, box selection.
3. `lib/studio/grid.ts`: units, grid sizes, snapping.
4. `lib/studio/controller.ts`: viewport, tools, hover, selection, layers, preferences.
5. `lib/studio/overlay.ts`, `labels.ts` and additive options in `lib/pcb/renderer.ts` (grid under the board, dimmed layers).
6. `components/studio/*`: toolbar, project browser, layers, inspector, bottom panel, canvas.
7. Route `/projects/{p}/designs/{d}/studio` with its own full-width layout and the same session guard.
8. Tests: geometry and picking derived by hand from the reference board; `real-boards.test.ts` on ten KiCad 5.1 to
   9.0 boards (Studio's object counts and per-net lengths must equal the engine's, and every object must be found
   at its own position); one browser test. Section 6 is measured by hand, not in CI.

No API, database, authorization or parser change.

### What 5.2 consists of

1. Engine: `via_pcb/footprint_edit.py` (KiCad's own rules for moving, turning and flipping, plus text, fields, settings
   and nets), `patch.py` (insert, delete, track ends), `outline.py` (a part can draw some of the board edge);
   `via_opt/changes.py` (`edit_component`, `add_component`, `remove_component`, `set_track_ends`, merging to one
   change per object).
2. API: migration `0012`, `services/drafts.py`, four endpoints under `/designs/{id}/draft`. Access rules are unchanged:
   the editor role is needed to write, and a draft is its author's alone.
3. Browser, no React: `lib/studio/component-state.ts` (what an edit does to a part), `edits.ts` (history),
   `live-board.ts` (scene and drawing with the edits in effect), `carry.ts` (parts on their way, with their tracks),
   `new-parts.ts`, `connections.ts`, `editor.ts` (every action), `draft-sync.ts` (the draft on the server).
4. Interface: editable properties (`component-properties.tsx`, `fields.tsx`), notices for what needs a decision,
   history and connection lists, Save with the number of edits, Place in the footprint list, object menu, shortcuts.
5. Tests: `tests/engineering` applies every kind of edit to the real KiCad 5.1 to 9.0 boards and verifies the files;
   `scripts/kicad_compare.py` has KiCad do the same edits and compares; `edit-parity.test.ts` holds the browser to the
   engine's results on 14 boards; `editing.test.ts`, `controller.test.ts`, `draft-sync.test.ts` and `studio.test.tsx`
   cover history, attached tracks, connections, lost answers, two tabs and the panels;
   `tests/integration/test_drafts_api.py` covers the API; `e2e/studio.spec.ts` goes from a drag to the KiCad file.
