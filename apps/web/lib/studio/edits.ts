/**
 * What has been done to a board since its revision was opened: transactions, and how many of them are in effect.
 *
 * An edit says what an object's state *is* afterwards, never by how much it changed, so undoing, redoing and
 * loading a draft again can't drift. The server keeps the same list: docs/CHANGE_MANAGEMENT.md, "Studio drafts".
 */

import type { Point } from "@via/types";

import type { GraphicState, LayerState, NewGraphic, NewText, NewZone, TextState, ZoneState } from "./board-objects";
import type { ComponentState, NewComponentState } from "./component-state";

/** A track as it is. A new one is straight; an arc's ends can't be moved. */
export interface TrackNow {
  start: Point;
  end: Point;
  width: number;
  layer: string;
  /** Empty: none. */
  net: string;
  locked: boolean;
}

/** A via as it is. A new one goes through the whole board. */
export interface ViaNow extends Point {
  diameter: number;
  drill: number;
  net: string;
  locked: boolean;
}

/** What an edit sets. Anything left out stays as it is. */
export type TrackState = Partial<TrackNow>;
export type ViaState = Partial<ViaNow>;
type New<T extends { net: string; locked: boolean }> = Omit<T, "net" | "locked"> & Partial<Pick<T, "net" | "locked">>;

interface Target {
  /** `layer`: by its name. `stackup` and `zones` are the board's own, called just that. */
  kind: "component" | "track" | "via" | "zone" | "graphic" | "text" | "layer" | "stackup" | "zones";
  id: string;
  label?: string | null;
}

export type Edit =
  | { kind: "edit_component"; target: Target; after: ComponentState }
  | { kind: "add_component"; target: Target; after: NewComponentState }
  | { kind: "edit_track"; target: Target; after: TrackState }
  | { kind: "add_track"; target: Target; after: New<TrackNow> }
  | { kind: "edit_via"; target: Target; after: ViaState }
  | { kind: "add_via"; target: Target; after: New<ViaNow> }
  | { kind: "edit_zone"; target: Target; after: ZoneState }
  | { kind: "add_zone"; target: Target; after: NewZone }
  | { kind: "edit_graphic"; target: Target; after: GraphicState }
  | { kind: "add_graphic"; target: Target; after: NewGraphic }
  | { kind: "edit_text"; target: Target; after: TextState }
  | { kind: "add_text"; target: Target; after: NewText }
  | { kind: "edit_layer"; target: Target; after: LayerState }
  | { kind: "set_copper_layer_count"; target: Target; after: { count: number } }
  /** KiCad fills the zones. The copper itself isn't in the edit. */
  | { kind: "fill_zones"; target: Target; after: Record<string, never> }
  | { kind: `remove_${"component" | "track" | "via" | "zone" | "graphic" | "text"}`; target: Target; after: Record<string, never> };

/** Ids of what a board has one of. */
export const STACKUP = "stackup";
export const ZONES = "zones";

/** Kinds that drafts were stored with before tracks and vias had a state of their own, and what they are now. */
const FORMER: Record<string, string> = { set_track_ends: "edit_track", set_track_width: "edit_track", move_via: "edit_via", set_via_size: "edit_via" };
export const storedEdit = (change: { kind: string }): Edit => ({ ...change, kind: FORMER[change.kind] ?? change.kind }) as Edit;

/** One action of the person's, undone and redone as a whole. Never changed once made. */
export interface Transaction {
  readonly label: string;
  readonly changes: readonly Edit[];
}

/** What the server keeps of one draft, and what it saves in one go: services/drafts.py and services/changes.py. */
export const MAX_TRANSACTIONS = 2_000;
export const MAX_DRAFT_CHANGES = 50_000;
export const MAX_SAVED_CHANGES = 10_000;

/** A list of transactions, and how many of them are in effect. */
export interface Edits {
  readonly transactions: readonly Transaction[];
  readonly cursor: number;
}
export const NO_EDITS: Edits = { transactions: [], cursor: 0 };

/** Whether the board is the same with either: what has been undone makes no difference. */
export const sameBoard = (a: Edits, b: Edits): boolean =>
  a.cursor === b.cursor && (a.transactions === b.transactions || a.transactions.slice(0, a.cursor).every((t, k) => t === b.transactions[k]));

const MAPS = ["properties", "flags", "pad_nets"] as const;

/** Two edits of one object as a single one, the later one counting. `collapse` in via_opt/changes.py does the same. */
function merge(a: Edit, b: Edit): Edit {
  if (b.kind.startsWith("remove_")) return b;
  const [was, now] = [a.after as ComponentState, b.after as ComponentState];
  const after: ComponentState = { ...was, ...now };
  for (const k of MAPS) if (was[k] && now[k]) Object.assign(after, { [k]: { ...was[k], ...now[k] } });
  return { ...a, after } as Edit;
}

/** `changes` with one edit per object, in the order the objects were first touched. */
export function mergeEdits(changes: readonly Edit[]): Edit[] {
  const net = new Map<string, Edit>();
  for (const c of changes) {
    const was = net.get(c.target.id);
    if (was?.kind.startsWith("add_") && c.kind.startsWith("remove_")) net.delete(c.target.id); // it never was on the board
    else net.set(c.target.id, was ? merge(was, c) : c);
  }
  return [...net.values()];
}

export class EditHistory implements Edits {
  transactions: readonly Transaction[] = [];
  /** How many of them are in effect. The rest have been undone. */
  cursor = 0;
  /** Edits in effect, by object. */
  private readonly made = new Map<string, Edit[]>();

  /** Another list, or another place in it. Returns the ids of the objects that may be different now. */
  set(transactions: readonly Transaction[], cursor: number): Set<string> {
    const { transactions: old, cursor: was } = this;
    let same = 0;
    while (same < was && same < cursor && old[same] === transactions[same]) same++;
    const touched = new Set<string>();
    for (const t of old.slice(same, was)) {
      for (const { target } of t.changes) {
        touched.add(target.id);
        this.made.get(target.id)!.pop(); // those of later transactions are at the end
      }
    }
    for (const t of transactions.slice(same, cursor)) {
      for (const c of t.changes) {
        touched.add(c.target.id);
        const list = this.made.get(c.target.id);
        if (list) list.push(c);
        else this.made.set(c.target.id, [c]);
      }
    }
    this.transactions = transactions;
    this.cursor = cursor;
    return touched;
  }

  /** The edits in effect on one object, in order. */
  editsOf(id: string): readonly Edit[] {
    return this.made.get(id) ?? [];
  }

  /** The last filling of the zones that is in effect and `known`, and the edits in effect since then. Without one: all of them. */
  lastFill(known: (fill: Edit) => boolean): { fill: Edit | null; since: readonly Edit[] } {
    const since: Edit[] = [];
    for (let t = this.cursor - 1; t >= 0; t--) {
      for (const edit of this.transactions[t]!.changes.toReversed()) {
        if (edit.kind === "fill_zones" && known(edit)) return { fill: edit, since };
        since.push(edit);
      }
    }
    return { fill: null, since };
  }

  /** Everything in effect on one object as a single edit, or null. */
  of(id: string): Edit | null {
    const list = this.made.get(id);
    return list?.length ? list.reduce(merge) : null;
  }

  /** Objects with edits in effect. */
  edited(): string[] {
    return [...this.made].filter(([, list]) => list.length).map(([id]) => id);
  }
}
