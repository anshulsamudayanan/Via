/**
 * What has been done to a board since its revision was opened: transactions, and how many of them are in effect.
 *
 * An edit says what an object's state *is* afterwards, never by how much it changed, so undoing, redoing and
 * loading a draft again can't drift. The server keeps the same list: docs/CHANGE_MANAGEMENT.md, "Studio drafts".
 */

import type { Point } from "@via/types";

import type { ComponentState, NewComponentState } from "./component-state";

interface Target {
  kind: "component" | "track" | "via";
  id: string;
  label?: string | null;
}

export type Edit =
  | { kind: "edit_component"; target: Target; after: ComponentState }
  | { kind: "add_component"; target: Target; after: NewComponentState }
  | { kind: "remove_component"; target: Target; after: Record<string, never> }
  | { kind: "set_track_ends"; target: Target; after: { start?: Point; end?: Point } }
  | { kind: "move_via"; target: Target; after: Point };

/** One action of the person's, undone and redone as a whole. Never changed once made. */
export interface Transaction {
  readonly label: string;
  readonly changes: readonly Edit[];
}

/** What the server keeps of one draft, and what it saves in one go: services/drafts.py and services/changes.py. */
export const MAX_TRANSACTIONS = 2_000;
export const MAX_DRAFT_CHANGES = 50_000;
export const MAX_SAVED_CHANGES = 10_000;

const MAPS = ["properties", "flags", "pad_nets"] as const;

/** Two edits of one object as a single one, the later one counting. `collapse` in via_opt/changes.py does the same. */
function merge(a: Edit, b: Edit): Edit {
  if (b.kind === "remove_component") return b;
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
    net.set(c.target.id, was ? merge(was, c) : c);
  }
  return [...net.values()];
}

export class EditHistory {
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
