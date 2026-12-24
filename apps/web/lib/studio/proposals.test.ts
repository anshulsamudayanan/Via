import type { ViaClient } from "@via/api-client";
import type { PCBDesign } from "@via/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NEW_GOALS } from "@/lib/optimize-goals";
import { DraftServer } from "@/test/draft-server";
import fixture from "@/test/fixtures/reference-board.json";
import { moving, proposal, proposed } from "@/test/proposals";
import { openBoard } from "@/test/studio-board";

import { Checks } from "./checks";
import { StudioController } from "./controller";
import { DraftSync } from "./draft-sync";
import { DEFAULT_PREFS } from "./preferences";
import { Proposals } from "./proposals";

const [R1, C1] = ["a1f0b6a4-0000-4000-8000-000000000001", "a1f0b6a4-0000-4000-8000-000000000002"];
const r1 = moving(R1, "R1", { x: 110, y: 110 }, { x: 112, y: 109 });
const c1 = moving(C1, "C1", { x: 120, y: 115 }, { x: 121, y: 115 });

let server: DraftServer;
let c: StudioController;
let sync: DraftSync;
let proposals: Proposals;
let stop: () => void;
const notify = vi.fn();
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const position = (id: string) => (({ x, y }) => [x, y])(c.live.part(c.live.find(id)!).source.position);
const labels = () => c.editor.history.transactions.map((t) => t.label);
/** Asks, and gets these. */
const get = async (...answers: Parameters<typeof proposed>) => {
  server.proposed = [{ status: "running" }, proposed(...answers)];
  const done = proposals.run();
  await pass(3000);
  return await done;
};

beforeEach(async () => {
  vi.useFakeTimers();
  server = new DraftServer();
  c = new StudioController(openBoard(structuredClone(fixture) as unknown as PCBDesign), { ...DEFAULT_PREFS });
  c.setEditable(true);
  c.editor.onNotice(notify.mockReset());
  const client = { drafts: server.drafts, changes: server.changes, analysis: {} } as unknown as ViaClient;
  sync = new DraftSync(client, "d1", "r1", c, await server.drafts.get(), vi.fn());
  proposals = new Proposals(client, "d1", "r1", c, sync);
  stop = sync.start();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("proposals", () => {
  it("are for the board with its edits, and only the parts that are selected move if that is wished", async () => {
    c.editor.moveTo(c.live.find(R1)!, { x: 111 });
    c.select([]);
    proposals.wish({ onlySelected: true, goals: { ...NEW_GOALS, constraints: { ...NEW_GOALS.constraints, fixed_components: "U7" } } });
    expect([await proposals.run(), proposals.state.problem]).toEqual([false, "Select the parts that may move first."]);
    c.select([c.live.find(R1)!]);
    expect(await get([proposal([r1])])).toBe(true);
    expect(server.asked).toEqual([expect.objectContaining({ revision_id: "r1", version: server.version, objectives: ["area", "manufacturability"], constraints: expect.objectContaining({ fixed_components: ["U7", "C1", "J1", "H1"] }) })]);
    expect([proposals.current, proposals.state.running, proposals.state.problem]).toEqual([true, false, null]);
    expect([proposals.request, proposals.about.version]).toEqual(["1", server.version]);
    c.editor.undo();
    expect(proposals.current).toBe(false);
  });

  it("are edits only once somebody takes them", async () => {
    const p = proposal([r1, c1]);
    await get([p]);
    proposals.show(p);
    expect([position(R1), position(C1), c.state.preview, labels(), server.requests]).toEqual([[112, 109], [121, 115], "proposed", [], []]);
    // One of the changes isn't wanted.
    proposals.leaveOut([c1], true);
    expect([position(R1), position(C1), proposals.chosen(p)]).toEqual([[112, 109], [120, 115], [r1]]);
    // Neither saved nor checked while nobody has decided.
    await sync.save();
    await new Checks({} as ViaClient, "d1", "r1", c, sync).run();
    expect([server.saved.mock.calls.length, notify.mock.calls]).toEqual([0, [["Take the proposal or close it first."], ["Take the proposal or close it first."]]]);

    proposals.take();
    expect([position(R1), position(C1), c.state.preview, labels()]).toEqual([[112, 109], [120, 115], null, ["Optimize: Move parts closer to what they connect to"]]);
    expect([proposals.isTaken(p), proposals.current]).toEqual([true, false]);
    await pass(1000);
    expect(server.transactions).toHaveLength(1);
    // Undone, the board is again the one that they were worked out for.
    c.editor.undo();
    expect([proposals.isTaken(p), proposals.current, position(R1)]).toEqual([false, true, [110, 110]]);
  });

  it("can't be taken unseen, or if VIA's checks are against it", async () => {
    const bad = proposal([r1], { key: "bad", validation: { ...proposal([]).validation, status: "failed" } });
    const open = proposal([c1], { key: "open", validation: { ...proposal([]).validation, status: "unverified" } });
    const good = proposal([c1, { ...r1, edits: [], blocked: "The object wasn't found in the file." }]);
    await get([bad, open, good]);
    for (const p of [bad, open]) {
      proposals.show(p);
      expect([c.state.preview, proposals.objection(p)]).toEqual(["proposed", expect.stringMatching(/so it can't be taken\.$/)]);
      proposals.take();
      expect([c.state.preview, labels()]).toEqual(["proposed", []]);
    }
    proposals.show(good);
    expect([position(R1), position(C1)]).toEqual([[110, 110], [121, 115]]); // what is blocked isn't shown either
    c.escape();
    proposals.take();
    expect([proposals.state.open, labels()]).toEqual([good, []]);
    proposals.look();
    proposals.leaveOut([c1], true); // nothing is left
    proposals.take();
    expect([c.state.preview, labels()]).toEqual([null, []]);

    proposals.leaveOut([c1], false);
    proposals.reject(good, true);
    expect([c.state.preview, proposals.state.open, proposals.state.rejected]).toEqual([null, null, new Set([good.candidate_hash])]);
    proposals.reject(good, false);
    expect(proposals.state.rejected.size).toBe(0);
  });

  it("aren't shown on a board that has been edited since", async () => {
    const p = proposal([r1]);
    await get([p]);
    proposals.show(p);
    c.editor.load([{ label: "From another tab", changes: [{ kind: "edit_component", target: { kind: "component", id: C1 }, after: { x: 122 } }] }], 1);
    expect([c.state.preview, position(R1), position(C1)]).toEqual([null, [110, 110], [122, 115]]);
    proposals.show(p);
    proposals.take();
    expect([proposals.current, c.state.preview, position(R1), labels()]).toEqual([false, null, [110, 110], ["From another tab"]]);
  });

  it("say when it doesn't work, and keep what there was", async () => {
    await get([proposal([r1])], ["Layers: every copper layer carries routing."]);
    const { result } = proposals.state;
    server.proposed = [{ status: "failed", message: "The board is too large." }];
    void proposals.run();
    await pass(1000);
    expect([proposals.state.problem, proposals.state.result]).toEqual(["The board is too large.", result]);
    server.proposed = [{ status: "none" }];
    void proposals.run();
    await pass(1000);
    expect(proposals.state.problem).toBe("The optimizer stopped unexpectedly. Please try again.");
    proposals.wish({ goals: { ...NEW_GOALS, objectives: new Set(["thermal"]), currents: { ...NEW_GOALS.currents, nets: "VBUS 2" } } });
    await proposals.run();
    expect([proposals.state.problem, server.asked.length]).toEqual(["This board has no net called VBUS.", 3]);
  });
});
