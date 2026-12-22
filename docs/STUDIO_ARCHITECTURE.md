# VIA Studio: architecture

VIA Studio is the native PCB engineering environment (Stage 5). This document records what was found
in the existing system, the decisions that follow from it, and the plan per milestone. Milestone status
is at the end.

## 1. Assessment of the existing system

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
| 3 | Editing engine | Operations in `via_opt.changes`; client document in `apps/web/lib/studio` | 5.2 |
| 4 | Connectivity engine | `via_pcb` (deterministic, server and tests), with a client copy for live feedback | 5.3 |
| 5 | Routing engine | `apps/web/lib/studio` for interaction; the server validates the result | 5.3 |
| 6 | Validation engine | `via_pcb.analysis` and KiCad DRC (`eda-runner`) | exists, wired in 5.5 |
| 7 | Optimization engine | `services/optimization` | exists, wired in 5.5 |
| 8 | AI integration | `services/ai-engine`; may only produce *proposed* changes | exists, wired in 5.5 |

No new service, queue or database is needed.

## 3. Editing operations (design for 5.2 onwards)

**One operation type.** An edit is a `Change`: it names a stable target id and holds the value before and
after. The server always reads `before` from the parsed design. A client value is never trusted.

```
gesture (drag, rotate, route)
  -> transaction: one or more Changes, one undo step
  -> applied to the client document (instant feedback)
  -> appended to the draft change set (small request, not a board file)
save -> collapse to one net change per target -> patch original file -> verify -> child revision
```

- **Undo and redo.** Each Change is its own inverse (swap before and after). The history is a list of
  transactions with a cursor.
- **Recovery.** The draft lives on the server, so a closed tab or a crash loses at most the request in
  flight. Reopening replays base revision + draft.
- **Versions.** A saved draft becomes a revision through the existing pipeline: lineage, compare and
  rollback come for free. Board files are stored per save, never per operation.
- **AI and Optimize** produce the same Change type with `source` set. They enter as proposals and need an
  explicit accept.

Gaps to close, each in the milestone that needs it:

| Gap | Milestone |
|---|---|
| Ordered operations with several changes per target, collapsed on save (today: 409 `conflicting_changes`) | 5.2 |
| New change kinds: component side, properties; add and remove footprints | 5.2 |
| Patcher insert and delete of top-level nodes (tracks, vias) | 5.3 |
| Ids for board graphics and outline segments; stored zone fills and text (additive schema 1.2) | 5.4 |

These need API, database and schema changes, so each is confirmed with the project owner first.

## 4. Canvas architecture (5.1)

```
Web Worker                         main thread
fetch normalized JSON
  -> buildRenderModel  ----------> base canvas    drawBoard(), then highlighted net and labels
  -> buildScene        ----------> scene          ids, kind, net, layers, bounds, geometry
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

**Editing on this canvas (5.2).** While dragging, the moved objects are drawn on the overlay and hidden from
the base. On drop, only the batches of the layers they touch are rebuilt.

### Interaction rules

- **Pick order** at a point: pad, via, track, board drawing, component, zone. The active layer wins within a
  kind, then the smaller object. Clicking again at the same place cycles through what is underneath.
- **Only what is visible can be selected**, and the selection filter can exclude kinds.
- **Box selection:** left to right selects what is fully inside; right to left selects everything touched
  (the KiCad and AutoCAD convention).
- **Snapping** affects the crosshair and the coordinates shown. Object positions are never rounded.

## 5. Known limits

- Silkscreen and fab **text is not drawn**; reference designators can be shown as labels.
- **Copper pours are drawn as outlines**, not as filled copper.
- **Custom, trapezoid and chamfered pads** are drawn and picked by their bounding rectangle.
- Board drawings are selected by position in the file, because they have no stable id.
- Revisions stored with schema 1.0 have no object ids. They can be viewed; editing them will need a
  re-import.

Studio states each of these in its Messages panel when it applies to the open board.

## 6. Measurements

Milestone 5.1, in Chromium (headless, software rendering) at 1440 x 900, Next.js development build. `video` is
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
the exact drawing follows 140 ms after the movement stops. Real graphics hardware wasn't available to measure.

## 7. Milestones

| M | Scope | Status |
|---|---|---|
| 5.1 | Studio foundation: workspace, canvas, layers, navigation, object selection, rendering architecture | done |
| 5.2 | Component editing: move, rotate, properties, footprints; draft operations with undo | planned |
| 5.3 | Routing: ratsnest, tracks, vias, connectivity | planned |
| 5.4 | Outline, zones and fills, more object editing | planned |
| 5.5 | Analysis, Optimize, Learn and AI inside Studio, with approvals | planned |
| 5.6 | Version history, export validation in KiCad, performance, shortcuts, documentation | planned |

Undo and drafts move from 5.6 to 5.2: an editor that can't undo isn't usable, and adding history later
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
