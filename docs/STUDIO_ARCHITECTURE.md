# VIA Studio: architecture

VIA Studio is the native PCB engineering environment (Stage 5). This document records what was found
in the existing system, the decisions that follow from it, and the plan per milestone. Milestone status
is at the end.

## 1. Assessment of the existing system

As it was before Stage 5. What was added since is in sections 3 to 9.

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
| 8 filled copper areas, 119,163 points | A `filled` flag only. Stored since 5.3 (schema 1.2) |
| Custom pad primitives, chamfers, trapezoid deltas | The bounding size only |
| Dimensions, groups, images, 3D models | Nothing |

Two consequences:

1. **Studio must never save by regenerating a board from the model.** That would silently delete all of
   the above. Saving stays "patch the original file, then verify by re-parsing".
2. **Connectivity through copper pours needs the filled copper.** It is stored since 5.3. In a revision stored
   before that, a net with a filled zone is reported as "unknown", never as unconnected.

## 2. Boundaries

| # | Boundary | Home | Status |
|---|---|---|---|
| 1 | PCB data model | `services/pcb-engine` `via_pcb.models`; mirrored in `packages/types` | exists |
| 2 | Rendering engine | `apps/web/lib/pcb` (render model, batches) and `apps/web/lib/studio` (scene, overlay) | 5.1 |
| 3 | Editing engine | Operations in `via_opt.changes` and `board_objects`, written to the file by `via_pcb.patch`, `footprint_edit`, `track_edit`, `zone_edit`, `drawing_edit` and `layer_edit`; client document in `apps/web/lib/studio` | 5.2 to 5.4 |
| 4 | Connectivity engine | `via_pcb.analysis.connectivity`, with a copy in `apps/web/lib/studio/connectivity.ts` for live feedback; both are held to KiCad's own counts | 5.3 |
| 5 | Routing engine | `apps/web/lib/studio` (`route.ts`, `routing.ts`, `clearance.ts`); the server validates what comes out like any other edit | 5.3 |
| 6 | Validation engine | `via_pcb.analysis` and KiCad DRC (`eda-runner`), on a revision or on a draft (`services/draft_jobs.py`) | 5.5 |
| 7 | Optimization engine | `services/optimization`; `via_opt/edits.py` says which Studio edits make a proposed change | 5.5 |
| 8 | AI integration | `services/ai-engine`; explains, and can name an optimization for VIA to compute. It has no way to edit | 5.5 |

No new service, queue or database is needed. Zones are filled by KiCad itself, in the service that also runs its DRC.

## 3. Editing (5.2 to 5.4)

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
| **The browser works out an edit by itself** | Dragging can't wait for a server. `component-state.ts` is the counterpart of `footprint_edit.py` and `track_edit.py`, and `board-objects.ts` that of `board_objects.py`; `edit-parity.test.ts` holds both to the same result on every part, track, via, zone, drawing and text of every test board. What is written is the server's result alone |
| **Objects keep their place in the scene** | New parts get places behind the others, and removed ones keep theirs. Selection and undo never have to look for an object that has moved in the list |

### What moves with a part

Pads and drawings follow their footprint ([rules, checked against KiCad](CHANGE_MANAGEMENT.md#editing-footprints)).
The copper attached to it can follow too ("Connected tracks follow what is moved", on by default): vias centred in
one of its pads, and the ends of straight tracks that lie in one of its pads or in such a via, on the same net. They
stay behind when they are locked, are arcs, or are on a layer that the pad leaves in a flip. Nothing is re-routed: a
track that follows is stretched in a straight line, and can end up crossing other copper.

**What is attached halfway along a track stays connected.** KiCad splits a track where a via or another track joins
it, but Studio's Route tool doesn't, and older boards have many tracks that simply run through a pad or a via. When one
end of such a track is moved, or what it runs through, it gets a corner at that place: the same track, now in pieces.
On KiCad's `video` board 5 of 183 parts would lose a connection otherwise.

### Tracks and vias

A finished route, a dragged track or a changed width is one transaction like any other. It is made of `add_track`,
`add_via`, `edit_track`, `edit_via`, `remove_track` and `remove_via`, each saying what the object is afterwards
([what is written to the file](CHANGE_MANAGEMENT.md#editing-tracks-and-vias)).

- **Drawing (Route, X).** A route begins on a pad, via or track, in a pour, or anywhere with a net highlighted. Clicks
  place corners, at 45°, 90° or freely; `/` goes the other way round. V puts a via at the next click and goes on on the
  other side; choosing another layer does the same for that layer, or goes on there at once where the copper is on it
  already. A click on copper of the same net, or a second click at one place, finishes. Backspace takes back the last
  click; Esc and "Finish" keep what was clicked, "Cancel" keeps nothing. The whole route is one undo step.
- **Sizes.** A width that was typed comes first, then that of the track the route begins on, the net class, the most
  used on the net and on the board, and KiCad's own default. Vias likewise. The bar above the board says which it was,
  and warns below the board's minimum.
- **Editing.** A track is slid sideways: its neighbours are lengthened or shortened, so all angles stay. A single track
  has a handle at each end. Width, layer, net, lock, and a via's position, diameter and drill are fields, for one track
  or many at once. T selects the whole way up to the next pads.
- **The Via tool (V)** places vias by themselves, on the net of the copper under them.

### Connections

Studio works out what hangs together by the rules KiCad uses (written down in `via_pcb/analysis/connectivity.py`),
pours included: for the whole board when it is opened, and after each edit for the nets that it changed. So all counts
are those of the board on the screen, saved or not.

- **What is missing** is drawn as the shortest lines that would join a net, which are sides of the triangles of a
  Delaunay triangulation (`delaunator`, as in KiCad). What the edits took apart is marked and listed first.
- **Short circuits** are where copper of two nets touches. Those with a pour aren't looked for, because KiCad fills
  pours again around the new copper.
- **Pours count as they were last filled.** After an edit that moves copper, what a zone connects may be different, and
  Studio says that the zones are out of date until they are filled again.

### Clearances

While a track is drawn, and after something was moved, the new copper is checked the way KiCad 9's DRC does it: copper
to copper by net classes, pads and board minimum, holes to copper, hole to hole, the board edge, and keep-out areas.
With "Keep clearance" on, a click that would come too close is refused and the reason is shown; off, the place is only
marked. A part or track that is moved isn't refused, since it may be on its way somewhere: the conflict is reported.

Not looked at: pours, which KiCad clears when it fills them, and custom rules (`.kicad_dru`). KiCad's own DRC, run
after saving, has the last word.

### Zones, the outline, drawings and texts

Zones, keep-out areas, lines, rectangles, circles, arcs, polygons and texts are objects like parts and tracks: picked,
moved, turned, flipped, copied, locked, deleted, and edited by exact numbers. Board edges are drawings on Edge.Cuts.
([What is written to the file](CHANGE_MANAGEMENT.md#editing-zones))

- **Drawing.** Each tool goes by clicks (or the arrow keys and Enter), with a bar for layer, net and sizes. An area is
  finished by a click on its first corner or a second one at its last; lines go on from corner to corner until then and are
  one undo step. Backspace takes back the last click. Another tool, Esc or saving keeps what makes a shape already,
  "Cancel" doesn't.
- **Sizes** are those most used on the layer, then KiCad's own defaults, not below the project's smallest text.
- **Reshaping.** Every corner and the middle of every edge is a handle. An edge slides between its neighbours. On a board
  outline made of separate lines, the lines that meet at a corner go along ("Connected tracks follow what is moved"), so
  it stays closed. Corners are added and removed in the object menu, and typed in the properties.
- **The outline** is checked after every edit. Where it is open, the ends are marked on the board and listed in the
  board's properties, each a click away.
- **A shape that can't be made is refused with the reason**, in the browser and again by the server: an area that crosses
  itself, a cut-out outside, spokes narrower than the minimum width, a drawing without a line.
- **What the board's KiCad version can't store isn't offered.** KiCad 5 has no rectangles, no zone names or island
  settings, and no lock for drawings, zones and texts.

### Filling zones

KiCad computes the copper, not VIA: "Fill all zones" (B) sends the board with all its edits through the worker to KiCad 9
and shows what comes back. It is a step like any other: undoing it shows the copper from before. The step is kept in
the draft, the copper isn't, so after a reload it has to be asked for again. Saving fills the zones by itself when
copper moved ([when exactly, and with whose clearances](CHANGE_MANAGEMENT.md#filling-zones)). Copper from before an edit
stays visible and is called out of date; a zone that was reshaped shows none.

Without the KiCad service nothing is filled, and Studio says so. All other editing works as before.

### Layers

The Layers dialog changes how many copper layers the board has, their names and their type, one undoable step each. A
layer with something on it can't be taken away; the dialog names what it is.

### Placing footprints

A new part is a copy of one that the revision has: the same footprint, text for text, with identifiers of its own
and the next free reference. **Place** (in the Footprints list) starts it with no nets and no fields; **Duplicate**
keeps value, fields and nets. Neither has a symbol in the schematic. Footprints that the board doesn't use yet
can't be placed: VIA has no footprint library, and importing `.kicad_mod` files isn't built.

## 4. Checks, proposals and the assistant (5.5)

All of them look at the board **as it is on the screen**, with the edits that aren't saved. The server makes that board
itself, from the stored design and the draft, the way saving would (`services/draft_jobs.py`). The browser only says which
version of the draft it means.

```
draft + version ─ /draft/check ────► worker   patch the file, KiCad fills its zones if needed, VIA's checks, KiCad's DRC
                ─ /draft/optimize ─► worker   VIA's optimizer; every change with the Studio edits that make it, or why not
                ─ /draft/explain ──► AI       what VIA measures of this board, its findings, the proposal in question
```

An answer belongs to the person who asked. It waits in Redis for an hour and isn't stored with the project, because the
edits aren't part of the project yet. Nothing runs without being asked for.

### Checks

- *Check the board* (Shift+C) runs the checks the way the revision was last analysed, so that the two can be compared: what
  is new, and what the edits have solved. Without edits it is the revision's own analysis, stored for everybody, exactly
  as on the design's page.
- Findings name the objects they are about by id. Opening one marks those objects, dims the rest and brings them into view,
  layers that were hidden included. The design's page links to the same place.
- After an edit the findings stay, marked as older, until the board is checked again.
- A decision (reviewed, dismissed) belongs to a stored finding. The same finding in a draft shows it, and can be decided there.
  A finding that only the draft has can be decided once the board is saved and analysed.

### Proposals

- *Propose improvements* (Shift+O) runs VIA's optimizer for the goals chosen in the Optimize tab. Its results are proposals, with
  the same validation as on the design's page.
- **A proposal is shown on the board before anything is changed**: its edits go into a second history that is never stored.
  Meanwhile nothing else can be edited, saved or checked. *Now* and *Proposed* (O) switch between the two boards, and missing
  connections, short circuits and clearances are counted for both, by the code that counts them while editing.
- Each change can be left out. *Connected tracks follow* moves the tracks of moved parts along, or leaves them.
- **Take** makes it one step in the history. Undo takes it back. No shortcut takes a proposal, and only what is on the screen
  can be taken: a proposal that failed its validation, or that couldn't be validated, can be looked at but not taken.
- A proposal fits the board it was computed for. After another edit it says so; undoing that edit brings it back.

### Assistant and VIA Learn

- Both are about what is selected: a part, a net, a finding, a proposal, or else the board. The person can pick another one of these.
- **The assistant changes nothing.** Its answer is text, marked as an unverified AI suggestion and checked against the data it
  was given ([AI_INTELLIGENCE.md](AI_INTELLIGENCE.md#in-studio)). Parts, nets, layers and findings it names are links to them.
- If something can be computed, it may name the optimization ("placement, only U1"). *Work it out* starts VIA's own optimizer, and
  what comes back is a proposal like any other.
- Learn searches the library for words that say what kind of thing is selected. The words are in the search field, and can be changed.
  Nothing from the board goes into the library.

## 5. Versions, comparison and recovery (5.6)

Every upload and every save is a revision, with its own file. Studio calls them versions. Nothing is ever overwritten, and
making an older one current again deletes nothing.

### Versions

- The Versions tab (Shift+V) lists them: number, name, what was changed, by whom, when, and which one it was made from.
- A version can get a **name**, also right after saving. Names don't have to be different.
- **Make it current** works for every version that could be read, whichever way it came about. The next save goes on from it,
  with a new number. The edits that somebody has on the version that was current stay theirs (below).
- Older versions open in Studio to look at and to compare. Only the current one can be edited.
- **KiCad 9 opens every file that VIA stores**, uploads and saves alike, and counts what it finds: parts, pads, tracks, vias,
  zones, nets and copper layers. Studio says after a save, and with every version, whether it counts the same as VIA, or
  what is different.
  A save that KiCad can't open, although it opens the board without the edits, isn't made. On the ten real boards and four
  fixtures both count the same. Without the KiCad service, or when KiCad runs into its limits, the version says that KiCad
  hasn't opened it.

### Comparing two versions

*Compare* puts another version beside the one that is open, with its unsaved edits if it has some
(`?compare=<revision id>`). The browser compares the two (`lib/studio/compare.ts`), without a server.

- **What is the same object:** the one with the same id. KiCad 5 names few tracks and drawings, and a board can come back from
  another tool with new names. What is left over then is the same when everything about it is, and a part also when it is the
  only one with its reference on both boards.
- **The list** has one line per part, per net for tracks and vias, per zone, text, layer and layer of drawings, and for the
  board itself (size, area, outline, copper layers, thickness, stackup, title). Opening one shows each value on both boards.
- **On the canvas** what is the same steps back. *Both* draws what is different as it is in the newer version, and with a broken
  line as it was in the older one. O switches between one board and the other.
- It doesn't compare design rules and net classes, or the copper that KiCad has filled zones with.
- A test makes many edits of every kind to each of the 14 test boards. The comparison finds nothing between the screen and
  the saved file. Between the board before and after, it finds what was edited and nothing else (tested on those of KiCad 6
  to 9, which name everything).

### When something goes wrong

| What happens | What becomes of the edits |
|---|---|
| The tab is closed, the browser or the computer crashes | They are in the draft on the server, up to about a second before. The board opens with them |
| VIA can't be reached, or the session has expired | They are kept **in this browser** (`lib/studio/unsent.ts`), and the status line says so. Studio tries again by itself; if the tab is closed, the board goes on with them the next time it opens in this browser, and sends them |
| The browser has no room for them | The status line says "only in this tab", and leaving the page asks first |
| Somebody else has saved a newer revision, or made another one current | The draft stays on the revision it was made on. Studio offers to **bring the edits over** |
| Another tab has changed the same draft | The tab that comes second is asked which edits count |
| Saving fails | The draft stays, with the reason |

**Bringing edits over** (`via_opt/rebase.py`, `POST /designs/{id}/draft/bring-over`). Edits are absolute and name their object by
its id, so most of them mean the same on the newer board. Every value counts by itself: a part that somebody else has moved
still gets its new value. What can't be made any more is listed with the reason, and stays with the old draft until it is
discarded. Where both have changed the same value, the person's own edit counts, with a note. All of it is one step that can be
undone, and nothing is saved by it.

What is kept in the browser is removed when it has arrived, when it is discarded, and at signing out, which asks first
([SECURITY.md](SECURITY.md#what-the-browser-keeps-stage-5)).

## 6. Canvas architecture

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
| **Canvas 2D stays** | It already draws the largest boards VIA accepts, and the renderer is behind the render model, so WebGL stays possible. Section 8 has measurements |
| **Three stacked canvases** | Board (with a highlighted net and labels), selection, pointer (hover, marquee, crosshair). Moving the pointer repaints only the last one, whatever the size of the board or the selection. With two canvases, hovering with everything selected cost 466 ms a frame on the stress board; with three it is one 16.7 ms frame |
| **Scene separate from the render model** | The render model merges objects to draw fast; selection needs identity. One structure can't do both well |
| **Scene is a structure of typed arrays** | Moves out of the worker without copying, and hit tests allocate nothing per object |
| **Uniform grid index** | Board objects are small and evenly spread. Rebuilding one is a linear pass, which suits edits better than a packed R-tree. Objects that cover many cells (zones, large footprints) go in a separate list so they don't fill the grid |
| **Exact hit tests** | Distance to the real copper shape (rotated pad, round track end, via ring), not to a bounding box |
| **Shapes are closed with a line** | Chromium's `closePath` goes through the whole path each time. One path with the 17,000 pads of a large board took 1.1 s to build, after every edit. A line back to the first corner looks the same and costs nothing. The canvas of the tests has no `closePath`, so that it doesn't come back |
| **The last frame, moved, when a full one takes too long** | For boards above 40,000 tracks and pads, for more than 3,000 selected objects, and as soon as three frames in a row take over 40 ms on this computer. The exact drawing follows 140 ms after the view rests. The copy is made when the view starts to move, not after every edit |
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
- **Moving:** drag what is selected, or press M and click where it goes. Dragging from anywhere else draws a
  selection box. Esc or a right click puts everything back. On a touch screen one finger pans, so things are moved with
  the Move button and then a finger.
- **Routing** goes by clicks, not by holding the button, so that it works by touch and with the keyboard alone (Enter
  clicks, arrow keys move the end by a grid step). The end snaps to pads, vias and track ends of its net before it snaps
  to the grid.
- **Turning and flipping** go around the anchor of a single part, and around the middle of several. They work while
  moving too.
- **A pad stands for its component**: it can't leave its footprint. Pads with the same number are one pin and share
  their net; pads without a number are each their own.
- **What is locked** isn't moved, turned, flipped or deleted, and doesn't follow.

## 7. Known limits

- **Text of footprints is not drawn**, only the board's own. Reference designators can be shown as labels.
- **Texts are drawn in a plain typeface** at KiCad's size, with variables such as `${REVISION}` as they are in the file, and
  without the bars over negated names or the box of knockout text.
- **Not read, and so neither shown nor edited: curves, text boxes, tables, dimensions, images and targets.** They stay in
  the file as they are, and the messages list them.
- **Custom, trapezoid and chamfered pads** are drawn and picked by their bounding rectangle.
- A revision that an older version of VIA has read is read again from its file when somebody who can edit opens it.
- **Zones and polygons with rounded edges can only be moved**, turned and copied, not reshaped: VIA knows them as short lines.
- **Text on copper doesn't count** in clearances while routing. Teardrops are filled, but don't follow a track that moved.
- **Routing draws what you click.** It doesn't push other tracks aside, look for a way around, remove loops, or tune
  lengths and differential pairs.
- New tracks are straight and new vias go through the whole board. Arcs, and blind, buried and micro vias of a board are
  kept, shown and checked; an arc's ends can't be moved, so arcs don't follow either.
- Custom, trapezoid and chamfered pads count as their bounding rectangle in connections and clearances too. Pads and vias
  with a different size per layer, removed unused rings, and text or drawings on copper inside footprints aren't modelled.
- **Design rules, net classes and the stackup are shown, not edited.** They are changed in KiCad, and come with the next upload.
- **The schematic isn't changed.** *Update PCB from Schematic* in KiCad sets references, values and nets back.
- **Copper pours are out of date after a move or a new track** until they are filled again (B), or the board is saved.
- Only footprints that the board uses can be placed (section 3).
- Some edits are refused when saving, with the reason, because VIA would have to guess: see
  [Editing footprints](CHANGE_MANAGEMENT.md#editing-footprints). The draft is kept.
- KiCad 5 boards have no place for custom fields or BOM settings. A part placed on one isn't selected any more after
  saving, because its identifier in the file is a shorter one.
- **Checks and proposals of a draft are gone after an hour**, and answers of the assistant when Studio is closed. Save the board
  to keep an analysis with it.
- **Proposals don't route.** After parts have moved, their tracks are still attached, but may cross others; that is counted
  before it is taken. Supplier pricing and stored optimization runs stay on the design's page.
- Each question to the assistant stands for itself; it doesn't know the ones before. Without a configured AI provider the tab
  says so.
- **Comparing** leaves out design rules, net classes and the filled copper. Bringing edits over isn't a merge of two boards: it makes
  one person's edits on the newer one.
- In KiCad 5 files most tracks and drawings have no name of their own. One that was changed counts as another one there, so an
  edit to it from an older revision is refused rather than made on something else. KiCad 6 to 9 name everything.
- **A save takes seconds, or minutes for the largest boards** (section 8). VIA reads the file again after every step to be sure of
  what is in it, and KiCad fills the zones and opens the result. It happens in the background, and the board can't be edited
  meanwhile.
- **Browsers:** Studio is tested in Chromium, Firefox and WebKit, the engine of Safari, on Linux. Not on a Mac, an iPhone or an iPad.
- iOS Safari sends no long-press menu event, so the object menu doesn't open there. Its editing actions are in the toolbar and
  the properties too. Not tested on a device.

Studio says so where it matters: in the Messages panel, next to the field, or when an action can't be done.

## 8. Measurements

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

### Editing and routing (measured again with 5.6)

Next.js production build, otherwise as above. The panel is eight `video` boards side by side, 46.9 MB, with everything
that real boards have: 1,512 parts, 16,944 pads, 63,456 tracks, 6,464 vias and 4,704 nets. The part is U20 (24 pads), with the
board around it in view. The track is drawn across the densest place, with "Keep clearance" off. What happens once is the
longest time until the picture changed; it includes working out the connections again.

| | `video` (KiCad 9) | Panel, 46.9 MB | Stress, 49.7 MB |
|---|---|---|---|
| Open Studio, until the board is drawn | 0.6 s | 2.3 s | 4.4 s |
| Move the view, frame time (median / 95th) | 16.7 / 16.8 ms | 16.7 / 16.7 ms | 16.7 / 16.8 ms |
| Carry a part, or draw a track with the clearance check | 16.7 / 16.8 ms | 16.7 / 16.8 ms | 16.7 / 16.8 ms |
| Pick up a part | 33 ms | 0.10 s | 0.33 s |
| Turn it on the way | 33 ms | 0.07 s | 0.38 s |
| Put it down | 50 ms | 0.17 s | 0.85 s |
| Undo, redo, a nudge or a deletion | up to 50 ms | up to 0.13 s | 0.4 to 0.8 s |
| Begin a track | 33 ms | 0.13 s | 0.45 s |
| Corner, via | 17 ms | 17 ms, 58 ms | 17 ms, 0.22 s |
| Finish the track | 50 ms | 0.18 s | 0.69 s |
| Save, until the next revision exists | 15.5 s | 54 s, zones not filled | 136 s, not opened by KiCad |

Before 5.6 an edit took 1.2 s on the panel. Nearly all of that was `closePath` (section 6). On the stress board most of the time goes
into the connections of nets that are in thousands of pieces there, as no real board has them. Drawing the board in
tiles, which had been kept for 5.6, wouldn't help with either, so it isn't done.

At two pixels per point, as on most new laptops, a whole frame of `video` takes 83 ms without a graphics card, because
of its large filled zones. Moving the view shows the last frame there (section 6):

| `video` at 2880 x 1800 | Before | Now |
|---|---|---|
| Chromium | 83 ms a frame | 17 ms |
| Firefox | 87 ms | 17 ms |
| WebKit | 65 ms | 65 ms: also the copy takes that long without a graphics card |

**Where a save goes** (`video`, a project archive, in seconds): writing the edits and reading the result 3.1; KiCad filling the zones
4.1, and putting its copper into the file and reading it again 3.7; KiCad opening the file 1.5; importing it 1.7. The rest is
the queue. The panel is a board without a project: KiCad 9 keeps its rules there, so VIA doesn't let it fill the zones by others.

**What KiCad 9 itself needs for the panel:** 5 s to open it (13 s of processor time) and 65 s for its design rule check (85 s, 1.4 GB). The
limit of the `eda` service is two minutes of processor time and 4 GB, for each. The stress board takes longer than that
to open, so its versions say that KiCad hasn't opened them, and it can be saved all the same.

### Checks and proposals (5.5)

From the key to the answer on the screen, with the KiCad service on the same machine (4 cores, shared by everything), KiCad 9
project archives.

| | `pic_programmer` (63 parts) | `video` (189 parts) |
|---|---|---|
| Check the board, KiCad's design rule check included | 2.4 s | 4.0 s |
| Propose a better placement | 2.4 s, 50 changes | 7.9 s, 97 changes |
| Show the proposal on the board | 0.2 s | 0.4 s |

Both boards are routed already, so a new placement costs routing there. The bar says how much before anything is taken: on
`video` with the tracks following, 4,035 short circuits, against 401 missing connections when the tracks stay.

Real graphics hardware wasn't available to measure.

## 9. Milestones

| M | Scope | Status |
|---|---|---|
| 5.1 | Studio foundation: workspace, canvas, layers, navigation, object selection, rendering architecture | done |
| 5.2 | Component editing: move, turn, flip, copy, place, delete, properties, fields, nets; draft with undo and redo; saving into the original file | done |
| 5.3 | Routing: drawing tracks, vias, editing both, what is connected and what is missing, clearances | done |
| 5.4 | Advanced editing: board outline, copper zones and their filling, keep-out areas, drawings, texts, copper layers | done |
| 5.5 | Analysis, Optimize, Learn and AI inside Studio, with approvals | done |
| 5.6 | Professionalization: versions, comparison, recovery, every file opened by KiCad, speed on large boards, three browsers, shortcuts | done |

Undo, redo and drafts were moved from 5.6 to 5.2: an editor that can't undo isn't usable, and adding history later
would mean rewriting every operation.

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
   at its own position); one browser test. Section 8 is measured by hand, not in CI.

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
   `new-parts.ts`, `editor.ts` (every action), `draft-sync.ts` (the draft on the server).
4. Interface: editable properties (`component-properties.tsx`, `fields.tsx`), notices for what needs a decision,
   history and connection lists, Save with the number of edits, Place in the footprint list, object menu, shortcuts.
5. Tests: `tests/engineering` applies every kind of edit to the real KiCad 5.1 to 9.0 boards and verifies the files;
   `scripts/kicad_compare.py` has KiCad do the same edits and compares; `edit-parity.test.ts` holds the browser to the
   engine's results on 14 boards; `editing.test.ts`, `controller.test.ts`, `draft-sync.test.ts` and `studio.test.tsx`
   cover history, attached tracks, connections, lost answers, two tabs and the panels;
   `tests/integration/test_drafts_api.py` covers the API; `e2e/studio.spec.ts` goes from a drag to the KiCad file.

### What 5.3 consists of

1. Engine: `via_pcb/track_edit.py` (tracks and vias in the file, in the style of the KiCad version that wrote it),
   `via_opt/changes.py` (`add_`, `edit_` and `remove_` for `track` and `via`), `analysis/connectivity.py` (KiCad's rules for
   what hangs together), model schema 1.2 (filled copper of zones, nets of drawings on copper).
2. API: the new kinds of edits in drafts and change sets. No migration, no new route, no change to access rules.
3. Browser, no React: `copper.ts` and `shapes.ts` (what is copper, and in what shape), `connectivity.ts`, `clearance.ts`
   (KiCad's spacing rules), `route.ts` (a track being drawn, and its sizes), `routing.ts` (the Route and Via tools),
   `track-drag.ts` (sliding a track), `carry.ts` (what follows what, and the corners that keep it connected).
4. Interface: Route and Via tools with their bar of sizes and layers (`route-options.tsx`), properties of tracks and vias
   (`copper-properties.tsx`), the Connectivity panel, missing connections on the board, counts per net.
5. One new dependency, `delaunator` 5.1.0 (ISC): the lines of a ground net in thousands of pieces take 0.1 s with it,
   and took over 2 s without.
6. Tests: `scripts/kicad_connectivity.py` and `scripts/kicad_clearance.py` ask KiCad 9.0.6 itself what is unconnected (10
   boards, 6 variants each) and what is too close (8 boards, 3 variants each); engine and browser must give the same
   numbers. `edit-parity.test.ts` compares every kind of edit of tracks and vias in the browser with the file that the
   engine writes. `real-boards.test.ts` moves every part of two boards and checks that nothing comes apart. A net is
   drawn, saved, downloaded and compared in `e2e/studio.spec.ts`.

### What 5.4 consists of

1. Engine: `via_pcb/zone_edit.py`, `drawing_edit.py`, `layer_edit.py` (each in the style of the KiCad version that wrote the
   file), `via_opt/states.py` (what a zone, drawing, text or layer can be) and `board_objects.py` (what a board can take);
   model schema 1.3 (identity and locks of drawings and texts, board texts, all settings of zones).
2. Filling: `via_eda/fill_zones.py` has KiCad fill the zones, `via_pcb/zone_fill.py` puts the copper into the file and checks
   that nothing else changed.
3. API: the new kinds of edits in drafts and change sets, `POST` and `GET /designs/{id}/draft/fill`, and
   `POST /revisions/{id}/reimport` for boards that an older version has read. No migration, no change to access rules.
4. Browser, no React: `board-objects.ts` (what an edit does to a zone, drawing, text or layer), `outline.ts` (is the edge
   closed, and where not), `reshape.ts` (handles), `drawing.ts` (the tools), filled copper in `render-model.ts` and
   `live-board.ts`.
5. Interface: tools with their bar (`draw-options.tsx`), properties (`own-properties.tsx`), the Layers dialog
   (`layers-dialog.tsx`), one View menu for zoom, grid and labels.
6. Tests: `scripts/kicad_compare.py` has KiCad 5 to 9 open what VIA writes and compares every zone, drawing, text and layer;
   `scripts/kicad_fill.py` fills real boards; `edit-parity.test.ts` compares the browser with the engine;
   `drawing.test.ts`, `reshape.test.ts`, `outline.test.ts` and `board-objects.test.ts` cover the tools and rules by hand-derived
   numbers; `e2e/studio.spec.ts` draws a zone, a frame and a text and finds them in the file.

### What 5.5 consists of

1. Engine: `via_opt/edits.py` (which Studio edits make a proposed change), KiCad's DRC items named as VIA's objects, also drawings,
   texts and the unnumbered objects of KiCad 5 boards (`kicad_drc` 1.1.0).
2. API: `services/draft_jobs.py` and `POST`/`GET /designs/{id}/draft/check` and `/draft/optimize`, `POST /draft/explain`
   ([API_SPEC.md](API_SPEC.md#studio-drafts-stage-5)); `ai/board.py` (what the model is told about a board with unsaved edits).
   No migration, no change to access rules or consent.
3. Browser, no React: `checks.ts`, `proposals.ts`, `preview.ts` (the second history and the numbers before and after),
   `assistant.ts` (what is asked about, where its references are), on a small `store.ts`; `controller.ts` marks places and
   shows a proposal.
4. Interface: the Checks and Optimize tabs (`checks-panel.tsx`, `proposals-panel.tsx`), the bar over the board while a proposal is
   on it (`preview-bar.tsx`), the Assistant and Learn tabs beside Properties (`side-panel.tsx`, `assistant-panel.tsx`,
   `learn-panel.tsx`), *Show in Studio* in the design page's findings. The goals form is the design page's.
5. Tests: `tests/engineering/test_optimize_real.py` takes every proposal of the real boards apart into Studio edits, and the board
   they make must equal the optimizer's; `test_kicad_drc_mapping.py` names the objects in KiCad's reports;
   `tests/integration/test_draft_jobs.py` covers the API, also who gets an answer and what the model is told;
   `checks.test.ts`, `proposals.test.ts`, `preview.test.ts`, `assistant.test.ts` and `studio.test.tsx` cover the browser;
   `e2e/studio.spec.ts` checks an edited board with KiCad and takes a proposal, `e2e/analysis.spec.ts` follows a finding into Studio.
   The assistant is tested with a scripted provider. No real model has answered in Studio yet: there was no key to try one.

### What 5.6 consists of

1. Engine: `via_opt/rebase.py` (edits made on one revision, for another one). `via_eda/open_board.py` has KiCad open a board and count
   what is in it.
2. API: migration `0013` (a name and KiCad's reading on every revision), `PATCH /revisions/{id}`, `POST /revisions/{id}/restore`,
   `POST /designs/{id}/draft/bring-over` ([API_SPEC.md](API_SPEC.md)). A save that KiCad can't open fails with
   `kicad_cannot_open`. Naming, restoring and bringing over need the editor role; the rules of access are unchanged.
3. Browser, no React: `compare.ts` (what is different between two boards) and `comparison.ts` (the other board beside the one
   that is open), `unsent.ts` (edits kept in the browser until VIA has them), `leftovers.ts` (edits to another revision),
   `lib/revisions.ts` (what is said about a version).
4. Interface: the Versions tab (`versions-panel.tsx`, `differences-panel.tsx`), the bar over the board while two versions are
   compared (`comparison-bar.tsx`), the lines for edits that aren't on this board (`notices.tsx`), a question before signing out
   while edits are only in this browser.
5. Speed: section 6 says what was changed, section 8 what it gave.
6. Shortcuts: Shift+V for the versions, O for the other board, Ctrl+F for a component, Enter in a filter for its first match.
   The list behind "?" has all of them.
7. Tests: `test_rebase.py` by hand, `test_rebase_real.py` on real boards that KiCad 5.1 to 9 wrote and somebody else has saved;
   `compare.test.ts` by hand, and `edit-parity.test.ts` on all 14 boards; `leftovers.test.ts` and `draft-sync.test.ts` with a server that is away, signs people out or
   has a newer revision; `tests/unit/eda` and `tests/integration` for a file that KiCad can't open, for names, restoring and who may
   do it. `e2e/studio.spec.ts` names and compares versions too, and runs in **Chromium, Firefox and WebKit**.
8. Found by running in Firefox: the pages outside Studio painted nothing there while they faded in (a blur over glass panels), and
   text typed or filled in before a page's code ran was lost. Both are fixed.
