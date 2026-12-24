/**
 * The board on the screen beside another revision of the design: what is different, and which of the two is shown.
 *
 * It goes from the older revision to the newer one, whichever of them is on the screen. A revision can also be compared
 * with itself. Then it is what the unsaved edits have changed.
 */

import type { ViaClient } from "@via/api-client";
import type { Revision } from "@via/types";

import { errorMessage } from "@/lib/errors";
import { loadStudioBoard } from "@/lib/pcb/board-loader";
import { readAgain } from "@/lib/revisions";

import { compareBoards, type Difference } from "./compare";
import type { Beside, StudioController } from "./controller";
import { LiveBoard } from "./live-board";
import { Store } from "./store";

export interface ComparisonState {
  /** The revision that the board is compared with. Null: none is. */
  with: Revision | null;
  loading: boolean;
  /** Why it couldn't be loaded. */
  problem: string | null;
  /** What is different, once both boards are there. */
  rows: readonly Difference[] | null;
  /** The one that somebody looks at. */
  open: Difference | null;
  shown: Beside["shown"];
}

const NONE: ComparisonState = { with: null, loading: false, problem: null, rows: null, open: null, shown: "both" };

export class Comparison extends Store<ComparisonState> {
  private other: LiveBoard | null = null;
  private loading: AbortController | null = null;
  /** What the board on the screen was like when it was compared. */
  private version = -1;
  private was: readonly number[] = [];
  private now: readonly number[] = [];

  constructor(
    private readonly client: ViaClient,
    private readonly designId: string,
    private readonly revision: Pick<Revision, "id" | "revision_number">,
    private readonly c: StudioController,
    /** The person may have VIA read a file again. */
    private readonly editor: boolean,
    /** What to compare with first. */
    private readonly wanted?: Revision,
  ) {
    super(NONE);
  }

  /** Follows the board while Studio is open. The returned function ends it. */
  start(): () => void {
    const off = this.c.subscribe(() => {
      if (this.other && this.c.state.version !== this.version) this.work();
    });
    if (this.wanted) void this.open(this.wanted);
    return () => {
      off();
      this.close();
    };
  }

  /** Loads the other revision, and puts what is different on the screen. */
  async open(r: Revision): Promise<void> {
    this.close();
    const { signal } = (this.loading = new AbortController());
    this.set({ with: r, loading: true });
    let problem: string | null = null;
    try {
      if (this.editor && r.outdated) await readAgain(this.client, r.id, signal);
      const board = await loadStudioBoard(this.client, this.designId, r.id, signal);
      if (signal.aborted) return board.dispose();
      this.other = new LiveBoard(board);
      this.work();
    } catch (err) {
      if (signal.aborted) return;
      problem = errorMessage(err, `r${r.revision_number} couldn't be loaded. Please try again.`);
    }
    this.set({ loading: false, problem });
  }

  close = (): void => {
    this.loading?.abort();
    this.other?.board.dispose();
    this.loading = this.other = null;
    if (this.c.beside) this.c.compare(null);
    if (this.state.with) this.set(NONE);
  };

  /** The revision that the board is compared with comes before the one on the screen, or is the same. */
  private get older(): boolean {
    return (this.state.with?.revision_number ?? 0) <= this.revision.revision_number;
  }

  /** What the two boards are called. */
  get names(): Record<"older" | "newer", string> {
    const [other, here] = [`r${this.state.with?.revision_number}`, `r${this.revision.revision_number}${this.c.editor.history.cursor ? " with your edits" : ""}`];
    return this.older ? { older: other, newer: here } : { older: here, newer: other };
  }

  /** The two were read by different versions of VIA, which don't know the same things about a board. */
  get uneven(): boolean {
    return this.other !== null && this.other.board.info.schema_version !== this.c.board.info.schema_version;
  }

  /** Finds what is different from the board as it is now. What is open stays open, if it is still different. */
  private work(): void {
    const { other, c: { live, state }, older } = this;
    if (!other) return;
    const rows = older ? compareBoards(other, live) : compareBoards(live, other);
    const { open } = this.state;
    this.version = state.version;
    this.was = rows.flatMap((d) => d.was);
    this.now = rows.flatMap((d) => d.now);
    this.set({ rows, open: rows.find((d) => d.kind === open?.kind && d.name === open.name) ?? null });
    this.put();
  }

  private put(): void {
    const { other: live, older, was, now, show, close: leave, state: { shown, open } } = this;
    if (live) this.c.compare({ live, older, shown, was, now, open, show, leave });
  }

  show = (shown: Beside["shown"]): void => {
    this.set({ shown });
    this.put();
  };

  /** Goes back and forth between the two boards. */
  flip = (): void => this.show(this.state.shown === "older" ? "newer" : "older");

  /** Looks at one difference, or at all of them again. */
  pick = (open: Difference | null): void => {
    this.set({ open });
    this.put();
    this.c.showDifference();
  };
}
