/**
 * What the checks say about the board on the screen, and which finding is being looked at.
 *
 * With unsaved edits, the server checks the board as it is with them. That answer is the person's own and is gone after
 * an hour. Without any, it is the revision's own analysis: the one that everybody in the project sees.
 */

import type { ViaClient } from "@via/api-client";
import type { BoardCheck, BoardFinding } from "@via/types";

import { errorMessage } from "@/lib/errors";

import type { StudioController } from "./controller";
import { type DraftSync, NOTHING_STORED, type Stored } from "./draft-sync";
import { sameBoard } from "./edits";
import { untilDone } from "./jobs";
import { exists } from "./scene";
import { Store } from "./store";

export interface ChecksState {
  running: boolean;
  /** Why the last attempt failed. */
  problem: string | null;
  /** What was found last. It stays until there is something newer. */
  result: BoardCheck | null;
  /** The finding that is open. */
  open: BoardFinding | null;
}

const markOf = ({ region, severity }: BoardFinding) => region && { ...region, severity };

const STOPPED = "The check stopped unexpectedly. Please try again.";

export class Checks extends Store<ChecksState> {
  /** The edits that were on the board that `result` is about. */
  about = NOTHING_STORED;
  private live = false;
  private loaded = false;

  constructor(
    private readonly api: Pick<ViaClient, "analysis" | "drafts">,
    private readonly designId: string,
    private readonly revisionId: string,
    private readonly c: StudioController,
    private readonly sync: DraftSync | null,
    /** The fingerprint of the finding to open first. */
    private wanted: string | null = null,
  ) {
    super({ running: false, problem: null, result: null, open: null });
  }

  /** While somebody is there to wait for answers. The returned function ends it. */
  start(): () => void {
    this.live = true;
    return () => void (this.live = false);
  }

  /** Whether the result is about the board as it is now. */
  get current(): boolean {
    return sameBoard(this.about, this.c.editor.history);
  }

  /** What the server calls the check that the result is from. Null: there is no result. */
  get checked(): string | null {
    const { result } = this.state;
    return result && (result.run_id ? "revision" : this.about.version);
  }

  /** Shows what is known already: about the board with its edits, or else about the revision. */
  async load(): Promise<void> {
    if (this.loaded || this.state.running) return;
    this.loaded = true;
    const draft = this.sync?.stored;
    try {
      if (draft?.cursor) {
        const made = await this.answer(draft.version);
        if (made.status === "running") return await this.run();
        if (made.status === "done") return this.take(made, draft);
      }
      const made = await this.answer();
      if (made.status === "running") await this.follow(this.ofRevision());
      else if (made.status === "done") this.take(made, NOTHING_STORED);
    } catch (err) {
      this.loaded = false;
      this.set({ problem: errorMessage(err, "What was found before couldn't be loaded.") });
    }
  }

  private answer = (version?: string | null) => this.api.drafts.checked(this.designId, this.revisionId, version);

  /** Waits for the revision's own analysis. */
  private async ofRevision(): Promise<{ made: BoardCheck; about: Stored } | null> {
    const made = await untilDone(() => this.answer(), (a) => a.status !== "running", () => this.live);
    return made && { made, about: NOTHING_STORED };
  }

  /** Checks the board as it is on the screen. */
  async run(): Promise<void> {
    const { api, designId, sync, c } = this;
    const revision_id = this.revisionId;
    if (this.state.running || !sync || c.editor.undecided()) return;
    this.loaded = true;
    c.finishDrawing();
    await this.follow(
      c.editor.history.cursor
        ? sync.ask((version) => api.drafts.check(designId, { revision_id, version }), this.answer)
        : api.analysis.start(designId, { revision_id }).then(() => this.ofRevision()),
    );
  }

  private async follow(answer: Promise<{ made: BoardCheck; about: Stored } | null>): Promise<void> {
    this.set({ running: true, problem: null });
    let problem: string | null = null;
    try {
      const got = await answer;
      if (got?.made.status === "done") this.take(got.made, got.about);
      else if (got) problem = got.made.message ?? STOPPED;
    } catch (err) {
      problem = errorMessage(err, "The board couldn't be checked. Please try again.");
    }
    this.set({ running: false, problem });
  }

  /** What is open stays open, if it is still found. */
  private take(result: BoardCheck, about: Stored): void {
    const { wanted } = this;
    this.wanted = null;
    const was = wanted ?? this.state.open?.fingerprint;
    const now = result.findings.find((f) => f.fingerprint === was) ?? null;
    this.about = about;
    this.set({ result, open: now });
    if (wanted && !now) this.c.editor.notify("The last analysis of this revision doesn't have that finding.");
    if (wanted && now) this.show(now);
    else if (this.c.state.mark) this.c.setMark(now && markOf(now)); // it can be somewhere else by now
  }

  /** The object of a finding, if it is on the board and can be selected. */
  objectOf({ kind, id }: BoardFinding["objects"][number]): number | null {
    const i = kind === "net" || kind === "layer" || kind === "outline" ? undefined : this.c.live.find(id);
    return i !== undefined && exists(this.c.scene, i) ? i : null;
  }

  /** Opens a finding and shows on the board what it is about. */
  show(f: BoardFinding | null): void {
    const { c } = this;
    this.set({ open: f });
    if (!f) return c.setMark(null);
    const items = f.objects.flatMap((o) => this.objectOf(o) ?? []);
    const nets = f.objects.filter((o) => o.kind === "net");
    const net = nets.length === 1 ? c.scene.nets.findIndex((n) => n.name === nets[0]!.id) : -1;
    const layer = f.objects.find((o) => o.kind === "layer");
    if (layer) c.setActiveLayer(layer.id);
    c.showFinding({ items, net: net < 0 ? null : net, mark: markOf(f) });
  }

  /** Somebody has decided about it, for the whole project. */
  decided(id: string, { status, status_reason }: Pick<BoardFinding, "status" | "status_reason">): void {
    const { result, open } = this.state;
    const now = (f: BoardFinding) => (f.id === id ? { ...f, status, status_reason } : f);
    this.set({ result: result && { ...result, findings: result.findings.map(now), resolved: result.resolved.map(now) }, open: open && now(open) });
  }
}
