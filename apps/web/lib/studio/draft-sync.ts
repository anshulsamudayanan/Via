/**
 * Keeps the edits on VIA's server while they are made, and turns them into the next revision when they are saved.
 *
 * What is sent is the difference between the history here and the one the server has: how many transactions still
 * hold, the new ones, and how many are in effect. One request at a time, and a request without an answer is repeated
 * as it was, which the server recognizes. The rules are in docs/CHANGE_MANAGEMENT.md, "Studio drafts".
 */

import { ApiError, type ViaClient } from "@via/api-client";
import type { ChangeSet, DesignDraft, DraftUpdate } from "@via/types";

import { errorMessage } from "@/lib/errors";
import { uuid } from "@/lib/uuid";

import type { StudioController } from "./controller";
import { type Edit, type Edits, NO_EDITS, sameBoard, storedEdit, type Transaction, ZONES } from "./edits";
import { temporary, untilDone } from "./jobs";
import { Store } from "./store";

export interface SyncState {
  /**
   * Where the edits are. `stored`: with the server. `sending`: on their way, or about to be. `waiting`: in this tab only, trying
   * again. `conflict`: another tab has edited this board too. `outdated`: there is a newer revision, and edits to this
   * one lead nowhere. `stopped`: the server doesn't take them.
   */
  store: "stored" | "sending" | "waiting" | "conflict" | "outdated" | "stopped";
  /** What is wrong, until it is over. */
  problem: string | null;
  saving: boolean;
  /** KiCad is filling the zones of the board as it was when that was asked for. */
  filling: boolean;
  /** Why the last attempt to save failed. `outdated`: the design has a newer revision, so it would fail again. */
  failure: { message: string; refused: { target: { kind: string; id: string; label?: string | null }; reason: string }[]; outdated?: boolean } | null;
}

/** Edits are sent this long after the first of them, so a burst goes in one request. */
const DELAY_MS = 500;
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];
/** The most new transactions the server takes in one request. */
const MAX_APPEND = 500;

const CONFLICT = "draft_conflict";
const OUTDATED = "base_not_current";

/** A version of the draft that the server has, and the edits in it. */
export interface Stored extends Edits {
  readonly version: string | null;
}

/** The board as it is in the file. */
export const NOTHING_STORED: Stored = { ...NO_EDITS, version: null };

export const NOTHING_TO_STORE: SyncState = { store: "stored", problem: null, saving: false, filling: false, failure: null };

export class DraftSync extends Store<SyncState> {
  /** What the server has. */
  stored!: Stored;
  /** A request that was sent and not answered. Nothing else may be sent before it is. */
  private unanswered: { body: DraftUpdate; makes: Edits } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private wake: () => void = () => undefined;
  private live = false;

  constructor(
    private readonly api: Pick<ViaClient, "drafts" | "changes">,
    private readonly designId: string,
    private readonly revisionId: string,
    private readonly c: StudioController,
    readonly draft: DesignDraft,
    /** The edits are in a new revision now. `result`: what KiCad did with the file, and what it says about it. */
    private readonly onSaved: (revisionId: string, result: ChangeSet["result"]) => void,
  ) {
    super(NOTHING_TO_STORE);
    this.take(draft);
    const save = draft.save;
    if (save?.status === "failed") this.set({ failure: { message: save.error_message ?? "The board couldn't be saved.", refused: save.refused } });
  }

  /** Puts the edits that the server has on the board. */
  private take({ version, transactions: made, cursor }: DesignDraft): void {
    const transactions = made.map(({ label, changes }) => ({ label, changes: changes.map(storedEdit) }));
    this.stored = { version, transactions, cursor };
    this.c.editor.load(transactions, cursor);
  }

  /** Starts to follow the edits. The returned function stops it, after sending what is left. */
  start(): () => void {
    this.live = true;
    const off = this.c.subscribe(() => this.changed());
    const now = () => void this.push();
    const hidden = () => document.visibilityState === "hidden" && now();
    // The browser asks before it closes a tab that has edits nobody else has. They are sent meanwhile.
    const leaving = (e: BeforeUnloadEvent) => {
      if (!this.behind()) return;
      e.preventDefault();
      now();
    };
    window.addEventListener("online", now);
    window.addEventListener("beforeunload", leaving);
    document.addEventListener("visibilitychange", hidden);
    const save = this.draft.save;
    if (save?.status === "applying") {
      // The page was opened again while its edits were being saved.
      this.set({ saving: true });
      this.c.setEditable(false);
      void this.finish(save.change_set_id);
    }
    return () => {
      off();
      now();
      this.live = false;
      window.removeEventListener("online", now);
      window.removeEventListener("beforeunload", leaving);
      document.removeEventListener("visibilitychange", hidden);
    };
  }

  private get history(): Edits {
    return this.c.editor.history;
  }

  /** Whether there is anything the server doesn't have. */
  private behind(): boolean {
    return this.history.transactions !== this.stored.transactions || this.history.cursor !== this.stored.cursor;
  }

  /** The server won't take anything until the person has decided what to do. */
  private get blocked(): boolean {
    return this.state.store === "conflict" || this.state.store === "outdated" || this.state.store === "stopped";
  }

  private changed(): void {
    if (!this.behind() || this.running || this.timer !== null || this.blocked) return;
    this.timer = setTimeout(() => void this.push(), DELAY_MS);
    this.set({ store: "sending" });
  }

  private next(): { body: DraftUpdate; makes: Edits } {
    const { stored } = this;
    const { transactions, cursor } = this.history;
    let keep = 0;
    while (keep < stored.transactions.length && stored.transactions[keep] === transactions[keep]) keep++;
    const upTo = Math.min(transactions.length, keep + MAX_APPEND);
    const makes = { transactions: upTo < transactions.length ? transactions.slice(0, upTo) : transactions, cursor: Math.min(cursor, upTo) };
    const append = transactions.slice(keep, upTo).map(({ label, changes }) => ({ label, changes: changes as unknown as DraftUpdate["append"][number]["changes"] }));
    return { makes, body: { revision_id: this.revisionId, version: stored.version, next_version: uuid(), keep, append, cursor: makes.cursor } };
  }

  /** Sends everything the server doesn't have, and keeps trying. Does nothing but hurry when that is going on already. */
  private async push(): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.running) return this.wake();
    if (this.blocked || (this.state.store === "stored" && !this.behind())) return;
    this.running = true;
    this.set({ store: "sending", problem: null });
    let failures = 0;
    while (this.behind() || this.unanswered) {
      const request = (this.unanswered ??= this.next());
      try {
        const { version } = await this.api.drafts.update(this.designId, request.body);
        this.stored = { version, ...request.makes };
        this.unanswered = null;
        failures = 0;
      } catch (err) {
        if (!temporary(err)) {
          this.unanswered = null;
          this.stop(err);
          break;
        }
        const signedOut = (err as ApiError).status === 401;
        this.set({ store: "waiting", problem: signedOut ? "You have been signed out. Sign in again in another tab to keep your edits." : "VIA can't be reached. Your newest edits are only in this tab until it answers." });
        if (!this.live) break;
        await new Promise<void>((resolve) => {
          this.wake = () => {
            clearTimeout(timer);
            this.wake = () => undefined;
            this.set({ store: "sending" });
            resolve();
          };
          const timer = setTimeout(this.wake, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
        });
      }
    }
    this.running = false;
    if (this.state.store === "sending") this.set({ store: "stored", problem: null });
  }

  /** The server has refused the edits, and would again. */
  private stop(err: unknown): void {
    const code = err instanceof ApiError && err.code;
    if (code === CONFLICT) this.set({ store: "conflict", problem: "This board has been edited in another tab or window too. Which edits should count?" });
    else if (code === OUTDATED) this.set({ store: "outdated", problem: "This board has a newer revision by now. Edits to this one can't be stored any more." });
    else this.set({ store: "stopped", problem: errorMessage(err, "VIA couldn't store your edits.") });
  }

  /** After a conflict: puts what is on the screen in the place of what the other tab stored. Also tries again after a refusal. */
  async keepMine(): Promise<void> {
    try {
      const { version } = await this.api.drafts.get(this.designId, this.revisionId);
      this.stored = { version, transactions: [], cursor: 0 };
      this.set({ store: "stored", problem: null });
      await this.push();
    } catch (err) {
      this.set({ problem: errorMessage(err) });
    }
  }

  /** After a conflict: goes on from what the other tab stored. */
  async takeTheirs(): Promise<void> {
    try {
      this.take(await this.api.drafts.get(this.designId, this.revisionId));
      this.set({ store: "stored", problem: null });
    } catch (err) {
      this.set({ problem: errorMessage(err) });
    }
  }

  /** Undoes everything, for good. */
  async discard(): Promise<void> {
    if (!(await this.settled())) return;
    try {
      await this.api.drafts.discard(this.designId, this.revisionId);
      const none: readonly Transaction[] = [];
      this.stored = { version: null, transactions: none, cursor: 0 };
      this.c.editor.load(none, 0);
      this.set({ failure: null });
    } catch (err) {
      this.set({ problem: errorMessage(err) });
      throw err;
    }
  }

  /** Hurries, and waits for the first answer. What the server has then, when that is everything; else null. */
  async settled(): Promise<Stored | null> {
    void this.push();
    while (this.state.store === "sending") {
      await new Promise<void>((resolve) => {
        const off = this.subscribe(() => (off(), resolve()));
      });
    }
    return this.state.store === "stored" ? this.stored : null;
  }

  /**
   * Has the server work something out for the board as it is now, and waits for the answer: `start` asks for it and
   * `answer` for how it is going, both for the version that the server has by then. `about` are the edits in that
   * version: the board can be another one when the answer is there. Null: the edits couldn't be stored, or nobody waits.
   */
  async ask<A extends { status: string }>(start: (version: string | null) => Promise<unknown>, answer: (version: string | null) => Promise<A>): Promise<{ made: Exclude<A, { status: "running" }>; about: Stored } | null> {
    const about = await this.settled();
    if (!about) return null;
    await start(about.version);
    const made = await untilDone(() => answer(about.version), (a) => a.status !== "running", () => this.live);
    return made && { made: made as Exclude<A, { status: "running" }>, about };
  }

  /** Has KiCad fill the zones of the board as it is. Their copper comes as one step, which can be undone. */
  async fill(): Promise<void> {
    const { editor, state, live } = this.c;
    const { drafts } = this.api;
    if (this.state.filling || this.state.saving || !state.editable) return;
    this.c.finishDrawing();
    this.set({ filling: true });
    let problem: string | null = null;
    try {
      const filled = await this.ask((version) => drafts.fill(this.designId, { revision_id: this.revisionId, version }), (version) => drafts.filled(this.designId, this.revisionId, version));
      if (!filled) return;
      if (filled.made.status === "failed") problem = filled.made.message;
      else if (this.state.saving) return; // a save fills the zones itself
      else if (!sameBoard(filled.about, this.history)) problem = "The board was changed while KiCad was filling the zones. Fill them again.";
      else {
        const edit: Edit = { kind: "fill_zones", target: { kind: "zones", id: ZONES }, after: {} };
        live.addFill(edit, filled.made);
        editor.commit("Fill zones", [edit]);
      }
    } catch (err) {
      problem = errorMessage(err, "The zones couldn't be filled. Please try again.");
    } finally {
      this.set({ filling: false });
      if (problem) editor.notify(problem);
    }
  }

  /** Makes the next revision of the edits in effect. */
  async save(): Promise<void> {
    if (this.state.saving || this.c.editor.undecided()) return;
    this.c.beside?.leave(); // what is saved is the board on the screen, and that is all there is on it then
    if (!this.c.state.editable) return;
    this.c.finishDrawing(); // what was clicked of a track or a shape is saved too
    this.c.setEditable(false);
    this.set({ saving: true, failure: null });
    try {
      if (await this.settled()) {
        const set = await this.api.drafts.save(this.designId, { revision_id: this.revisionId, version: this.stored.version });
        return await this.finish(set.id);
      }
    } catch (err) {
      const code = err instanceof ApiError && err.code;
      if (code === CONFLICT) this.stop(err);
      else return this.saveFailed(errorMessage(err, "The board couldn't be saved. Please try again."), [], code === OUTDATED);
    }
    // `problem` says why it can't be saved now.
    this.set({ saving: false });
    this.c.setEditable(true);
  }

  private saveFailed(message: string, refused: NonNullable<SyncState["failure"]>["refused"] = [], outdated = false): void {
    this.set({ saving: false, failure: { message, refused, outdated } });
    this.c.setEditable(true);
  }

  /** Waits until a save is done. */
  private async finish(id: string): Promise<void> {
    try {
      const set = await untilDone(() => this.api.changes.status(id), (s) => s.status !== "applying", () => this.live);
      if (!set) return;
      if (set.status === "applied" && set.result_revision_id) return this.onSaved(set.result_revision_id, set.result);
      const save = await this.api.drafts.get(this.designId, this.revisionId).then((d) => d.save, () => null);
      this.saveFailed(set.error_message ?? "The board couldn't be saved.", save?.refused);
    } catch (err) {
      this.saveFailed(errorMessage(err));
    }
  }

  dismissFailure = (): void => this.set({ failure: null });
}
