import { ApiError, type ViaClient } from "@via/api-client";
import type { PCBDesign } from "@via/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { boardCheck, boardFinding } from "@/test/board-check";
import { DraftServer } from "@/test/draft-server";
import fixture from "@/test/fixtures/reference-board.json";
import { openBoard } from "@/test/studio-board";

import { Checks } from "./checks";
import { StudioController } from "./controller";
import { DraftSync } from "./draft-sync";
import { DEFAULT_PREFS } from "./preferences";

const R1 = "a1f0b6a4-0000-4000-8000-000000000001";

let server: DraftServer;
let c: StudioController;
let checks: Checks;
let stops: (() => void)[] = [];
const start = vi.fn();
const notify = vi.fn();
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const to = (x: number) => c.editor.moveTo(c.live.find(R1)!, { x });
const found = () => checks.state.result?.findings.map((f) => f.fingerprint);

async function open({ viewer = false, wanted = null as string | null } = {}) {
  stops.forEach((stop) => stop());
  c = new StudioController(openBoard(structuredClone(fixture) as unknown as PCBDesign), { ...DEFAULT_PREFS });
  c.setEditable(!viewer);
  const client = { drafts: server.drafts, analysis: { start } } as unknown as ViaClient;
  const sync = viewer ? null : new DraftSync(client, "d1", "r1", c, await server.drafts.get(), vi.fn());
  c.editor.onNotice(notify.mockReset());
  checks = new Checks(client, "d1", "r1", c, sync, wanted);
  stops = [checks.start(), ...(sync ? [sync.start()] : [])];
}

beforeEach(async () => {
  vi.useFakeTimers();
  start.mockReset().mockResolvedValue({});
  server = new DraftServer();
  await open();
});
afterEach(() => {
  stops.forEach((stop) => stop());
  stops = [];
  vi.useRealTimers();
});

describe("checking the board", () => {
  it("runs the revision's own analysis as long as nothing is edited, and a check of the draft after that", async () => {
    const run = checks.run();
    void checks.run(); // once is enough
    expect(checks.state.running).toBe(true);
    server.analysis = boardCheck([boardFinding({ fingerprint: "a" })]);
    await pass(500);
    await run;
    expect([start.mock.calls, found(), checks.state.running, checks.current]).toEqual([[["d1", { revision_id: "r1" }]], ["a"], false, true]);
    to(111);
    expect(checks.current).toBe(false);
    server.checks = [boardCheck([], { status: "running" }), boardCheck([boardFinding({ fingerprint: "b" })])];
    void checks.run();
    await pass(2000);
    expect([server.checkedVersions, found(), checks.current, start.mock.calls.length]).toEqual([[server.version], ["b"], true, 1]);
    // It is about the board, however that came to be as it is.
    to(112);
    expect(checks.current).toBe(false);
    c.editor.undo();
    expect(checks.current).toBe(true);
  });

  it("says when it doesn't work, and keeps what was found before", async () => {
    server.analysis = boardCheck([boardFinding({ fingerprint: "a" })]);
    await checks.load();
    to(111);
    server.checks = [boardCheck([], { status: "failed", message: "VIA couldn't read the board." })];
    void checks.run();
    await pass(1000);
    expect([checks.state.problem, checks.state.running, found(), checks.current]).toEqual(["VIA couldn't read the board.", false, ["a"], false]);
    server.checks = [boardCheck([], { status: "none" })];
    void checks.run();
    await pass(1000);
    expect(checks.state.problem).toBe("The check stopped unexpectedly. Please try again.");
    c.editor.goTo(0);
    start.mockRejectedValue(new ApiError(429, "rate_limited", "Too many analyses. Try again later."));
    await checks.run();
    expect(checks.state.problem).toBe("Too many analyses. Try again later.");
  });

  it("shows what is known when it is opened: about the edits, or else about the revision", async () => {
    expect(checks.checked).toBeNull();
    server.analysis = boardCheck([boardFinding({ fingerprint: "a", id: "s1", stored_id: "s1" })], { run_id: "run1" });
    await checks.load();
    expect([found(), checks.state.open, checks.current, checks.checked]).toEqual([["a"], null, true, "revision"]);
    to(111);
    await pass(1000);
    await open();
    await checks.load();
    expect([found(), checks.current]).toEqual([["a"], false]); // these edits haven't been checked
    server.checkedVersions = [server.version];
    server.checks = [boardCheck([boardFinding({ fingerprint: "b" })])];
    await open();
    await checks.load();
    expect([found(), checks.current, checks.checked]).toEqual([["b"], true, server.version]);
    // One that was running when the page was left goes on.
    server.checks = [boardCheck([], { status: "running" }), boardCheck([boardFinding({ fingerprint: "c" })])];
    await open();
    void checks.load();
    await pass(1000);
    expect([found(), checks.state.running]).toEqual([["c"], false]);
  });

  it("goes to the finding that somebody comes for", async () => {
    server.analysis = boardCheck([boardFinding({ fingerprint: "a", objects: [{ kind: "component", id: R1, label: "R1" }] })]);
    await open({ wanted: "a" });
    await checks.load();
    expect([checks.state.open?.fingerprint, c.state.selection.map((i) => c.scene.ids[i])]).toEqual(["a", [R1]]);
    await open({ wanted: "gone" });
    await checks.load();
    expect([checks.state.open, notify.mock.calls]).toEqual([null, [["The last analysis of this revision doesn't have that finding."]]]);
  });

  it("shows viewers the revision's own analysis, and waits for one that somebody else has started", async () => {
    server.analysis = boardCheck([], { status: "running" });
    await open({ viewer: true });
    await checks.run();
    expect(start).not.toHaveBeenCalled();
    void checks.load();
    await pass(500);
    expect(checks.state.running).toBe(true);
    server.analysis = boardCheck([boardFinding()]);
    await pass(3000);
    expect([checks.state.running, found()]).toEqual([false, ["f1"]]);
  });

  it("shows on the board what a finding is about, and lets go of it", async () => {
    const region = { bbox: { min_x: 109, min_y: 109, max_x: 111, max_y: 111 }, points: [], layers: ["F.Cu"] };
    const near = boardFinding({ fingerprint: "near", region, severity: "medium", objects: [{ kind: "component", id: R1, label: "R1" }, { kind: "pad", id: "gone", label: "R9 pad 1" }] });
    const net = boardFinding({ fingerprint: "net", objects: [{ kind: "net", id: "GND", label: "GND" }] });
    server.analysis = boardCheck([near, net, boardFinding({ fingerprint: "layer", objects: [{ kind: "layer", id: "B.Cu", label: "B.Cu" }] })]);
    await checks.load();
    checks.show(near);
    expect([c.state.selection.map((i) => c.scene.ids[i]), c.state.mark, c.state.net]).toEqual([[R1], { ...region, severity: "medium" }, null]);
    expect(near.objects.map((o) => checks.objectOf(o))).toEqual([c.live.find(R1), null]);
    c.escape();
    expect([c.state.selection, c.state.mark, checks.state.open]).toEqual([[], null, near]); // it can still be read
    checks.show(net);
    expect([c.state.selection, c.state.mark, c.scene.nets[c.state.net!]!.name]).toEqual([[], null, "GND"]);
    checks.show(checks.state.result!.findings[2]!);
    expect([c.state.activeLayer, c.state.net]).toEqual(["B.Cu", null]);

    // It stays open as long as it is found.
    checks.show(near);
    to(111);
    server.checks = [boardCheck([{ ...near, id: "other", stored_id: near.id }]), boardCheck([net])];
    void checks.run();
    await pass(1000);
    expect([checks.state.open?.id, c.state.mark !== null]).toEqual(["other", true]);
    void checks.run();
    await pass(1000);
    expect([checks.state.open, c.state.mark]).toEqual([null, null]);
  });
});
