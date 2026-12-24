/**
 * Editing the board: what the canvas, the keyboard and the panels can do to it.
 *
 * Every action ends in one transaction, which `EditHistory` keeps and `LiveBoard` puts into effect. Nothing is
 * written to the board's file here; draft-sync.ts keeps the transactions on the server until they are saved.
 */

import type { Point } from "@via/types";

import { type GraphicNow, graphicProblem, type GraphicState, type TextNow, type TextState, type ZoneNow, zoneProblem, type ZoneState } from "./board-objects";
import { Carry, type Load, type Passenger } from "./carry";
import { Clearance, type Conflict } from "./clearance";
import { type ComponentState, type Placement, placementOf, takesNet } from "./component-state";
import { Connectivity } from "./connectivity";
import type { StudioController } from "./controller";
import { type Edit, EditHistory, MAX_DRAFT_CHANGES, MAX_SAVED_CHANGES, MAX_TRANSACTIONS, mergeEdits, type TrackState, type Transaction, type ViaState } from "./edits";
import type { LiveBoard, Own } from "./live-board";
import type { Motion } from "./motion";
import { anotherOf, copies, duplicates } from "./new-parts";
import { Preview } from "./preview";
import { cornerAdded, cornerRemoved, edgeAt, endsAt, type Grip, gripsOf, lineGrip, ownEdits, Reshape } from "./reshape";
import { exists, KIND, SHAPE } from "./scene";
import { TrackDrag } from "./track-drag";

/** Nudges that follow each other this closely are one step to undo. */
const SAME_NUDGE_MS = 1000;
/** With more tracks and vias selected than this, nobody waits for what each of them is too close to. */
const MAX_CHECKED = 500;

export type TrackEnd = "start" | "end";
type OwnState = ZoneState | GraphicState | TextState;

/** Where the selected object can be taken hold of to change its shape: an end of a track, or a corner or edge of a zone or drawing. */
export interface Handle {
  i: number;
  grip: TrackEnd | Grip;
  at: Point;
  /** How far the next one is, in mm. */
  room: number;
}

const DRAWINGS = { line: "a line", arc: "an arc", circle: "a circle", rect: "a rectangle", polygon: "a polygon" } as const;
const MANY: Record<number, string> = { [KIND.component]: "parts", [KIND.track]: "tracks", [KIND.via]: "vias", [KIND.zone]: "zones", [KIND.graphic]: "drawings", [KIND.text]: "texts" };

export interface Carrying {
  move: Motion;
  /** Where the pointer took hold of it, in board coordinates. */
  from: Point;
  /** What the history will call it. */
  label: string;
  /** What to select once it is put down. */
  ids: readonly string[];
}

export class Editor {
  readonly history = new EditHistory();
  readonly connectivity: Connectivity;
  carrying: Carrying | null = null;
  /** A proposal that somebody looks at before anything is done. */
  preview: Preview | null = null;
  /** Tells the person why something can't be done. */
  notify: (message: string) => void = () => undefined;
  private found: { selection: readonly number[]; items: readonly number[] } = { selection: [], items: [] };
  private checked: { version: number; selection: readonly number[]; conflict: Conflict | null } | null = null;
  private rules: { version: number; clearance: Clearance } | null = null;
  private held: { version: number; selection: readonly number[]; handles: readonly Handle[] } | null = null;
  /** The nudges that the next one may still join. */
  private nudged: { items: string; at: number } | null = null;

  constructor(
    private readonly c: StudioController,
    private readonly live: LiveBoard,
  ) {
    this.connectivity = new Connectivity(live);
  }

  /** How to tell the person why something can't be done. */
  onNotice(show: (message: string) => void): void {
    this.notify = show;
  }

  /** False when the board is only being looked at. Nothing here changes anything then. */
  private get enabled(): boolean {
    return this.c.state.editable;
  }

  // ---------------------------------------------------------------- history

  /** Puts another list of transactions in effect: a draft from the server. */
  load(transactions: readonly Transaction[], cursor: number): void {
    this.leave();
    this.cancel();
    this.c.routing.cancel();
    this.c.drawing.cancel();
    this.nudged = null;
    const touched = this.history.set(transactions, cursor);
    if (touched.size) this.live.update(touched, this.history);
    this.c.refresh();
  }

  goTo(cursor: number): void {
    const { transactions } = this.history;
    if (this.enabled && cursor >= 0 && cursor <= transactions.length && cursor !== this.history.cursor) this.load(transactions, cursor);
  }

  /** Takes back the last edit, or else the last click of what is still going on. */
  undo = (): void => {
    if (this.carrying) this.cancel();
    else if (!this.c.routing.back() && !this.c.drawing.back()) this.goTo(this.history.cursor - 1);
  };
  redo = (): void => this.goTo(this.history.cursor + 1);

  /**
   * `select`: ids of the objects to have selected afterwards. `replaces`: how many of the last transactions this one
   * stands for. False when nothing was done.
   */
  commit(label: string, changes: Edit[], select: readonly string[] = [], replaces = 0): boolean {
    if (!changes.length) return false;
    this.c.finishDrawing();
    const done = this.history.transactions.slice(0, this.history.cursor - replaces);
    const objects = new Set([...this.history.edited(), ...changes.map((c) => c.target.id)]).size;
    const full = objects > MAX_SAVED_CHANGES || done.length >= MAX_TRANSACTIONS || done.reduce((n, t) => n + t.changes.length, changes.length) > MAX_DRAFT_CHANGES;
    if (full) {
      this.notify(changes.length > MAX_SAVED_CHANGES ? "That changes more objects than VIA can save at once." : "This is as much as VIA keeps unsaved. Save the board to go on.");
      return false;
    }
    this.load([...done, { label: label.slice(0, 200), changes }], done.length + 1);
    // A track can be gone: its two ends were moved together.
    const left = select.map((id) => this.live.find(id)!).filter((i) => exists(this.live.scene, i));
    if (left.length) this.c.reveal(left, true);
    return true;
  }

  // ---------------------------------------------------------------- proposals

  /** Shows the board as it would be with these edits, until they are taken or left, and selects what they change. Tracks go along if "Connected tracks follow" is on. */
  propose(label: string, edits: readonly Edit[]): void {
    this.leave();
    if (edits.length) this.c.beside?.leave();
    if (!this.enabled || !edits.length) return;
    this.c.finishDrawing();
    this.cancel();
    this.preview = new Preview(this, this.live, label, edits, this.c.state.follow);
    this.c.previewed();
    this.c.reveal(this.preview.items, true);
  }

  /** Puts the proposed board on the screen, or for comparison the one there is. */
  compare(proposed: boolean): void {
    if (!this.preview) return;
    this.preview.show(proposed);
    this.c.previewed();
  }

  /** Agrees to the proposal: it is one step in the history now, like any other edit. */
  accept(): boolean {
    const { preview } = this;
    if (!preview) return false;
    const { ids } = this.live.scene;
    const changed = preview.items.map((i) => ids[i]!);
    this.leave();
    return this.enabled && this.commit(preview.label, [...preview.edits], changed);
  }

  /** Puts the board back as it is. */
  leave = (): void => {
    if (!this.preview) return;
    this.preview.show(false);
    this.preview = null;
    this.c.previewed();
  };

  /** Whether a proposal is in the way of what somebody wants to do with the whole board. Says so. */
  undecided(): boolean {
    if (this.preview) this.notify("Take the proposal or close it first.");
    return this.preview !== null;
  }

  // ---------------------------------------------------------------- clearance

  /** The board's distances, for as long as it stays as it is. */
  get clearance(): Clearance {
    const { version } = this.c.state;
    if (this.rules?.version !== version) this.rules = { version, clearance: new Clearance(this.live) };
    return this.rules.clearance;
  }

  /** What the selected tracks and vias are too close to: of several things, the one that lacks the most space. */
  get conflict(): Conflict | null {
    const { version, selection } = this.c.state;
    if (this.checked?.version !== version || this.checked.selection !== selection) {
      const copper = this.selected().filter(this.isCopper);
      const lack = (c: Conflict | null) => (c ? c.needed - c.gap : 0);
      const conflict = copper.length > MAX_CHECKED ? null : copper.map((i) => this.clearance.of(i)).reduce((worst, c) => (lack(c) > lack(worst) ? c : worst), null);
      this.checked = { version, selection, conflict };
    }
    return this.checked.conflict;
  }

  // ---------------------------------------------------------------- what an action applies to

  /** What is selected. A pad stands for its part: it can't leave its footprint. */
  selected(): readonly number[] {
    const { selection } = this.c.state;
    if (this.found.selection !== selection) {
      const { kind, parent } = this.live.scene;
      this.found = { selection, items: [...new Set(selection.map((i) => (kind[i] === KIND.pad ? parent[i]! : i)))] };
    }
    return this.found.items;
  }

  private isPart = (i: number): boolean => this.live.scene.kind[i] === KIND.component;
  private isCopper = (i: number): boolean => this.live.scene.kind[i] === KIND.track || this.live.scene.kind[i] === KIND.via;
  /** A zone, drawing or text of the board. */
  private isOwn = (i: number): boolean => !this.isPart(i) && !this.isCopper(i);
  private isArc = (i: number): boolean => this.live.scene.kind[i] === KIND.track && this.live.scene.shape[i] !== SHAPE.capsule;

  /** Those of them that aren't locked, and can be moved if that is what it is `for`. Says why when that leaves nothing. */
  private free(purpose: "move" | "delete"): number[] {
    if (!this.enabled) return [];
    const { locked } = this.live.scene;
    const items = this.selected();
    const unlocked = items.filter((i) => !locked[i]);
    const free = purpose === "move" ? unlocked.filter((i) => !this.isArc(i)) : unlocked;
    if (free.length) return free;
    if (unlocked.length) this.notify("Curved tracks can't be moved yet. Their width, layer and net can be changed, and they can be deleted.");
    else if (items.length === 1) this.notify(`${this.name(items[0]!).replace(/^an? /, "This ")} is locked. Unlock it in its properties first.`);
    else if (items.length) this.notify("All of these are locked. Unlock them first.");
    return free;
  }

  /** What an object is called in a sentence: "R1", "a track", "a rectangle". */
  name(i: number): string {
    const { live, live: { scene: { kind, labels } } } = this;
    switch (kind[i]) {
      case KIND.track:
        return "a track";
      case KIND.via:
        return "a via";
      case KIND.zone:
        return live.zone(i).keepout ? "a keep-out area" : "a zone";
      case KIND.graphic:
        return DRAWINGS[live.graphic(i).shape];
      case KIND.text:
        return "a text";
      default:
        return labels[i] || "a part";
    }
  }

  /** "Move R1", "Delete 3 tracks". */
  private label(verb: string, items: readonly number[]): string {
    if (items.length === 1) return `${verb} ${this.name(items[0]!)}`;
    const { kind } = this.live.scene;
    const one = items.every((i) => kind[i] === kind[items[0]!]);
    return `${verb} ${items.length} ${(one && MANY[kind[items[0]!]!]) || "objects"}`;
  }

  private passenger = (at: number): Passenger => ({ id: this.live.scene.ids[at]!, at, part: this.live.part(at).source });

  private loadOf(items: readonly number[]): Required<Load> {
    const { ids } = this.live.scene;
    return {
      parts: items.filter(this.isPart).map(this.passenger),
      items: items.filter(this.isOwn).map((at) => ({ id: ids[at]!, at, own: this.live.ownAt(at)! })),
      copper: new Map(items.filter(this.isCopper).map((i) => [i, "whole"])),
    };
  }

  /** One object turns around its own middle, several around the grid point in the middle of them all. `near`: the end or corner closest to it is kept on the grid. */
  private start(load: Required<Load>, near: Point | null = null): Carry {
    const { live } = this;
    const copper = [...load.copper.keys()].map((i) => {
      if (live.scene.kind[i] === KIND.via) return [live.via(i)];
      const { start, end } = live.track(i);
      return near && Math.hypot(end.x - near.x, end.y - near.y) < Math.hypot(start.x - near.x, start.y - near.y) ? [end, start] : [start, end];
    });
    const shapes = load.items.map(({ own }) => {
      const points = placesOf(own);
      const nearest = near ? points.reduce((best, p) => (Math.hypot(p.x - near.x, p.y - near.y) < Math.hypot(best.x - near.x, best.y - near.y) ? p : best)) : points[0]!;
      return [nearest, ...points];
    });
    const at: Point[] = [...load.parts.map((p) => p.part.position), ...copper.flat(), ...shapes.flat()];
    const middle = (v: number[]) => (Math.min(...v) + Math.max(...v)) / 2;
    const [mx, my] = [middle(at.map((p) => p.x)), middle(at.map((p) => p.y))];
    const [x, y] = load.parts.length + load.copper.size + load.items.length === 1 ? [mx, my] : this.c.snapped(mx, my);
    const lead = load.parts.length ? undefined : { x: at[0]!.x, y: at[0]!.y, rotation: 0, side: "top" as const };
    return new Carry(live, load, { x, y }, this.c.state.follow, lead);
  }

  // ---------------------------------------------------------------- carrying with the pointer

  /** Whether a drag that starts on these objects moves the selection. */
  grabs(objects: readonly number[]): boolean {
    if (!this.enabled || !objects.length) return false;
    const { scene } = this.live;
    const items = this.selected();
    return objects.some((i) => {
      const item = scene.kind[i] === KIND.pad ? scene.parent[i]! : i;
      return !scene.locked[item] && !this.isArc(item) && items.includes(item);
    });
  }

  /** Picks up the selection, to be moved with the pointer. What is under it (`at`) is kept on the grid. */
  pickUp(from: Point | null = this.c.cursor, at: readonly number[] = []): void {
    if (this.carrying) return;
    const free = this.free("move");
    if (!free.length) return;
    const items = [...free.filter((i) => at.includes(i)), ...free.filter((i) => !at.includes(i))];
    this.carry(this.sliding(items, from) ?? this.start(this.loadOf(items), from), from, this.label("Move", items), items.map((i) => this.live.scene.ids[i]!));
  }

  /** A single track, or a line that is joined to others, slides between its neighbours when they follow. Null: it is moved like anything else. */
  private sliding(items: readonly number[], from: Point | null): Motion | null {
    const { live } = this;
    const [i, ...more] = items;
    if (i === undefined || more.length || !this.c.state.follow) return null;
    if (live.scene.kind[i] === KIND.track) return new TrackDrag(live, i, from);
    const line = live.scene.kind[i] === KIND.graphic && live.graphic(i).shape === "line" ? live.graphic(i) : null;
    return line?.points.some((p) => endsAt(live, line.layer, p, (k) => k === i).length) ? new Reshape(live, i, lineGrip(line, from), true) : null;
  }

  /** The handle within `reach` mm of a point: the nearest one, and a corner rather than an edge. */
  handleAt(x: number, y: number, reach: number): Handle | null {
    let found: Handle | null = null;
    let nearest = reach;
    for (const h of this.handles) {
      const d = Math.hypot(h.at.x - x, h.at.y - y);
      if (d > nearest || h.room < 1.5 * reach || (d === nearest && found)) continue;
      nearest = d;
      found = h;
    }
    return found;
  }

  /** Where a single selected object can be taken hold of. */
  get handles(): readonly Handle[] {
    const { selection, version } = this.c.state;
    if (!this.enabled || this.carrying) return [];
    if (this.held?.version !== version || this.held.selection !== selection) this.held = { version, selection, handles: this.handlesOf(selection) };
    return this.held.handles;
  }

  private handlesOf([i, ...more]: readonly number[]): Handle[] {
    if (i === undefined || more.length || this.live.scene.locked[i]) return [];
    if (this.live.scene.kind[i] === KIND.track) {
      if (this.isArc(i)) return [];
      const track = this.live.track(i);
      return (["start", "end"] as const).map((grip) => ({ i, grip, at: track[grip], room: Infinity }));
    }
    const own = this.live.ownAt(i);
    return own ? gripsOf(own).map((grip) => ({ i, grip, at: grip.at, room: grip.room })) : [];
  }

  pickUpHandle({ i, grip }: Handle, from: Point): void {
    const ids = [this.live.scene.ids[i]!];
    if (typeof grip === "string") this.carry(this.endOf(i, grip), from, "Move a track's end", ids);
    else this.carry(new Reshape(this.live, i, grip, this.c.state.follow), from, `Reshape ${this.name(i)}`, ids);
  }

  /** An end of a track, with the other tracks that end there or the via that joins them. */
  private endOf(track: number, which: TrackEnd): Carry {
    const { live, live: { scene: s, index, copper } } = this;
    const { x, y } = live.track(track)[which];
    const { follow } = this.c.state;
    const ends = new Map<number, "whole" | TrackEnd>([[track, which]]);
    const at = (p: Point) => Math.hypot(p.x - x, p.y - y) <= 1e-6;
    let via: number | null = null;
    if (follow) {
      index.each({ minX: x, minY: y, maxX: x, maxY: y }, (i) => {
        if (i === track || s.net[i] !== s.net[track] || s.locked[i] || !(copper.on(i) & copper.on(track))) return;
        if (s.kind[i] === KIND.via && at(live.via(i))) via = i;
        if (s.kind[i] !== KIND.track || this.isArc(i)) return;
        const t = live.track(i);
        if (at(t.start)) ends.set(i, "start");
        else if (at(t.end)) ends.set(i, "end");
      });
    }
    return new Carry(live, { copper: via === null ? ends : new Map([[via, "whole"]]) }, { x, y }, follow, { x, y, rotation: 0, side: "top" });
  }

  duplicate(): void {
    if (!this.enabled || this.carrying) return;
    const { live } = this;
    const items = this.selected();
    const parts = items.filter(this.isPart);
    const own = items.filter(this.isOwn);
    if (!parts.length && !own.length) {
      if (items.length) this.notify("Tracks and vias can't be duplicated. Route new ones with X.");
      return;
    }
    if (own.some((i) => this.isRounded(i))) return this.notify("A shape with rounded edges can't be duplicated yet: VIA knows its edges as short lines only.");
    const fonts = own.some((i) => live.scene.kind[i] === KIND.text && live.text(i).font);
    this.carryNew({ parts: duplicates(live, this.history, parts), items: copies(live, own), copper: new Map() }, this.c.cursor, undefined, own.length ? this.label("Copy", [...parts, ...own]) : undefined);
    if (fonts) this.notify("The copy of a text is in KiCad's own font.");
  }

  /** Its edges are known as short lines only. The file has them as arcs, so it can be moved but not turned or reshaped. */
  private isRounded(i: number): boolean {
    const own = this.live.ownAt(i);
    return own !== null && own.kind !== "text" && own.now.rounded;
  }

  /** One more of a footprint that is on the board, held by its anchor. It comes to the pointer, or into view. */
  place(footprint: string): void {
    this.cancel();
    const part = this.enabled ? anotherOf(this.live, footprint) : null;
    if (part) this.carryNew({ parts: [part], items: [], copper: new Map() }, null, this.c.cursor ?? this.c.centre);
  }

  private carryNew(load: Required<Load>, from: Point | null, to: Point | null = this.c.cursor, label?: string): void {
    const { parts, items } = load;
    this.carry(this.start(load, from), from, label ?? (parts.length === 1 ? `Add ${parts[0]!.create!.reference}` : `Add ${parts.length} parts`), [...parts, ...items].map((p) => p.id), to);
  }

  private carry(move: Motion, from: Point | null, label: string, ids: string[], to: Point | null = this.c.cursor): void {
    this.c.finishDrawing();
    this.carrying = { move, from: from ?? move.lead, label, ids };
    this.hideCarried();
    if (!from && to) this.carryTo(to.x, to.y);
  }

  private hideCarried(): void {
    this.live.hide(new Set(this.carrying!.move.taken()));
    this.c.carried();
  }

  /** Takes hold of what is being carried at another point, without moving it: a finger that comes down anywhere. */
  regrip(x: number, y: number): void {
    if (this.carrying) this.carrying.from = { x: x - this.carrying.move.shift.x, y: y - this.carrying.move.shift.y };
  }

  /** The pointer is at this position. `free`: not on the grid. */
  carryTo(x: number, y: number, free = false): void {
    if (!this.carrying) return;
    const { move, from } = this.carrying;
    move.moveBy(x - from.x, y - from.y, free ? undefined : (a, b) => this.c.snapped(a, b));
  }

  drop(): void {
    if (!this.carrying) return;
    const { move, label, ids } = this.carrying;
    this.stop();
    const problem = move instanceof Reshape ? move.problem() : null;
    if (problem) this.refuse(problem);
    else this.commit(label, move.edits(), ids);
  }

  refuse(problem: string): void {
    this.notify(`That isn't possible: ${problem.replace("the rect ", "the rectangle ")}.`);
  }

  cancel(): void {
    if (this.carrying) this.stop();
  }

  private stop(): void {
    this.carrying = null;
    this.live.hide(new Set());
    this.c.carried();
  }

  // ---------------------------------------------------------------- one-step actions

  /** Counter-clockwise, in degrees. */
  rotate(deg: number): void {
    this.act("Rotate", (move) => move.rotate(deg));
  }

  /** To the other side of the board. */
  flip(): void {
    const { copper, stack, scene: { kind } } = this.live;
    const items = this.carrying ? this.carrying.ids.flatMap((id) => this.live.find(id) ?? []) : this.selected();
    if (this.enabled && items.some((i) => kind[i] === KIND.via && copper.on(i) !== copper.layers(stack))) return this.notify("Blind and buried vias can't be flipped.");
    this.act("Flip", (move) => move.flip());
  }

  private act(verb: string, change: (move: Carry) => void): void {
    if (this.carrying) {
      const { move } = this.carrying;
      if (!(move instanceof Carry)) return; // something that is sliding or changing its shape
      if (this.carrying.ids.some((id) => this.isRounded(this.live.find(id) ?? -1))) return this.notify("A shape with rounded edges can only be moved.");
      change(move);
      this.hideCarried(); // other tracks may stay attached
      const { cursor } = this.c;
      if (cursor) this.carryTo(cursor.x, cursor.y);
      return;
    }
    const items = this.free("move");
    if (!items.length) return;
    if (items.some((i) => this.isRounded(i))) return this.notify("A shape with rounded edges can only be moved. Turning or flipping it isn't possible yet.");
    const move = this.start(this.loadOf(items));
    change(move);
    this.commit(this.label(verb, items), move.edits(), items.map((i) => this.live.scene.ids[i]!));
  }

  /** Moves the selection, or what is being carried, by whole grid steps. False when there is nothing to move. */
  nudge(dx: number, dy: number): boolean {
    const { grid } = this.c.state;
    if (this.carrying) {
      const { move } = this.carrying;
      move.moveBy(move.shift.x + dx * grid, move.shift.y + dy * grid);
      const at = this.c.cursor ?? move.lead;
      this.regrip(at.x, at.y); // the pointer goes on from here
      this.c.pointAt(at.x, at.y);
      return true;
    }
    if (!this.enabled || !this.selected().length) return false;
    const items = this.free("move");
    if (!items.length) return true;
    const move = this.sliding(items, null) ?? this.start(this.loadOf(items));
    move.moveBy(dx * grid, dy * grid);
    const edits = move.edits();
    if (!edits.length) return true;
    const now = Date.now();
    const joins = this.nudged?.items === items.join() && now - this.nudged.at < SAME_NUDGE_MS;
    const before = joins ? this.history.transactions[this.history.cursor - 1]!.changes : [];
    if (this.commit(this.label("Move", items), mergeEdits([...before, ...edits]), [], before.length ? 1 : 0)) this.nudged = { items: items.join(), at: now };
    return true;
  }

  remove(): void {
    const items = this.carrying ? [] : this.free("delete");
    const target = (i: number) => this.live.target(i);
    this.commit(this.label("Delete", items), items.map((i) => ({ kind: `remove_${target(i).kind}`, target: target(i), after: {} }) as Edit));
  }

  // ---------------------------------------------------------------- properties

  /** Whether the board's file has a place for an object being locked. */
  canLock = (i: number): boolean => {
    const { can, scene: { kind } } = this.live;
    return kind[i] === KIND.text ? can.lockTexts : !this.isOwn(i) || can.zones;
  };

  /** Locks or unlocks what is selected. */
  lock(locked: boolean): void {
    const items = this.enabled && !this.carrying ? this.selected().filter((i) => Boolean(this.live.scene.locked[i]) !== locked && this.canLock(i)) : [];
    if (items.length) this.commit(this.label(locked ? "Lock" : "Unlock", items), items.map((i) => this.edited(i, { locked })));
  }

  private edited(i: number, after: ComponentState | TrackState | ViaState | OwnState): Edit {
    const target = this.live.target(i);
    return { kind: `edit_${target.kind}`, target, after } as Edit;
  }

  /** A part or via on its way to exactly this place, with what follows it. */
  sentTo(i: number, to: Partial<Placement>): Carry {
    const move = this.start(this.loadOf([i]));
    const from = this.isPart(i) ? placementOf(this.live.part(i).source) : move.lead;
    if (to.side && to.side !== from.side) move.flip();
    if (to.rotation !== undefined) move.rotate(to.rotation - move.lead.rotation);
    move.moveBy((to.x ?? from.x) - from.x, (to.y ?? from.y) - from.y);
    return move;
  }

  /** Puts a part or via exactly where it was typed to be. Its tracks follow as in a drag. */
  moveTo(i: number, to: Partial<Placement>): void {
    if (!this.enabled || this.live.scene.locked[i]) return;
    this.commit(this.label(to.side ? "Flip" : to.rotation !== undefined ? "Rotate" : "Move", [i]), this.sentTo(i, to).edits(), [this.live.scene.ids[i]!]);
  }

  /** Puts an end of a track exactly where it was typed to be, with what meets it there. */
  moveEnd(i: number, which: TrackEnd, to: Partial<Point>): void {
    if (!this.enabled || this.live.scene.locked[i]) return;
    const from = this.live.track(i)[which];
    const move = this.endOf(i, which);
    move.moveBy((to.x ?? from.x) - from.x, (to.y ?? from.y) - from.y);
    this.commit("Move a track's end", move.edits(), [this.live.scene.ids[i]!]);
  }

  /** Sets properties of a part. `what` names them for the history, e.g. "value". */
  edit(i: number, after: ComponentState, what: string): void {
    if (this.enabled) this.commit(`Edit ${this.name(i)}: ${what}`, [this.edited(i, after)]);
  }

  /** Sets properties of tracks, or of vias. */
  editCopper(items: readonly number[], after: TrackState | ViaState, what: string): void {
    if (this.enabled && items.length) this.commit(`${this.label("Edit", items)}: ${what}`, items.map((i) => this.edited(i, after)));
  }

  /** Sets properties of zones, of drawings or of texts: the same on all of them, or what `after` makes of each. An impossible shape is refused. */
  editOwn<T extends ZoneNow | GraphicNow | TextNow>(items: readonly number[], after: OwnState | ((now: T) => OwnState), what: string): void {
    if (!this.enabled) return;
    const changed: number[] = [];
    const edits: Edit[] = [];
    for (const i of items) {
      const own = this.live.ownAt(i)!;
      const next = { ...own, now: { ...own.now, ...(typeof after === "function" ? after(own.now as unknown as T) : after) } } as Own;
      const [edit] = ownEdits(this.live, i, next);
      if (!edit) continue;
      const problem = next.kind === "zone" && ("outline" in edit.after || "holes" in edit.after) ? zoneProblem(next.now) : next.kind === "graphic" && "points" in edit.after ? graphicProblem(next.now) : null;
      if (problem) return this.refuse(problem);
      changed.push(i);
      edits.push(edit);
    }
    this.commit(`${this.label("Edit", changed)}: ${what}`, edits);
  }

  /** Puts a corner of a zone or drawing, or an end of a line, exactly where it was typed to be. What is joined to it goes along. */
  moveCorner(i: number, k: number, to: Partial<Point>): void {
    const grip = gripsOf(this.live.ownAt(i)!).find((g) => g.what === "corner" && g.k === k && !g.ring);
    if (!this.enabled || this.live.scene.locked[i] || !grip) return;
    const move = new Reshape(this.live, i, grip, this.c.state.follow);
    move.moveBy((to.x ?? grip.at.x) - grip.at.x, (to.y ?? grip.at.y) - grip.at.y);
    const problem = move.problem();
    if (problem) this.refuse(problem);
    else this.commit(`Reshape ${this.name(i)}`, move.edits(), [this.live.scene.ids[i]!]);
  }

  /** Where a corner can be added to a selected shape: on its edge next to a point. Null: it can't get one. */
  cornerSpot(i: number, at: Point): Grip | null {
    const own = this.enabled && !this.live.scene.locked[i] ? this.live.ownAt(i) : null;
    return own && edgeAt(own, at);
  }

  addCorner(i: number, grip: Grip): void {
    const { edits, ids } = { edits: cornerAdded(this.live, i, grip), ids: [this.live.scene.ids[i]!] };
    if (edits.length) this.commit(`Add a corner to ${this.name(i)}`, edits, ids);
    else this.notify("There is a corner already.");
  }

  /** Takes a corner away, or joins two lines that meet there. Null: that isn't possible. */
  withoutCorner(i: number, grip: Grip): (() => void) | null {
    const edits = cornerRemoved(this.live, i, grip);
    return edits && (() => void this.commit(`Remove a corner of ${this.name(i)}`, edits, [this.live.scene.ids[i]!]));
  }

  /** The pads that are one pin with this one, by their place in the footprint: those that share its number, if it has one. */
  pin(pad: number): number[] {
    const { scene, kindOf } = this.live;
    const own = scene.source[pad]!;
    const { pads } = this.live.part(scene.parent[pad]!).source;
    const { number } = pads[own]!;
    return pads.flatMap((p, k) => ((k === own || (number && p.number === number)) && takesNet(p, (l) => kindOf(l) === "copper") ? [k] : []));
  }

  /** Connects a pin to a net, or to nothing. */
  connect(pad: number, net: string | null): void {
    const part = this.live.scene.parent[pad]!;
    const { pads } = this.live.part(part).source;
    const pin = this.pin(pad);
    const change = pin.filter((k) => pads[k]!.net !== net);
    if (change.length) this.edit(part, { pad_nets: Object.fromEntries(change.map((k) => [String(k), net])) }, `net of pad ${pads[pin[0]!]!.number || "without a number"}`);
  }
}

/** The points of a zone, drawing or text that say where it is. */
function placesOf({ kind, now }: Own): Point[] {
  if (kind === "text") return [{ x: now.x, y: now.y }];
  const points = kind === "zone" ? now.outline : now.shape === "circle" ? now.points.slice(0, 1) : now.points;
  return points.map(([x, y]) => ({ x, y }));
}
