/**
 * Editing components: what the canvas, the keyboard and the panels can do to the board.
 *
 * Every action ends in one transaction, which `EditHistory` keeps and `LiveBoard` puts into effect. Nothing is
 * written to the board's file here; draft-sync.ts keeps the transactions on the server until they are saved.
 */

import type { Point } from "@via/types";

import { Carry, type Passenger } from "./carry";
import { type ComponentState, type Placement, placementOf, takesNet } from "./component-state";
import { type ConnectionChange, connectionChanges } from "./connections";
import type { StudioController } from "./controller";
import { type Edit, EditHistory, MAX_DRAFT_CHANGES, MAX_SAVED_CHANGES, MAX_TRANSACTIONS, mergeEdits, type Transaction } from "./edits";
import type { LiveBoard } from "./live-board";
import { anotherOf, duplicates } from "./new-parts";
import { KIND } from "./scene";

/** Nudges that follow each other this closely are one step to undo. */
const SAME_NUDGE_MS = 1000;

export interface Carrying {
  move: Carry;
  /** Where the pointer took hold of the parts, in board coordinates. */
  from: Point;
  /** What the history will call it. */
  label: string;
}

export class Editor {
  readonly history = new EditHistory();
  carrying: Carrying | null = null;
  private notify: (message: string) => void = () => undefined;
  private found: { selection: readonly number[]; parts: readonly number[] } = { selection: [], parts: [] };
  private checked: { version: number; changes: ConnectionChange[] } = { version: -1, changes: [] };
  /** The nudges that the next one may still join. */
  private nudged: { parts: string; at: number } | null = null;

  constructor(
    private readonly c: StudioController,
    private readonly live: LiveBoard,
  ) {}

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
    this.nudged = null;
    const touched = this.history.set(transactions, cursor);
    if (touched.size) this.live.update(touched, this.history);
    this.c.refresh();
  }

  goTo(cursor: number): void {
    const { transactions } = this.history;
    if (this.enabled && cursor >= 0 && cursor <= transactions.length && cursor !== this.history.cursor) this.load(transactions, cursor);
  }

  undo = (): void => (this.carrying ? this.cancel() : this.goTo(this.history.cursor - 1));
  redo = (): void => this.goTo(this.history.cursor + 1);

  /** `select`: ids of the objects to have selected afterwards. `replaces`: how many of the last transactions this one stands for. */
  private commit(label: string, changes: Edit[], select: readonly string[] = [], replaces = 0): void {
    if (!changes.length) return;
    const done = this.history.transactions.slice(0, this.history.cursor - replaces);
    const objects = new Set([...this.history.edited(), ...changes.map((c) => c.target.id)]).size;
    if (changes.length > MAX_SAVED_CHANGES) return this.notify("That changes more objects than VIA can save at once.");
    if (objects > MAX_SAVED_CHANGES || done.length >= MAX_TRANSACTIONS || done.reduce((n, t) => n + t.changes.length, changes.length) > MAX_DRAFT_CHANGES) {
      return this.notify("This is as much as VIA keeps unsaved. Save the board to go on.");
    }
    this.load([...done, { label: label.slice(0, 200), changes }], done.length + 1);
    if (select.length) this.c.reveal(select.map((id) => this.live.find(id)!), true);
  }

  /** What the edits did to connections. Worked out once per edit, by whoever asks first. */
  get connections(): ConnectionChange[] {
    const { version } = this.c.state;
    if (this.checked.version !== version) this.checked = { version, changes: connectionChanges(this.live, this.history) };
    return this.checked.changes;
  }

  // ---------------------------------------------------------------- what an action applies to

  /** The selected components. A pad stands for its component: it can't leave its footprint. */
  selected(): readonly number[] {
    const { selection } = this.c.state;
    if (this.found.selection !== selection) {
      const { kind, parent } = this.live.scene;
      const parts = selection.map((i) => (kind[i] === KIND.pad ? parent[i]! : i)).filter((i) => kind[i] === KIND.component);
      this.found = { selection, parts: [...new Set(parts)] };
    }
    return this.found.parts;
  }

  /** Those of them that aren't locked. Says why when that leaves nothing to do. */
  private movable(): number[] {
    if (!this.enabled) return [];
    const { scene } = this.live;
    const parts = this.selected();
    const free = parts.filter((i) => !scene.locked[i]);
    if (parts.length && !free.length) this.notify(parts.length === 1 ? `${scene.labels[parts[0]!]} is locked. Unlock it in its properties first.` : "These parts are locked. Unlock them in their properties first.");
    else if (!parts.length && this.c.state.selection.length) this.notify("Only components can be edited so far.");
    return free;
  }

  private passengers(parts: readonly number[]): Passenger[] {
    return parts.map((at) => ({ id: this.live.scene.ids[at]!, at, part: this.live.part(at).source }));
  }

  private label(verb: string, passengers: readonly Passenger[]): string {
    const [first, ...rest] = passengers;
    return `${verb} ${rest.length ? `${rest.length + 1} parts` : (first!.create?.reference ?? (first!.part.reference || "a part"))}`;
  }

  /** One part turns around its anchor, several around the middle of theirs. */
  private start(passengers: readonly Passenger[]): Carry {
    const at = passengers.map((p) => p.part.position);
    const middle = (v: number[]) => (Math.min(...v) + Math.max(...v)) / 2;
    const [x, y] = at.length === 1 ? [at[0]!.x, at[0]!.y] : this.c.snapped(middle(at.map((p) => p.x)), middle(at.map((p) => p.y)));
    return new Carry(this.live, passengers, { x, y }, this.c.state.follow);
  }

  // ---------------------------------------------------------------- carrying with the pointer

  /** Whether a drag that starts on these objects moves the selection. */
  grabs(objects: readonly number[]): boolean {
    if (!this.enabled || !objects.length) return false;
    const { scene } = this.live;
    const parts = this.selected();
    return objects.some((i) => {
      const part = scene.kind[i] === KIND.pad ? scene.parent[i]! : i;
      return !scene.locked[part] && parts.includes(part);
    });
  }

  /** Picks up the selected parts, to be moved with the pointer. Those under it (`at`) are kept on the grid. */
  pickUp(from: Point | null = this.c.cursor, at: readonly number[] = []): void {
    if (this.carrying) return;
    const parts = this.movable();
    if (!parts.length) return;
    const passengers = this.passengers([...parts.filter((i) => at.includes(i)), ...parts.filter((i) => !at.includes(i))]);
    this.carry(passengers, from, this.label("Move", passengers));
  }

  duplicate(): void {
    const parts = this.enabled && !this.carrying ? this.selected() : [];
    if (!parts.length) return;
    const copies = duplicates(this.live, this.history, parts);
    this.carry(copies, this.c.cursor, this.label("Add", copies));
  }

  /** One more of a footprint that is on the board, held by its anchor. It comes to the pointer, or into view. */
  place(footprint: string): void {
    this.cancel();
    const part = this.enabled ? anotherOf(this.live, footprint) : null;
    if (part) this.carry([part], null, this.label("Add", [part]), this.c.cursor ?? this.c.centre);
  }

  private carry(passengers: Passenger[], from: Point | null, label: string, to: Point | null = this.c.cursor): void {
    const move = this.start(passengers);
    this.carrying = { move, from: from ?? move.lead, label };
    this.hideCarried();
    if (!from && to) this.carryTo(to.x, to.y);
  }

  private hideCarried(): void {
    const { move } = this.carrying!;
    this.live.hide(new Set([...move.passengers.flatMap((p) => p.at ?? []), ...move.attached()]));
    this.c.carried();
  }

  /** Takes hold of the carried parts at another point, without moving them: a finger that comes down anywhere. */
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
    const { move, label } = this.carrying;
    this.stop();
    this.commit(label, move.edits(), move.passengers.map((p) => p.id));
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
    this.act("Flip", (move) => move.flip());
  }

  private act(verb: string, change: (move: Carry) => void): void {
    if (this.carrying) {
      change(this.carrying.move);
      this.hideCarried(); // other tracks may stay attached
      const { cursor } = this.c;
      if (cursor) this.carryTo(cursor.x, cursor.y);
      return;
    }
    const parts = this.movable();
    if (!parts.length) return;
    const passengers = this.passengers(parts);
    const move = this.start(passengers);
    change(move);
    this.commit(this.label(verb, passengers), move.edits(), passengers.map((p) => p.id));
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
    const parts = this.movable();
    if (!parts.length) return true;
    const passengers = this.passengers(parts);
    const move = this.start(passengers);
    move.moveBy(dx * grid, dy * grid);
    const now = Date.now();
    const joins = this.nudged?.parts === parts.join() && now - this.nudged.at < SAME_NUDGE_MS;
    const before = joins ? this.history.transactions[this.history.cursor - 1]!.changes : [];
    this.commit(this.label("Move", passengers), mergeEdits([...before, ...move.edits()]), [], before.length ? 1 : 0);
    this.nudged = { parts: parts.join(), at: now };
    return true;
  }

  remove(): void {
    const parts = this.carrying ? [] : this.movable();
    if (!parts.length) return;
    const passengers = this.passengers(parts);
    this.commit(this.label("Delete", passengers), passengers.map((p) => ({ kind: "remove_component", target: this.live.target(p.at!), after: {} })));
  }

  // ---------------------------------------------------------------- properties

  /** Locks or unlocks the selected parts. */
  lock(locked: boolean): void {
    const parts = this.enabled && !this.carrying ? this.selected().filter((i) => Boolean(this.live.scene.locked[i]) !== locked) : [];
    if (parts.length) this.commit(this.label(locked ? "Lock" : "Unlock", this.passengers(parts)), parts.map((i) => ({ kind: "edit_component", target: this.live.target(i), after: { locked } })));
  }

  /** Puts a part exactly where it was typed to be. Its tracks follow as in a drag. */
  moveTo(i: number, to: Partial<Placement>): void {
    if (!this.enabled || this.live.scene.locked[i]) return;
    const passengers = this.passengers([i]);
    const from = placementOf(passengers[0]!.part);
    const move = this.start(passengers);
    if (to.side && to.side !== from.side) move.flip();
    if (to.rotation !== undefined) move.rotate(to.rotation - move.lead.rotation);
    move.moveBy((to.x ?? from.x) - from.x, (to.y ?? from.y) - from.y);
    this.commit(this.label(to.side ? "Flip" : to.rotation !== undefined ? "Rotate" : "Move", passengers), move.edits(), [passengers[0]!.id]);
  }

  /** Sets properties of a part. `what` names them for the history, e.g. "value". */
  edit(i: number, after: ComponentState, what: string): void {
    if (this.enabled) this.commit(`Edit ${this.live.scene.labels[i] || "a part"}: ${what}`, [{ kind: "edit_component", target: this.live.target(i), after }]);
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
