import { ApiError, type ViaClient } from "@via/api-client";
import type { PCBDesign } from "@via/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DraftServer } from "@/test/draft-server";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { StudioController } from "./controller";
import { DraftSync } from "./draft-sync";
import { DEFAULT_PREFS } from "./preferences";
import { UnsentEdits } from "./unsent";

const R1 = "a1f0b6a4-0000-4000-8000-000000000001";

let server: DraftServer;
let c: StudioController;
let sync: DraftSync;
let stop: () => void;
const savedAs = vi.fn();
const labels = () => server.transactions.map((t) => t.label);
/** Lets this much time pass, and everything that waits for it happen. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const x = () => c.live.part(c.live.find(R1)!).source.position.x;
const to = (value: number) => c.editor.moveTo(c.live.find(R1)!, { x: value });

async function open(unsent?: UnsentEdits, api = server) {
  c = new StudioController(openBoard(structuredClone(fixture) as unknown as PCBDesign), { ...DEFAULT_PREFS });
  c.setEditable(true);
  sync = new DraftSync(api as unknown as ViaClient, "d1", "r1", c, await server.drafts.get(), savedAs, unsent);
  stop = sync.start();
}

beforeEach(async () => {
  vi.useFakeTimers();
  savedAs.mockReset();
  server = new DraftServer();
  await open();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

describe("storing edits", () => {
  it("sends a burst in one request, then only what is new", async () => {
    await pass(5000);
    expect(server.requests).toEqual([]); // opening a board stores nothing
    to(111);
    to(112);
    await pass(400);
    expect([server.requests.length, sync.state.store]).toEqual([0, "sending"]); // never "stored" before it is
    await pass(200);
    expect(sync.state.store).toBe("stored");
    to(113);
    await pass(600);
    expect(server.requests.map((r) => [r.keep, r.append.length, r.cursor])).toEqual([[0, 2, 2], [2, 1, 3]]);
    expect(server.transactions[2]).toMatchObject({ label: "Move R1", changes: [{ kind: "edit_component", target: { kind: "component", id: R1, label: "R1" }, after: { x: 113, y: 110 } }, { kind: "edit_track" }, { kind: "edit_track" }] });
  });

  it("moves the cursor for undo and redo, and replaces what was undone", async () => {
    to(111);
    to(112);
    await pass(600);
    c.editor.undo();
    await pass(600);
    expect(server.requests.at(-1)).toMatchObject({ keep: 2, append: [], cursor: 1 });
    to(120);
    await pass(600);
    expect(server.requests.at(-1)).toMatchObject({ keep: 1, cursor: 2 });
    expect([labels().length, server.cursor]).toEqual([2, 2]);
    // Undone and done again before anything was sent: nothing to send.
    const sent = server.requests.length;
    c.editor.undo();
    c.editor.redo();
    await pass(600);
    expect([server.requests.length, sync.state.store]).toEqual([sent, "stored"]);
  });

  it("opens the board again as it was left, undone edits included", async () => {
    to(111);
    to(112);
    c.editor.undo();
    await pass(600);
    stop();
    await open();
    expect([x(), c.editor.history.transactions.length, c.editor.history.cursor]).toEqual([111, 2, 1]);
    c.editor.redo();
    expect(x()).toBe(112);
    await pass(600);
    expect(server.requests.at(-1)).toMatchObject({ keep: 2, append: [], cursor: 2 });
  });

  it("repeats a request without an answer as it was, whether or not it got through", async () => {
    for (const lost of ["before", "after"] as const) {
      server.next = [lost];
      to(x() + 1);
      await pass(600);
      expect(sync.state).toMatchObject({ store: "waiting", problem: expect.stringContaining("can't be reached") });
      to(x() + 1); // goes on working
      await pass(1000);
      expect(sync.state).toMatchObject({ store: "stored", problem: null });
    }
    expect([server.requests.length, labels().length, server.cursor]).toEqual([6, 4, 4]);
    const [first, second] = server.requests;
    expect(second).toEqual(first);
  });

  it("tries again at once when the connection is back, and gives up nothing while signed out", async () => {
    server.next = [...Array<"before">(4).fill("before"), new ApiError(401, "unauthorized", "Sign in.")];
    to(111);
    await pass(600 + 1000 + 2000 + 5000);
    expect([server.requests.length, sync.state.store]).toEqual([4, "waiting"]);
    window.dispatchEvent(new Event("online"));
    await pass(0);
    expect(sync.state.problem).toMatch(/signed out/);
    window.dispatchEvent(new Event("online"));
    await pass(0);
    expect([sync.state.store, labels().length]).toEqual(["stored", 1]);
  });

  it("sends a long history in parts that each make sense", async () => {
    c.editor.load(Array.from({ length: 1200 }, (_, i) => ({ label: `Edit ${i}`, changes: [{ kind: "edit_component" as const, target: { kind: "component" as const, id: R1 }, after: { value: String(i) } }] })), 700);
    await pass(600);
    expect(server.requests.map((r) => [r.keep, r.append.length, r.cursor])).toEqual([[0, 500, 500], [500, 500, 700], [1000, 200, 700]]);
    expect(labels()[1199]).toBe("Edit 1199");
  });

  it("doesn't overwrite another tab's edits unless told to", async () => {
    to(111);
    await pass(600);
    Object.assign(server, { version: "theirs", transactions: [{ label: "Theirs", changes: [] }], cursor: 1 });
    to(112);
    await pass(600);
    expect(sync.state).toMatchObject({ store: "conflict", problem: expect.stringContaining("another tab") });
    to(113);
    await pass(10_000);
    expect(labels()).toEqual(["Theirs"]);
    await sync.keepMine();
    expect([sync.state.store, labels()]).toEqual(["stored", ["Move R1", "Move R1", "Move R1"]]);
  });

  it("says so when the server doesn't take them, and stops asking", async () => {
    server.next = [new ApiError(409, "project_archived", "This project is archived.")];
    to(111);
    await pass(60_000);
    expect([sync.state, server.requests.length]).toEqual([expect.objectContaining({ store: "stopped", problem: "This project is archived." }), 1]);
  });

  it("asks before the tab is closed while it has edits nobody else has, and sends them meanwhile", async () => {
    const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    expect(asks()).toBe(false);
    to(111);
    expect(asks()).toBe(true);
    await pass(0);
    expect([labels(), asks()]).toEqual([["Move R1"], false]);
    // Going to another page of VIA doesn't ask, and sends them too.
    to(112);
    stop();
    await pass(0);
    expect(labels()).toEqual(["Move R1", "Move R1"]);
  });

  it("discards everything, here and there", async () => {
    to(111);
    await pass(600);
    await sync.discard();
    await pass(600);
    expect([x(), c.editor.history.transactions, server.discarded, server.requests.length]).toEqual([110, [], 1, 1]);
    to(111);
    await pass(600);
    expect(server.requests.at(-1)).toMatchObject({ version: null, keep: 0 });
  });
});

describe("edits that VIA doesn't have", () => {
  const unsent = new UnsentEdits("u1", "d1");
  /** The tab closes. Returns whether the browser asked first. */
  const close = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    stop();
    return e.defaultPrevented;
  };
  /** Another tab on the same board, whose requests get lost: before they reach the server, or on the way back. */
  const offline = async (lost: "before" | "after" = "before") => {
    stop();
    const dead = new DraftServer();
    dead.drafts.update = async (design, body) => {
      if (lost === "after") await server.drafts.update(design, body);
      lost = "before";
      throw new ApiError(0, "network_error", "Could not reach the VIA API.");
    };
    await open(unsent, dead);
  };
  beforeEach(() => localStorage.clear());

  it.each(["before", "after"] as const)("are kept in this browser, and go on when the board is opened again (request lost %s it arrived)", async (lost) => {
    to(111);
    await pass(600);
    await offline(lost);
    to(112);
    await pass(600);
    expect(sync.state).toMatchObject({ store: "waiting", problem: "VIA can't be reached. Your newest edits are kept in this browser until it answers." });
    to(113);
    to(114);
    c.editor.undo();
    expect([close(), unsent.all().length]).toEqual([false, 1]); // nobody is asked: nothing gets lost
    await pass(60_000);

    await open(unsent);
    expect([x(), c.editor.history.transactions.length, c.editor.history.cursor]).toEqual([113, 4, 3]);
    await pass(600);
    expect([sync.state.store, server.transactions.length, server.cursor, unsent.all()]).toEqual(["stored", 4, 3, []]);
    c.editor.redo();
    expect(x()).toBe(114);
  });

  it("are gone from the browser once VIA has them", async () => {
    stop();
    await open(unsent);
    to(111);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange")); // the tab may never come back
    vi.restoreAllMocks();
    expect(unsent.all().map(({ edits }) => edits.append.length)).toEqual([1]);
    await pass(100);
    expect([labels().length, unsent.all()]).toEqual([1, []]);
    // When the answer didn't come any more, that is found out on the next opening, without storing anything again.
    await offline("after");
    to(112);
    close();
    await pass(60_000);
    const { length } = server.requests;
    await open(unsent);
    await pass(600);
    expect([x(), server.requests.length, unsent.all()]).toEqual([112, length, []]);
  });

  it("don't get in the way of what was done elsewhere since", async () => {
    await offline();
    to(111);
    await pass(600);
    close();
    await pass(60_000);
    Object.assign(server, { version: "theirs", transactions: [{ label: "Theirs", changes: [] }], cursor: 1 });
    await open(unsent);
    await pass(600);
    expect([x(), labels(), unsent.all().length]).toEqual([110, ["Theirs"], 1]); // leftovers.ts offers them
  });

  it("are kept when there is a newer revision, or the server doesn't take them", async () => {
    stop();
    await open(unsent);
    server.current = false;
    to(111);
    await pass(600);
    expect(sync.state).toMatchObject({ store: "outdated", problem: expect.stringContaining("you can bring them to that one") });
    to(112);
    expect(unsent.all()[0]!.edits).toMatchObject({ revisionId: "r1", version: null, append: [{ label: "Move R1" }, { label: "Move R1" }], cursor: 2 });
    await sync.discard().catch(() => undefined);
    server.current = true;
    server.next = [new ApiError(422, "draft_full", "This is as much as VIA keeps unsaved.")];
    await sync.keepMine();
    expect(sync.state).toMatchObject({ store: "stopped", problem: "This is as much as VIA keeps unsaved. They are kept in this browser." });
    await sync.takeTheirs(); // none, here
    expect([x(), unsent.all()]).toEqual([110, []]);
  });

  it("stay in the tab when the browser has no room for them, and it asks before it closes", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    await offline();
    to(111);
    await pass(600);
    expect(sync.state.problem).toBe("VIA can't be reached. Your newest edits are only in this tab until it answers.");
    expect(close()).toBe(true);
    vi.restoreAllMocks();
  });
});

describe("saving", () => {
  it("stores what is left first, holds still meanwhile, and hands over the new revision", async () => {
    server.statuses = [{ status: "applying" }, { status: "applied", result_revision_id: "r2", result: {} }];
    to(111);
    void sync.save();
    expect([sync.state.saving, c.state.editable]).toEqual([true, false]);
    to(115); // too late
    await pass(500);
    expect(server.saved).toHaveBeenCalledExactlyOnceWith({ revision_id: "r1", version: server.version });
    expect(labels()).toEqual(["Move R1"]);
    expect(savedAs).not.toHaveBeenCalled();
    await pass(2000);
    expect(savedAs).toHaveBeenCalledExactlyOnceWith("r2", {});
    expect(sync.state.saving).toBe(true); // until the new revision is on screen
  });

  it("keeps the edits when the file couldn't be written, and tells why", async () => {
    const refused = [{ target: { kind: "component", id: R1, label: "R1" }, reason: "It contains a dimension." }];
    server.statuses = [{ status: "failed", error_message: "1 change couldn't be made." }];
    server.lastSave = { change_set_id: "cs1", status: "failed", error_code: "x", error_message: "1 change couldn't be made.", refused };
    to(111);
    void sync.save();
    await pass(3000);
    expect(sync.state).toMatchObject({ saving: false, failure: { message: "1 change couldn't be made.", refused } });
    expect([x(), c.state.editable]).toEqual([111, true]);
    // Still there when the board is opened the next day.
    stop();
    await open();
    expect([x(), sync.state.failure?.refused]).toEqual([111, refused]);
  });

  it("doesn't save what it couldn't store", async () => {
    server.next = ["before"];
    to(111);
    void sync.save();
    await pass(0);
    expect(server.saved).not.toHaveBeenCalled();
    expect(sync.state).toMatchObject({ saving: false, failure: null, problem: expect.stringContaining("can't be reached") });
    expect(c.state.editable).toBe(true);
    // Asked again, it tries at once instead of waiting for its turn.
    server.statuses = [{ status: "applied", result_revision_id: "r2", result: {} }];
    void sync.save();
    await pass(1000);
    expect(savedAs).toHaveBeenCalledWith("r2", {});
  });

  it("asks which edits count when another tab has added some", async () => {
    to(111);
    await pass(600);
    Object.assign(server, { version: "theirs", transactions: [...server.transactions, { label: "Theirs", changes: [] }], cursor: 2 });
    void sync.save();
    await pass(0);
    expect([sync.state, c.state.editable]).toEqual([expect.objectContaining({ store: "conflict", saving: false, failure: null }), true]);
    await sync.takeTheirs();
    expect([sync.state.store, sync.state.problem, c.editor.history.transactions.map((t) => t.label)]).toEqual(["stored", null, ["Move R1", "Theirs"]]);
  });

  it("points to the newest revision when there is one", async () => {
    // Somebody else has made it meanwhile: the edits stay, but can't be saved over it.
    to(111);
    await pass(600);
    server.current = false;
    void sync.save();
    await pass(1000);
    expect(sync.state).toMatchObject({ store: "stored", saving: false, failure: { outdated: true } });
    // Another tab has made it from this draft, or there was none yet: it is too late to begin one.
    Object.assign(server, { version: null, transactions: [], cursor: 0 });
    to(112);
    await pass(600);
    expect(sync.state).toMatchObject({ store: "outdated", problem: expect.stringContaining("a newer revision") });
    const sent = server.requests.length;
    to(113);
    await pass(60_000);
    expect(server.requests.length).toBe(sent);
  });

  it("goes on waiting for a save that was under way when the page was opened", async () => {
    server.lastSave = { change_set_id: "cs1", status: "applying", error_code: null, error_message: null, refused: [] };
    server.statuses = [{ status: "applying" }, { status: "applied", result_revision_id: "r2", result: {} }];
    stop();
    await open();
    expect([sync.state.saving, c.state.editable]).toEqual([true, false]);
    await pass(3000);
    expect(savedAs).toHaveBeenCalledWith("r2", {});
  });
});

describe("filling the zones", () => {
  const E1 = "a1f0b6a4-0000-4000-8000-0000000000e1";
  const triangle = { layer: "B.Cu", path: [1_020_000, 1_020_000, 180_000, 0, 0, 180_000], stroke: 0 };
  const done = { status: "done" as const, kicad_version: "9.0.6", rules: "defaults" as const, ids: [E1], copper: [[triangle]] };
  const corners = () => c.live.scene.pours.map((p) => [...p.corners]);
  let notices: string[];
  beforeEach(() => {
    notices = [];
    c.editor.onNotice((m) => void notices.push(m));
  });

  it("has KiCad fill what is on the screen, as one step that can be undone", async () => {
    server.fills = [{ status: "running" }, done];
    const before = corners();
    to(111);
    void sync.fill();
    expect(sync.state.filling).toBe(true);
    void sync.fill(); // once is enough
    await pass(400);
    expect([labels(), server.filledVersions, c.live.filling.by]).toEqual([["Move R1"], [server.version], null]);
    await pass(700);
    expect([sync.state.filling, corners(), c.live.filling]).toEqual([false, [[102, 102, 120, 102, 120, 120, 102, 102]], { by: { kicad_version: "9.0.6", rules: "defaults" }, outdated: false }]);
    await pass(600);
    expect(labels()).toEqual(["Move R1", "Fill zones"]);
    expect(server.transactions[1]!.changes).toEqual([{ kind: "fill_zones", target: { kind: "zones", id: "zones" }, after: {} }]);
    to(112);
    expect(c.live.filling.outdated).toBe(true); // R1 has copper
    c.editor.undo();
    expect(c.live.unfilled()).toEqual([]);
    c.editor.undo();
    expect([corners(), c.live.filling.by]).toEqual([before, null]);
    expect(notices).toEqual([]);
  });

  it("changes nothing when it doesn't work out", async () => {
    server.fills = [{ status: "failed", message: "KiCad is busy." }, done, done];
    void sync.fill();
    await pass(400);
    void sync.fill();
    to(111); // the board isn't what KiCad has filled any more
    await pass(400);
    expect([notices, sync.state.filling, c.live.filling.by]).toEqual([["KiCad is busy.", expect.stringContaining("was changed while KiCad")], false, null]);
    // Saving fills the zones too.
    server.statuses = [{ status: "applied", result_revision_id: "r2", result: {} }];
    await pass(600);
    void sync.fill();
    void sync.save();
    await pass(1000);
    expect([savedAs.mock.calls, labels(), notices.length, sync.state.filling]).toEqual([[["r2", {}]], ["Move R1"], 2, false]);
  });
});
