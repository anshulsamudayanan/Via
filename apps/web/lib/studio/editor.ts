/**
 * Editing parts, tracks and vias: what the canvas, the keyboard and the panels can do to the board.
 *
 * Every action ends in one transaction, which `EditHistory` keeps and `LiveBoard` puts into effect. Nothing is
 * written to the board's file here; draft-sync.ts keeps the transactions on the server until they are saved.
 */

import type { Point } from "@via/types";

import { Carry, type Load, type Motion, type Passenger } from "./carry";
import { Clearance, type Conflict } from "./clearance";
import { type ComponentState, type Placement, placementOf, takesNet } from "./component-state";
import { Connectivity } from "./connectivity";
import type { StudioController } from "./controller";
import { type Edit, EditHistory, MAX_DRAFT_CHANGES, MAX_SAVED_CHANGES, MAX_TRANSACTIONS, mergeEdits, type TrackState, type Transaction, type ViaState } from "./edits";
import type { LiveBoard } from "./live-board";
import { anotherOf, duplicates } from "./new-parts";
import { exists, KIND, SHAPE } from "./scene";
import { disc } from "./shapes";
import { TrackDrag } from "./track-drag";

/** Nudges that follow each other this closely are one step to undo. */
const SAME_NUDGE_MS = 1000;
/** With more tracks and vias selected than this, nobody waits for what each of them is too close to. */
const MAX_CHECKED = 500;

export type TrackEnd = "start" | "end";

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
  /** Tells the person why something can't be done. */
  notify: (message: string) => void = () => undefined;
  private found: { selection: readonly number[]; items: readonly number[] } = { selection: [], items: [] };
  private checked: { version: number; selection: readonly number[]; conflict: Conflict | null } | null = null;
  private rules: { version: number; clearance: Clearance } | null = null;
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
    this.cancel();
    this.c.routing.cancel();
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
    else if (!this.c.routing.back()) this.goTo(this.history.cursor - 1);
  };
  redo = (): void => this.goTo(this.history.cursor + 1);

  /**
   * `select`: ids of the objects to have selected afterwards. `replaces`: how many of the last transactions this one
   * stands for. False when nothing was done.
   */
  commit(label: string, changes: Edit[], select: readonly string[] = [], replaces = 0): boolean {
    if (!changes.length) return false;
    this.c.routing.stop();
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
      const copper = this.selected().filter((i) => !this.isPart(i));
      const lack = (c: Conflict | null) => (c ? c.needed - c.gap : 0);
      const conflict = copper.length > MAX_CHECKED ? null : copper.map((i) => this.conflictOf(i)).reduce((worst, c) => (lack(c) > lack(worst) ? c : worst), null);
      this.checked = { version, selection, conflict };
    }
    return this.checked.conflict;
  }

  /** What a track or via is too close to. */
  conflictOf(i: number): Conflict | null {
    const { scene: s, copper } = this.live;
    const via = s.kind[i] === KIND.via ? this.live.via(i) : null;
    return this.clearance.check({ shape: copper.shape(i), on: copper.on(i), net: s.net[i]!, hole: via ? disc(via.x, via.y, via.drill / 2) : undefined }, new Set([i]));
  }

  // ---------------------------------------------------------------- what an action applies to

  /** The selected parts, tracks and vias. A pad stands for its part: it can't leave its footprint. */
  selected(): readonly number[] {
    const { selection } = this.c.state;
    if (this.found.selection !== selection) {
      const { kind, parent } = this.live.scene;
      const items = selection.map((i) => (kind[i] === KIND.pad ? parent[i]! : i)).filter((i) => kind[i] === KIND.component || kind[i] === KIND.track || kind[i] === KIND.via);
      this.found = { selection, items: [...new Set(items)] };
    }
    return this.found.items;
  }

  private isPart = (i: number): boolean => this.live.scene.kind[i] === KIND.component;
  private isArc = (i: number): boolean => this.live.scene.kind[i] === KIND.track && this.live.scene.shape[i] !== SHAPE.capsule;

  /** Those of them that aren't locked, and can be moved if that is what it is `for`. Says why when that leaves nothing. */
  private free(purpose: "move" | "delete"): number[] {
    if (!this.enabled) return [];
    const { locked } = this.live.scene;
    const items = this.selected();
    const unlocked = items.filter((i) => !locked[i]);
    const free = purpose === "move" ? unlocked.filter((i) => !this.isArc(i)) : unlocked;
    if (free.length) return free;
    if (unlocked.length) this.notify("Arcs can't be moved yet. Their width, layer and net can be changed, and they can be deleted.");
    else if (items.length === 1) this.notify(`${this.name(items[0]!).replace(/^a /, "This ")} is locked. Unlock it in its properties first.`);
    else if (items.length) this.notify("All of these are locked. Unlock them first.");
    else if (this.c.state.selection.length) this.notify("Zones and drawings can't be edited yet.");
    return free;
  }

  private name(i: number): string {
    const { kind, labels } = this.live.scene;
    return kind[i] === KIND.track ? "a track" : kind[i] === KIND.via ? "a via" : labels[i] || "a part";
  }

  /** "Move R1", "Delete 3 tracks". */
  private label(verb: string, items: readonly number[]): string {
    if (items.length === 1) return `${verb} ${this.name(items[0]!)}`;
    const { kind } = this.live.scene;
    const [first] = items;
    const one = items.every((i) => kind[i] === kind[first!]);
    return `${verb} ${items.length} ${!one ? "objects" : kind[first!] === KIND.track ? "tracks" : kind[first!] === KIND.via ? "vias" : "parts"}`;
  }

  private passenger = (at: number): Passenger => ({ id: this.live.scene.ids[at]!, at, part: this.live.part(at).source });

  private loadOf(items: readonly number[]): Required<Load> {
    return { parts: items.filter(this.isPart).map(this.passenger), copper: new Map(items.filter((i) => !this.isPart(i)).map((i) => [i, "whole"])) };
  }

  /** One object turns around its own middle, several around the grid point in the middle of them all. `near`: the end of a track that is kept on the grid. */
  private start(load: Required<Load>, near: Point | null = null): Carry {
    const { live } = this;
    const copper = [...load.copper.keys()].map((i) => {
      if (live.scene.kind[i] === KIND.via) return [live.via(i)];
      const { start, end } = live.track(i);
      return near && Math.hypot(end.x - near.x, end.y - near.y) < Math.hypot(start.x - near.x, start.y - near.y) ? [end, start] : [start, end];
    });
    const at: Point[] = [...load.parts.map((p) => p.part.position), ...copper.flat()];
    const middle = (v: number[]) => (Math.min(...v) + Math.max(...v)) / 2;
    const [mx, my] = [middle(at.map((p) => p.x)), middle(at.map((p) => p.y))];
    const [x, y] = load.parts.length + load.copper.size === 1 ? [mx, my] : this.c.snapped(mx, my);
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
    // A single track slides between its neighbours. Without them following it is moved like anything else.
    const move = items.length === 1 && this.live.scene.kind[items[0]!] === KIND.track && this.c.state.follow ? new TrackDrag(this.live, items[0]!, from) : this.start(this.loadOf(items), from);
    this.carry(move, from, this.label("Move", items), items.map((i) => this.live.scene.ids[i]!));
  }

  /** The end of the selected track that is within `reach` mm of a point. */
  handleAt(x: number, y: number, reach: number): { track: number; which: TrackEnd } | null {
    const track = this.handles;
    if (track === null) return null;
    const { start, end } = this.live.track(track);
    const [a, b] = [Math.hypot(start.x - x, start.y - y), Math.hypot(end.x - x, end.y - y)];
    return Math.min(a, b) <= reach ? { track, which: a <= b ? "start" : "end" } : null;
  }

  /** The track whose ends can be taken hold of: a single selected one. */
  get handles(): number | null {
    const [i, ...more] = this.c.state.selection;
    const { kind, locked } = this.live.scene;
    return this.enabled && !this.carrying && i !== undefined && !more.length && kind[i] === KIND.track && !locked[i] && !this.isArc(i) ? i : null;
  }

  /** Takes hold of an end of a track. */
  pickUpEnd({ track, which }: { track: number; which: TrackEnd }, from: Point): void {
    this.carry(this.endOf(track, which), from, "Move a track's end", [this.live.scene.ids[track]!]);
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
    return new Carry(live, { copper: via === null ? ends : new Map([[via, "whole"]]) }, { x, y }, follow && via !== null, { x, y, rotation: 0, side: "top" });
  }

  duplicate(): void {
    const parts = this.enabled && !this.carrying ? this.selected().filter(this.isPart) : [];
    if (!parts.length) {
      if (this.enabled && this.selected().length) this.notify("Tracks and vias can't be duplicated. Route new ones with X.");
      return;
    }
    this.carryNew(duplicates(this.live, this.history, parts), this.c.cursor);
  }

  /** One more of a footprint that is on the board, held by its anchor. It comes to the pointer, or into view. */
  place(footprint: string): void {
    this.cancel();
    const part = this.enabled ? anotherOf(this.live, footprint) : null;
    if (part) this.carryNew([part], null, this.c.cursor ?? this.c.centre);
  }

  private carryNew(parts: Passenger[], from: Point | null, to: Point | null = this.c.cursor): void {
    const label = parts.length === 1 ? `Add ${parts[0]!.create!.reference}` : `Add ${parts.length} parts`;
    this.carry(this.start({ parts, copper: new Map() }), from, label, parts.map((p) => p.id), to);
  }

  private carry(move: Motion, from: Point | null, label: string, ids: string[], to: Point | null = this.c.cursor): void {
    this.c.routing.stop();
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
    this.commit(label, move.edits(), ids);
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
      if (!(move instanceof Carry)) return; // a track that is sliding between its neighbours
      change(move);
      this.hideCarried(); // other tracks may stay attached
      const { cursor } = this.c;
      if (cursor) this.carryTo(cursor.x, cursor.y);
      return;
    }
    const items = this.free("move");
    if (!items.length) return;
    const move = this.start(this.loadOf(items));
    change(move);
    this.commit(this.label(verb, items), move.edits(), items.map((i) => this.live.scene.ids[i]!));
  }

  /** Moves the selection, or what is being carried, by whole grid steps. False when there is nothing to move. */
  nudge(dx: number, dy: number): boolean {
    const { grid, follow } = this.c.state;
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
    const single = items.length === 1 && this.live.scene.kind[items[0]!] === KIND.track && follow;
    const move = single ? new TrackDrag(this.live, items[0]!) : this.start(this.loadOf(items));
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

  /** Locks or unlocks what is selected. */
  lock(locked: boolean): void {
    const items = this.enabled && !this.carrying ? this.selected().filter((i) => Boolean(this.live.scene.locked[i]) !== locked) : [];
    if (items.length) this.commit(this.label(locked ? "Lock" : "Unlock", items), items.map((i) => this.edited(i, { locked })));
  }

  private edited(i: number, after: ComponentState | TrackState | ViaState): Edit {
    const target = this.live.target(i);
    return { kind: `edit_${target.kind}`, target, after } as Edit;
  }

  /** Puts a part or via exactly where it was typed to be. Its tracks follow as in a drag. */
  moveTo(i: number, to: Partial<Placement>): void {
    if (!this.enabled || this.live.scene.locked[i]) return;
    const move = this.start(this.loadOf([i]));
    const from = this.isPart(i) ? placementOf(this.live.part(i).source) : move.lead;
    if (to.side && to.side !== from.side) move.flip();
    if (to.rotation !== undefined) move.rotate(to.rotation - move.lead.rotation);
    move.moveBy((to.x ?? from.x) - from.x, (to.y ?? from.y) - from.y);
    this.commit(this.label(to.side ? "Flip" : to.rotation !== undefined ? "Rotate" : "Move", [i]), move.edits(), [this.live.scene.ids[i]!]);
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
