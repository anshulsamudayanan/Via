/**
 * What VIA's optimizer proposes for the board on the screen, and which proposal somebody looks at.
 *
 * A proposal is for the board that it was worked out for: after other edits it can still be read, but neither be put on
 * the board nor taken. Nothing of it is an edit before the person takes it.
 */

import type { ViaClient } from "@via/api-client";
import type { DraftProposals, Proposal, ProposedChange } from "@via/types";

import { errorMessage } from "@/lib/errors";
import { type GoalsInput, goalsBody, NEW_GOALS } from "@/lib/optimize-goals";

import type { StudioController } from "./controller";
import { type DraftSync, NOTHING_STORED } from "./draft-sync";
import { mergeEdits, sameBoard, storedEdit, type Transaction } from "./edits";
import { exists, KIND } from "./scene";
import { Store } from "./store";

export interface ProposalsState {
  /** What the optimizer is asked for next. */
  goals: GoalsInput;
  /** Of the parts, only those may move that are selected when it is asked. */
  onlySelected: boolean;
  running: boolean;
  /** Why the last attempt failed. */
  problem: string | null;
  /** What was proposed last. It stays until there is something newer. */
  result: Extract<DraftProposals, { status: "done" }> | null;
  open: Proposal | null;
  /** Changes that aren't wanted, of proposals that are. */
  without: ReadonlySet<ProposedChange>;
  /** Proposals that aren't wanted, by their hash: the same ones can come again. Only for as long as Studio is open. */
  rejected: ReadonlySet<string>;
}

export class Proposals extends Store<ProposalsState> {
  /** The edits that were on the board that `result` is for. */
  about = NOTHING_STORED;
  /** What the server calls the question that `result` answers. */
  request = "";
  private readonly steps = new WeakMap<Proposal, Transaction>();

  constructor(
    private readonly api: Pick<ViaClient, "drafts">,
    private readonly designId: string,
    private readonly revisionId: string,
    private readonly c: StudioController,
    private readonly sync: DraftSync | null,
  ) {
    super({ goals: NEW_GOALS, onlySelected: false, running: false, problem: null, result: null, open: null, without: new Set(), rejected: new Set() });
  }

  wish = (patch: Partial<Pick<ProposalsState, "goals" | "onlySelected">>): void => this.set(patch);

  /** Whether the proposals are for the board as it is now. */
  get current(): boolean {
    return sameBoard(this.about, this.c.editor.history);
  }

  /** Has the optimizer look at the board as it is. True once there are new proposals, or at least the answer that there are none. */
  async run(): Promise<boolean> {
    const { api: { drafts }, sync, c, designId, revisionId: revision_id } = this;
    if (this.state.running || !sync) return false;
    const goals = goalsBody(this.state.goals, new Set(c.scene.nets.map((n) => n.name)));
    if (!goals.ok) return this.refuse(goals.error);
    let { constraints } = goals.value;
    if (this.state.onlySelected) {
      const others = this.unselected();
      if (!others) return this.refuse("Select the parts that may move first.");
      constraints = { ...constraints, fixed_components: [...((constraints?.fixed_components as string[] | undefined) ?? []), ...others] };
    }
    c.finishDrawing();
    this.set({ running: true, problem: null });
    let asked = "";
    let problem: string | null = null;
    let done = false;
    try {
      const got = await sync.ask(
        async (version) => void (asked = (await drafts.optimize(designId, { ...goals.value, constraints, revision_id, version })).request),
        (version) => drafts.proposals(designId, revision_id, version, asked),
      );
      if (got?.made.status === "done") {
        done = true;
        this.about = got.about;
        this.request = asked;
        this.set({ result: got.made, without: new Set() });
        this.show(null);
      } else if (got) problem = got.made.status === "failed" ? got.made.message : "The optimizer stopped unexpectedly. Please try again.";
    } catch (err) {
      problem = errorMessage(err, "VIA couldn't look for improvements. Please try again.");
    }
    this.set({ running: false, problem });
    return done;
  }

  private refuse(problem: string): false {
    this.set({ problem });
    return false;
  }

  /** References of the parts that aren't selected. Null: no part is. */
  private unselected(): string[] | null {
    const { live, scene: s, editor } = this.c;
    const selected = new Set(editor.selected().filter((i) => s.kind[i] === KIND.component));
    if (!selected.size) return null;
    const out: string[] = [];
    for (let i = 0; i < s.count; i++) {
      const name = s.kind[i] === KIND.component && exists(s, i) && !selected.has(i) ? live.part(i).source.reference : null;
      if (name) out.push(name);
    }
    return out;
  }

  /** The changes that would be taken. */
  chosen(p: Proposal): ProposedChange[] {
    return p.changes.filter((ch) => !ch.blocked && !this.state.without.has(ch));
  }

  /** Why a proposal can be looked at, but not be taken. */
  objection({ validation: { status } }: Proposal): string | null {
    if (status === "failed") return "VIA's own checks find something wrong with it, so it can't be taken.";
    if (status === "unverified") return "It depends on a requirement that VIA can't check, so it can't be taken.";
    return null;
  }

  /** Whether it is on the board now, as an edit. */
  isTaken(p: Proposal): boolean {
    const { transactions, cursor } = this.c.editor.history;
    const at = transactions.indexOf(this.steps.get(p)!);
    return at >= 0 && at < cursor;
  }

  /** Opens a proposal and shows on the board what it would change. */
  show(p: Proposal | null): void {
    this.set({ open: p });
    this.look();
    const area = this.c.editor.preview?.area;
    if (area) this.c.bringIntoView(area);
  }

  /** Puts the changes that are chosen on the board, for a look. Without any, or for another board, the board as it is. */
  look = (): void => {
    const { open } = this.state;
    const changes = open && this.current ? this.chosen(open) : [];
    this.c.editor.propose(`Optimize: ${open?.title}`, mergeEdits(changes.flatMap((ch) => ch.edits.map(storedEdit))));
  };

  /** Leaves changes out of the proposal, or takes them in again. */
  leaveOut(changes: readonly ProposedChange[], out: boolean): void {
    const without = new Set(this.state.without);
    for (const ch of changes) {
      if (out) without.add(ch);
      else without.delete(ch);
    }
    this.set({ without });
    this.look();
  }

  /** Makes what is on the screen an edit. Only what is on the screen can be taken. */
  take = (): void => {
    const { open } = this.state;
    const { editor } = this.c;
    if (!open || this.objection(open) || !editor.accept()) return;
    this.steps.set(open, editor.history.transactions.at(-1)!);
    this.set({});
  };

  reject(p: Proposal, no: boolean): void {
    const rejected = new Set(this.state.rejected);
    if (no) rejected.add(p.candidate_hash);
    else rejected.delete(p.candidate_hash);
    this.set({ rejected });
    if (no) this.show(null);
  }
}
