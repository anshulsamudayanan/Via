/**
 * A proposal on the board that nobody has agreed to yet: the board as it would be, beside the board as it is.
 *
 * Its edits are in effect on the screen only. They aren't in the history, so nothing of them is stored or saved, and
 * while they are there nothing else can be edited. Taking the proposal makes them one step in the history.
 */

import type { Point } from "@via/types";

import { type Bounds, extend } from "@/lib/pcb/geometry";

import { Clearance } from "./clearance";
import { placementOf } from "./component-state";
import type { Editor } from "./editor";
import { type Edit, EditHistory, mergeEdits } from "./edits";
import type { LiveBoard } from "./live-board";
import { exists, KIND, objectBounds } from "./scene";

/** With more tracks and vias than this, nobody waits for what each of them is too close to. */
const MAX_CHECKED = 20_000;

/** What is wrong with a board, as far as the editor can tell by itself. */
export interface Measured {
  /** Connections that are missing. */
  missing: number;
  /** Nets that touch each other. */
  shorts: number;
  /** Tracks and vias that are too close to something. Null: there are too many of them to look at. */
  close: number | null;
}

type Move = Extract<Edit, { kind: "edit_component" }>;
const isMove = (e: Edit): e is Move => e.kind === "edit_component" && (["x", "y", "rotation", "side"] as const).some((k) => e.after[k] !== undefined);

export class Preview {
  /** What makes it, one edit per object. */
  readonly edits: readonly Edit[];
  readonly before: Measured;
  readonly after: Measured;
  /** Parts that go somewhere else. */
  readonly moves: readonly { from: Point; to: Point }[];
  /** Everything that changes is in here, where it is and where it would be. */
  readonly area: Bounds | null;
  /** Whether the board on the screen is the proposed one, or the one there is. */
  shown = true;
  private readonly proposed = new EditHistory();
  private readonly ids: ReadonlySet<string>;

  constructor(
    private readonly editor: Editor,
    private readonly live: LiveBoard,
    /** What the history will call it. */
    readonly label: string,
    wanted: readonly Edit[],
    /** Tracks go along with the parts that move, as when they are dragged. */
    readonly follow: boolean,
  ) {
    const { history } = editor;
    this.before = this.measure();
    this.proposed.set(history.transactions.slice(0, history.cursor), history.cursor);
    const moves = wanted.filter(isMove);
    this.moves = moves.flatMap(({ target, after: { x, y } }) => {
      const from = placementOf(live.part(live.find(target.id)!).source);
      const to = { x: x ?? from.x, y: y ?? from.y };
      return to.x === from.x && to.y === from.y ? [] : [{ from, to }];
    });
    const was = this.bounds(wanted);

    const made: Edit[] = wanted.filter((e) => !isMove(e));
    this.put(made);
    // A track can lead from one moved part to another. The second one takes it from where the first has left it.
    for (let rest = follow ? moves : []; rest.length; ) {
      const taken = new Set<string>();
      const later: Move[] = [];
      for (const m of rest) {
        const edits = editor.sentTo(live.find(m.target.id)!, m.after).edits();
        if (edits.some((e) => taken.has(e.target.id))) later.push(m);
        else {
          for (const e of edits) taken.add(e.target.id);
          made.push(...edits);
        }
      }
      this.put(made);
      rest = later;
    }
    this.edits = mergeEdits([...made, ...moves]);
    this.put(this.edits);
    this.ids = new Set(this.edits.map((e) => e.target.id));
    this.after = this.measure();
    const now = this.bounds(this.edits);
    if (was && now) for (const [x, y] of [[was.minX, was.minY], [was.maxX, was.maxY]] as const) extend(now, x, y);
    this.area = now ?? was;
  }

  /** What changes, as objects of the scene that are on the board as it is shown now. */
  get items(): number[] {
    return this.itemsOf(this.edits);
  }

  private itemsOf(edits: readonly Edit[]): number[] {
    return edits.map((e) => this.live.find(e.target.id)).filter((i) => i !== undefined && exists(this.live.scene, i)) as number[];
  }

  private bounds(edits: readonly Edit[]): Bounds | null {
    return objectBounds(this.live.scene, this.itemsOf(edits));
  }

  private put(changes: readonly Edit[]): void {
    const { transactions, cursor } = this.editor.history;
    this.live.update(this.proposed.set([...transactions.slice(0, cursor), { label: this.label, changes: [...changes] }], cursor + 1), this.proposed);
  }

  private measure(): Measured {
    const { live, editor: { connectivity } } = this;
    const { scene: s } = live;
    const copper: number[] = [];
    for (let i = 0; i < s.count; i++) if ((s.kind[i] === KIND.track || s.kind[i] === KIND.via) && exists(s, i)) copper.push(i);
    const clearance = copper.length > MAX_CHECKED ? null : new Clearance(live);
    return { missing: connectivity.missing.length, shorts: connectivity.shorts.length, close: clearance && copper.filter((i) => clearance.of(i)).length };
  }

  /** Puts the proposed board on the screen, or the one there is. */
  show(proposed: boolean): void {
    if (proposed === this.shown) return;
    this.shown = proposed;
    this.live.update(this.ids, proposed ? this.proposed : this.editor.history);
  }
}
