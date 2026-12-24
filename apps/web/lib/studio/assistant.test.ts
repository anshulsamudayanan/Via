import { ApiError, type ViaClient } from "@via/api-client";
import type { PCBDesign } from "@via/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { aiOutput } from "@/test/ai-output";
import { boardCheck, boardFinding } from "@/test/board-check";
import { DraftServer } from "@/test/draft-server";
import fixture from "@/test/fixtures/reference-board.json";
import { moving, proposal, proposed } from "@/test/proposals";
import { openBoard } from "@/test/studio-board";

import { Assistant } from "./assistant";
import { Checks } from "./checks";
import { StudioController } from "./controller";
import { DraftSync } from "./draft-sync";
import { DEFAULT_PREFS } from "./preferences";
import { Proposals } from "./proposals";
import { KIND } from "./scene";

const R1 = "a1f0b6a4-0000-4000-8000-000000000001";

let server: DraftServer;
let c: StudioController;
let checks: Checks;
let proposals: Proposals;
let assistant: Assistant;
let stops: (() => void)[] = [];
const explain = vi.fn();
const ofRevision = vi.fn();
const grantConsent = vi.fn();
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const part = (id: string) => c.live.find(id)!;
const net = (name: string) => c.scene.nets.findIndex((n) => n.name === name);
const kinds = () => assistant.subjects.map((s) => s.kind);
/** Waits for the edits to be stored first. */
const ask = async (question: string) => {
  const done = assistant.ask(question);
  await pass(1000);
  await done;
};
const sent = () => explain.mock.lastCall![1] as Record<string, unknown>;

async function open(viewer = false) {
  stops.forEach((stop) => stop());
  c = new StudioController(openBoard(structuredClone(fixture) as unknown as PCBDesign), { ...DEFAULT_PREFS });
  c.setEditable(!viewer);
  const client = { drafts: { ...server.drafts, explain }, ai: { explain: ofRevision, grantConsent }, analysis: {} } as unknown as ViaClient;
  const sync = viewer ? null : new DraftSync(client, "d1", "r1", c, await server.drafts.get(), vi.fn());
  const about = [client, "d1", "r1", c, sync] as const;
  checks = new Checks(...about);
  proposals = new Proposals(...about);
  assistant = new Assistant(...about, checks, proposals);
  stops = [checks.start(), ...(sync ? [sync.start()] : [])];
}

beforeEach(async () => {
  vi.useFakeTimers();
  [explain, ofRevision].forEach((f) => f.mockReset().mockImplementation(async () => aiOutput()));
  grantConsent.mockReset().mockResolvedValue({});
  server = new DraftServer();
  await open();
});
afterEach(() => {
  stops.forEach((stop) => stop());
  stops = [];
  vi.useRealTimers();
});

describe("what a question is about", () => {
  it("is what is selected: the part, its net, or the board", () => {
    expect(assistant.subjects).toEqual([{ kind: "board", id: "", label: "Board" }]);
    c.select([part(R1)]);
    expect(assistant.subject).toEqual({ kind: "component", id: "R1", label: "R1" });
    const pad = Array.from(c.scene.parent).indexOf(part(R1));
    c.select([pad]);
    const name = c.scene.nets[c.scene.net[pad]!]!.name;
    expect(assistant.subjects.map((s) => s.label)).toEqual(["R1", `Net ${name}`, "Board"]);
    // Pieces of one net are that net; pieces of two are neither.
    const of = (id: number) => Array.from({ length: c.scene.count }, (_, i) => i).filter((i) => c.scene.kind[i] === KIND.track && c.scene.net[i] === id);
    const tracks = of(net("SIG"));
    c.select(tracks);
    expect([tracks.length > 0, assistant.subject]).toEqual([true, { kind: "net", id: "SIG", label: "Net SIG" }]);
    c.select([...tracks, pad, ...of(net("GND"))]);
    expect(kinds()).toEqual(["board"]);
    c.select([]);
    c.highlightNet(net("GND"));
    expect(assistant.subject).toEqual({ kind: "net", id: "GND", label: "Net GND" });
  });

  it("stays what the person picked until something else is selected", async () => {
    const f = boardFinding({ fingerprint: "a", id: "f-1", objects: [{ kind: "component", id: R1, label: "R1" }] });
    server.analysis = boardCheck([f], { run_id: "run1", resolved: [boardFinding({ fingerprint: "b" })] });
    await checks.load();
    checks.show(f);
    expect([kinds(), assistant.subject.kind]).toEqual([["component", "finding", "board"], "component"]);
    assistant.pick("finding");
    expect(assistant.subject).toEqual({ kind: "finding", id: "f-1", label: "Clearance violation" });
    c.select([part("a1f0b6a4-0000-4000-8000-000000000002")]);
    expect(assistant.subject.label).toBe("C1");
    assistant.pick("finding");
    checks.show(null);
    expect(assistant.subject.kind).not.toBe("finding");
    checks.show(checks.state.result!.resolved[0]!);
    expect(kinds()).not.toContain("finding"); // the server only knows those of the board as it is
  });

  it("says what to look for in VIA Learn, in words of its kind", async () => {
    const words = (kind: "component" | "net" | "board", id = "") => assistant.words({ kind, id, label: "" });
    const { value } = c.live.part(part(R1));
    expect(words("component", "R1")).toBe(`resistor ${value}`);
    expect(words("component", "Z9")).toBe("");
    expect(["GND", "/power/AGND", "+3V3", "VCC", "/USB/D+", "SPI_SCK", "Net-(R1-Pad1)"].map((n) => words("net", n))).toEqual([
      "ground return plane", "ground return plane", "power supply decoupling width", "power supply decoupling width", "differential pair impedance", "clock crystal routing", "routing track width",
    ]);
    expect(words("board")).toBe("");
    server.analysis = boardCheck([boardFinding({ fingerprint: "a" }), boardFinding({ fingerprint: "b", rule: "drill", title: "Hole too small", status: "dismissed" })]);
    await checks.load();
    expect(words("board")).toBe("Clearance violation");
  });
});

describe("asking", () => {
  it("is about the board with its edits, and tells which check the person sees", async () => {
    c.select([part(R1)]);
    await ask("  Is it placed well?  ");
    expect(explain).toHaveBeenCalledExactlyOnceWith("d1", { revision_id: "r1", version: null, question: "Is it placed well?", focus: { kind: "component", id: "R1" }, checked_version: null });
    expect(assistant.state.answers).toMatchObject([{ question: "Is it placed well?", subject: { label: "R1" }, about: { cursor: 0 }, output: { output: { answer: "It filters the supply." } } }]);
    server.analysis = boardCheck([boardFinding()], { run_id: "run1" });
    await checks.load();
    c.editor.moveTo(part(R1), { x: 111 });
    c.select([]);
    await ask("What first?");
    expect([sent().version, sent().focus, sent().checked_version]).toEqual([server.version, null, "revision"]);
    server.checks = [boardCheck([boardFinding({ fingerprint: "b" })])];
    void checks.run();
    await pass(1000);
    checks.show(checks.state.result!.findings[0]!);
    assistant.pick("finding");
    await ask("Why?");
    expect([sent().focus, sent().checked_version]).toEqual([{ kind: "finding", id: "id-b" }, server.version]);
    expect(assistant.state.answers.map((a) => a.question)).toEqual(["Why?", "What first?", "Is it placed well?"]);
  });

  it("is about a proposal as the server knows it", async () => {
    server.proposed = [proposed([proposal([moving(R1, "R1", { x: 110, y: 110 }, { x: 112, y: 109 })])])];
    void proposals.run();
    await pass(1000);
    proposals.show(proposals.state.result!.candidates[0]!);
    assistant.pick("proposal");
    await ask("What does it cost me?");
    expect(sent()).toMatchObject({ focus: { kind: "proposal", id: "placement_ratsnest" }, proposals: "1", proposals_version: null });
  });

  it("asks about the stored revision for people who can't edit it", async () => {
    server.analysis = boardCheck([boardFinding()], { run_id: "run1" });
    await open(true);
    await ask("What first?");
    expect(ofRevision).toHaveBeenLastCalledWith("d1", { question: "What first?" });
    await checks.load();
    c.select([part(R1)]);
    await ask("What is it for?");
    expect(ofRevision).toHaveBeenLastCalledWith("d1", { question: "What is it for?", focus: { kind: "component", id: "R1" }, run_id: "run1" });
    expect(explain).not.toHaveBeenCalled();
  });

  it("keeps what is typed until it is answered, and asks one thing at a time", async () => {
    assistant.type("What first?");
    void assistant.ask("What first?");
    await ask("Something else?");
    expect([explain.mock.calls.length, assistant.state.text, assistant.state.asking]).toEqual([1, "", null]);
    explain.mockRejectedValueOnce(new ApiError(502, "ai_output_rejected", "VIA discarded it.", undefined, { problems: ["Mentioned part not in the design: U9"] }));
    assistant.type("And now?");
    await ask("And now?");
    expect([assistant.state.text, assistant.state.problem]).toEqual(["And now?", { message: "VIA discarded it.", question: "And now?", details: ["Mentioned part not in the design: U9"], consent: false }]);
  });

  it("says so when the last edits can't be stored", async () => {
    server.next = [new ApiError(409, "draft_conflict", "This board has been edited in another tab or window.")];
    c.editor.moveTo(part(R1), { x: 111 });
    await ask("What first?");
    expect([explain.mock.calls.length, assistant.state.problem?.message]).toEqual([0, "Your last edits couldn't be stored, so the assistant can't see them. Try again once they are."]);
  });

  it("asks again once the project's owner allows an external model", async () => {
    explain.mockRejectedValueOnce(new ApiError(403, "consent_required", "The project owner hasn't allowed it."));
    await ask("What first?");
    expect(assistant.state.problem).toMatchObject({ consent: true, question: "What first?" });
    await assistant.allow("p1");
    expect([grantConsent.mock.calls, assistant.state.problem, assistant.state.answers.length]).toEqual([[["p1"]], null, 1]);
  });
});

describe("an answer", () => {
  it("leads to what it is about on the board", async () => {
    const f = boardFinding({ fingerprint: "a", id: "f-1", objects: [{ kind: "component", id: R1, label: "R1" }] });
    server.analysis = boardCheck([f]);
    await checks.load();
    const show = (kind: string, id: string) => {
      const place = assistant.place({ kind, id });
      place?.show();
      return place?.label ?? null;
    };
    expect([show("component", "R1"), c.state.selection]).toEqual(["R1", [part(R1)]]);
    expect([show("net", "GND"), c.state.net]).toEqual(["Net GND", net("GND")]);
    expect([show("layer", "B.Cu"), c.state.activeLayer]).toEqual(["B.Cu", "B.Cu"]);
    expect([show("finding", "f-1"), checks.state.open]).toEqual(["Clearance violation", f]);
    expect([show("component", "U9"), show("net", "nope"), show("layer", "nope"), show("finding", "nope"), show("knowledge", "k1")]).toEqual([null, null, null, null, null]);
  });

  it("only suggests: VIA works it out, for the parts it named", async () => {
    server.proposed = [proposed([])];
    assistant.workOut({ objective: "placement", components: ["R1", "U9"], why: "It is far away." });
    await pass(1000);
    expect(server.asked).toEqual([expect.objectContaining({ objectives: ["placement"], constraints: expect.objectContaining({ fixed_components: ["C1", "J1", "H1"] }) })]);
    expect(c.editor.history.transactions).toEqual([]);
    server.proposed = [proposed([])];
    assistant.workOut({ objective: "area", components: ["R1"], why: "There is room." });
    await pass(1000);
    expect(server.asked[1]).toMatchObject({ objectives: ["area"] });
    expect((server.asked[1]!.constraints as { fixed_components?: string[] } | undefined)?.fixed_components ?? []).toEqual([]);
  });
});
