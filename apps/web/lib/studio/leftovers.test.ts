import { ApiError, type ViaClient } from "@via/api-client";
import type { DesignDraft, EditsHere, PCBDesign, Revision } from "@via/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DraftServer } from "@/test/draft-server";
import fixture from "@/test/fixtures/reference-board.json";
import { revision } from "@/test/helpers";
import { openBoard } from "@/test/studio-board";

import { StudioController } from "./controller";
import { DraftSync } from "./draft-sync";
import type { Edit, Transaction } from "./edits";
import { Leftovers } from "./leftovers";
import { DEFAULT_PREFS } from "./preferences";
import { type Unsent, UnsentEdits } from "./unsent";

const [R1, C1] = [1, 2].map((n) => `a1f0b6a4-0000-4000-8000-00000000000${n}`) as [string, string];
const edit = (id: string, label: string, after: object): Edit => ({ kind: "edit_component", target: { kind: "component", id, label }, after });
const step = (label: string, ...changes: Edit[]): Transaction => ({ label, changes });
const [first, second] = [revision({ id: "r1", revision_number: 1 }), revision({ id: "r2", revision_number: 2 })];

const unsent = new UnsentEdits("u1", "d1");
/** The board on the screen is r2, whose draft this has. */
let server: DraftServer;
/** The draft of r1. */
let old: { version: string | null; cursor: number; transactions: Transaction[] };
let c: StudioController;
let sync: DraftSync;
let left: Leftovers;
let stop: () => void;
const said = vi.fn();
/** Without an answer of its own, everything fits. */
const bringOver = vi.fn<(design: string, body: { changes: Edit[] }) => Promise<EditsHere>>();
const discard = vi.fn();
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const x = () => c.live.part(c.live.find(R1)!).source.position.x;
const others = (edits: number): DesignDraft["others"] => [{ revision_id: "r1", revision_number: 1, edits, updated_at: "2026-12-22T10:00:00Z" }];

async function open(stored: DesignDraft["others"], editor = true) {
  c = new StudioController(openBoard(structuredClone(fixture) as unknown as PCBDesign), { ...DEFAULT_PREFS });
  c.setEditable(editor);
  c.editor.onNotice(said);
  const drafts = { ...server.drafts, bringOver, discard, get: async (design: string, id: string) => (id === "r1" ? structuredClone(old) : server.drafts.get()) };
  const client = { drafts, changes: server.changes } as unknown as ViaClient;
  sync = new DraftSync(client, "d1", "r2", c, await server.drafts.get(), vi.fn(), unsent);
  stop = sync.start();
  left = new Leftovers(client, "d1", second, [first, second] as Revision[], c, editor ? sync : null, unsent, stored);
}
/** Brings the first ones here, and lets everything that waits happen. */
async function bring() {
  const done = left.bring(left.state.list[0]!);
  await pass(1000);
  await done;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  server = new DraftServer();
  old = { version: "v3", cursor: 2, transactions: [step("Move R1", edit(R1, "R1", { x: 111 })), step("Value", edit(R1, "R1", { value: "4k7" })), step("Undone", edit(C1, "C1", { x: 1 }))] };
  for (const mock of [said, discard, bringOver]) mock.mockReset();
  bringOver.mockImplementation(async (_, { changes }) => ({ changes: changes as unknown as EditsHere["changes"], refused: [], notes: [] }));
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("edits to another revision", () => {
  it("go on here as one step, and are thrown away there once they are stored here", async () => {
    await open(others(2));
    expect(left.state.list).toEqual([{ revisionId: "r1", number: 1, stored: 2, here: 0 }]);
    c.editor.moveTo(c.live.find(C1)!, { x: 122 }); // this board has edits of its own
    discard.mockImplementation(() => expect(server.transactions.map((t) => t.label)).toEqual(["Move C1", "Edits to r1"]));
    await bring();
    // One edit for each object: what has been undone isn't in it.
    expect(bringOver).toHaveBeenCalledWith("d1", { revision_id: "r2", version: expect.any(String), made_on: "r1", changes: [edit(R1, "R1", { x: 111, value: "4k7" })] });
    expect([x(), c.editor.history.transactions.map((t) => t.label), c.state.selection.length]).toEqual([111, ["Move C1", "Edits to r1"], 1]);
    expect(discard).toHaveBeenCalledWith("d1", "r1");
    expect(said).toHaveBeenLastCalledWith("Your edits to r1 are on this board now, as one step.");
    expect(left.state).toEqual({ list: [], busy: null, problem: null, brought: null });
    c.editor.undo();
    expect(x()).toBe(110);
  });

  it("stay there when some of them don't fit here, with the reasons", async () => {
    const refused = [{ target: { kind: "component", id: "gone", label: "R9" }, reason: "It isn't in this revision any more." }];
    const notes = [{ target: { kind: "component", id: R1, label: "R1" }, reason: "Position changed in this revision too, and your edit replaces that." }];
    bringOver.mockResolvedValue({ changes: [edit(R1, "R1", { x: 111 }) as unknown as EditsHere["changes"][number]], refused, notes });
    await open(others(2));
    await bring();
    expect([x(), discard.mock.calls.length, left.state.list]).toEqual([111, 0, [{ revisionId: "r1", number: 1, stored: 2, here: 0, unfit: 1 }]]);
    expect(left.state.brought).toEqual({ number: 1, some: true, refused, notes });
    left.dismiss();
    await left.discard(left.state.list[0]!);
    expect([discard.mock.calls.length, left.state.list, left.state.brought]).toEqual([1, [], null]);
  });

  it("are done with when this revision has them already", async () => {
    bringOver.mockResolvedValue({ changes: [], refused: [], notes: [] });
    await open(others(2));
    await bring();
    expect([c.editor.history.transactions, discard.mock.calls.length, left.state.list]).toEqual([[], 1, []]);
    expect(said).toHaveBeenLastCalledWith("All your edits to r1 are in this board already.");
  });

  it("don't come when that wouldn't be right, or doesn't work", async () => {
    await open(others(2));
    bringOver.mockImplementationOnce(async (_, { changes }) => {
      c.editor.moveTo(c.live.find(C1)!, { x: 122 });
      return { changes: changes as unknown as EditsHere["changes"], refused: [], notes: [] };
    });
    await bring();
    expect([x(), left.state.problem, left.state.busy]).toEqual([110, "The board was changed meanwhile. Please try again.", null]);
    bringOver.mockRejectedValueOnce(new ApiError(503, "storage_unavailable", "The design couldn't be loaded."));
    await bring();
    expect([x(), left.state.problem]).toEqual([110, "The design couldn't be loaded."]);
    c.setEditable(false); // the board is being saved
    await bring();
    expect(bringOver).toHaveBeenCalledTimes(2);
    c.setEditable(true);
    await bring();
    expect([x(), left.state.problem, left.state.list]).toEqual([111, null, []]);
    // Somebody who may not edit any more isn't offered any.
    stop();
    await open(others(2), false);
    expect(left.state.list).toEqual([]);
  });
});

describe("edits that only this browser has", () => {
  const kept = (over: Partial<Unsent>): Unsent => ({ revisionId: "r1", version: "v3", keep: 1, sent: null, append: [step("Move R1", edit(R1, "R1", { x: 115 })), step("Undone", edit(C1, "C1", { x: 2 }))], cursor: 2, ...over });

  it("come on top of what VIA has, and go with it", async () => {
    unsent.keep("tab", kept({}));
    unsent.keep("of a design that is gone", kept({ revisionId: "r9" }));
    await open(others(2));
    expect(left.state.list).toEqual([{ revisionId: "r1", number: 1, stored: 2, here: 1 }]);
    await bring();
    expect(bringOver.mock.calls[0]![1].changes).toEqual([edit(R1, "R1", { x: 115 })]); // the value was undone in that tab
    expect([x(), discard.mock.calls.length, unsent.all().map((u) => u.tab)]).toEqual([115, 1, ["of a design that is gone"]]);
  });

  it("are all that is left when the rest was saved from another tab", async () => {
    old = { version: null, cursor: 0, transactions: [] };
    unsent.keep("tab", kept({}));
    await open([]);
    expect(left.state.list).toEqual([{ revisionId: "r1", number: 1, stored: 0, here: 1 }]);
    await bring();
    expect([x(), discard.mock.calls.length, left.state.list, unsent.all()]).toEqual([115, 0, [], []]);
  });

  it("can be to this revision, from before it was edited elsewhere", async () => {
    Object.assign(server, { version: "v9", transactions: [step("Theirs", edit(C1, "C1", { x: 122 }))], cursor: 1 });
    unsent.keep("tab", kept({ revisionId: "r2" }));
    await open([]);
    expect([x(), left.state.list]).toEqual([110, [{ revisionId: "r2", number: 2, stored: 0, here: 1 }]]);
    await bring();
    expect(bringOver).toHaveBeenCalledWith("d1", { revision_id: "r2", version: "v9", made_on: "r2", changes: [edit(R1, "R1", { x: 115 })] });
    expect([c.editor.history.transactions.map((t) => t.label), unsent.all()]).toEqual([["Theirs", "Edits to r2"], []]);
  });
});
