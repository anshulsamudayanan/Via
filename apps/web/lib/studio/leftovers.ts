/**
 * The person's unsaved edits that aren't on the board: to another revision, which was current when they were made, or
 * kept in this browser while VIA couldn't be reached and overtaken since. They can go on here.
 *
 * The server says which of them fit this board (via_opt/rebase.py). Those become one step in the history. The old ones
 * are only thrown away once all of them are here and stored, or when the person says so.
 */

import type { ViaClient } from "@via/api-client";
import type { DesignDraft, EditRemark, Revision } from "@via/types";

import { errorMessage } from "@/lib/errors";

import type { StudioController } from "./controller";
import type { DraftSync } from "./draft-sync";
import { type Edit, mergeEdits, sameBoard, storedEdit, type Transaction } from "./edits";
import { Store } from "./store";
import { inEffect, resumed, type UnsentEdits } from "./unsent";

export interface Leftover {
  revisionId: string;
  /** Of that revision. */
  number: number;
  /** How many edits VIA has, and how many more are only in this browser. */
  stored: number;
  here: number;
  /** They have been brought here except for this many, which don't fit this board. */
  unfit?: number;
}

export interface LeftoversState {
  list: readonly Leftover[];
  /** The revision whose edits are being brought here. */
  busy: string | null;
  problem: string | null;
  /** What there is to say about the last ones that were brought here. `some`: at least one of them fits. */
  brought: { number: number; some: boolean; refused: readonly EditRemark[]; notes: readonly EditRemark[] } | null;
}

export class Leftovers extends Store<LeftoversState> {
  constructor(
    private readonly api: Pick<ViaClient, "drafts">,
    private readonly designId: string,
    private readonly revision: Revision,
    revisions: readonly Revision[],
    private readonly c: StudioController,
    private readonly sync: DraftSync | null,
    private readonly unsent: UnsentEdits,
    stored: DesignDraft["others"],
  ) {
    super({ list: [], busy: null, problem: null, brought: null });
    if (!sync) return; // the project can't be edited now
    const list = new Map<string, Leftover>(stored.map((o) => [o.revision_id, { revisionId: o.revision_id, number: o.revision_number, stored: o.edits, here: 0 }]));
    for (const { edits } of this.kept()) {
      const { revisionId } = edits;
      const number = revisions.find((r) => r.id === revisionId)?.revision_number;
      const here = inEffect(edits).length;
      if (number === undefined || !here) continue;
      const known = list.get(revisionId) ?? { revisionId, number, stored: 0, here: 0 };
      list.set(revisionId, { ...known, here: known.here + here });
    }
    this.set({ list: [...list.values()].sort((a, b) => b.number - a.number) });
  }

  /** What this browser has of other tabs: this one's own edits are on the board. */
  private kept(revisionId?: string) {
    return this.unsent.all().filter(({ tab, edits }) => tab !== this.sync?.tab && (!revisionId || edits.revisionId === revisionId));
  }

  /** All of them, the server's first and what this browser has on top. Those to this revision that VIA has are on the board already. */
  private async edits({ revisionId }: Leftover): Promise<Edit[]> {
    const other = revisionId !== this.revision.id;
    const draft = other ? await this.api.drafts.get(this.designId, revisionId) : { version: null, transactions: [], cursor: 0 };
    const stored = { ...draft, transactions: draft.transactions.map(({ label, changes }): Transaction => ({ label, changes: changes.map(storedEdit) })) };
    let made: readonly Transaction[] = stored.transactions.slice(0, stored.cursor);
    for (const { edits } of this.kept(revisionId)) {
      const all = other ? resumed(stored, edits) : null;
      made = all ? all.transactions.slice(0, all.cursor) : [...made, ...inEffect(edits)];
    }
    return mergeEdits(made.flatMap((t) => t.changes));
  }

  /** Makes them edits to this board, as far as they fit. */
  async bring(left: Leftover): Promise<void> {
    const { sync, designId, c, c: { editor }, api: { drafts } } = this;
    if (this.state.busy || !sync || editor.undecided()) return;
    c.beside?.leave();
    if (!c.state.editable) return;
    c.finishDrawing();
    this.set({ busy: left.revisionId, problem: null, brought: null });
    let problem: string | null = null;
    try {
      const about = await sync.settled();
      if (!about) return; // the notice about that is there already
      const made = await this.edits(left);
      const got = made.length ? await drafts.bringOver(designId, { revision_id: this.revision.id, version: about.version, made_on: left.revisionId, changes: made as Parameters<typeof drafts.bringOver>[1]["changes"] }) : null;
      const { refused, notes } = got ?? { refused: [], notes: [] };
      const changes = (got?.changes ?? []).map(storedEdit);
      const from = `Edits to r${left.number}`;
      if (!sameBoard(about, editor.history)) problem = "The board was changed meanwhile. Please try again.";
      else if (!changes.length || editor.commit(from, changes, changes.map((e) => e.target.id))) {
        if (!changes.length && !refused.length) editor.notify(`All your edits to r${left.number} are in this board already.`);
        else if (!refused.length && !notes.length) editor.notify(`Your edits to r${left.number} are on this board now, as one step.`);
        else this.set({ brought: { number: left.number, some: changes.length > 0, refused, notes } });
        if (refused.length) this.set({ list: this.state.list.map((l) => (l.revisionId === left.revisionId ? { ...l, unfit: refused.length } : l)) });
        else if (await sync.settled()) await this.drop(left);
      }
    } catch (err) {
      problem = errorMessage(err, "VIA couldn't bring your edits here. Please try again.");
    } finally {
      this.set({ busy: null, problem });
    }
  }

  async discard(left: Leftover): Promise<void> {
    try {
      await this.drop(left);
      this.set({ problem: null });
    } catch (err) {
      this.set({ problem: errorMessage(err) });
    }
  }

  dismiss = (): void => this.set({ brought: null });

  private async drop({ revisionId, stored }: Leftover): Promise<void> {
    if (stored) await this.api.drafts.discard(this.designId, revisionId);
    for (const { tab } of this.kept(revisionId)) this.unsent.forget(tab);
    this.set({ list: this.state.list.filter((l) => l.revisionId !== revisionId) });
  }
}
