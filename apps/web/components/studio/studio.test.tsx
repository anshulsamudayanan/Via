import { ApiError } from "@via/api-client";
import type { DraftFill, PCBDesign } from "@via/types";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { aiOutput } from "@/test/ai-output";
import { boardCheck, boardFinding } from "@/test/board-check";
import { DraftServer } from "@/test/draft-server";
import board from "@/test/fixtures/reference-board.json";
import { design, mockClient, navigation, page, project, renderWith, revision, router } from "@/test/helpers";
import { entry } from "@/test/learn-entry";
import { moving, proposal, proposed } from "@/test/proposals";

import { Studio } from "./studio";

const normalized = board as unknown as PCBDesign;
const R1 = "a1f0b6a4-0000-4000-8000-000000000001";
const client = (over: Record<string, Record<string, unknown>> = {}) =>
  mockClient({
    projects: { get: vi.fn().mockResolvedValue(project()) },
    designs: { get: vi.fn().mockResolvedValue(design()), list: vi.fn().mockResolvedValue([design()]) },
    pcb: { normalized: vi.fn().mockResolvedValue(normalized) },
    ...over,
  });
async function open(c = client()) {
  renderWith(<Studio />, c);
  await screen.findByRole("application");
  return c;
}
const properties = () => within(screen.getByRole("region", { name: "Properties" }));
const row = (list: string, name: RegExp) => within(screen.getByRole("list", { name: list })).getByRole("button", { name });
/** What a property says: the text in its field when it can be edited. */
const value = (label: string) => {
  const shown = properties().getAllByText(label).find((l) => l.closest("dt"))!.closest("dt")!.nextElementSibling!;
  return shown.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")?.value ?? shown.textContent;
};

// jsdom does no layout; give the canvas a size so there is a viewport.
const size = { clientWidth: 1000, clientHeight: 600 };
/** A board position on the screen: 50 x 30 mm with lines of 0.05 fitted in 1000 x 600, with a 6% margin on each side. */
const onScreen = (x: number, y: number) => {
  const scale = Math.min(880 / 50.05, 528 / 30.05);
  return { clientX: 500 + (x - 125) * scale, clientY: 300 + (y - 115) * scale };
};
const tap = (x: number, y: number, more: object = {}) => {
  const canvas = screen.getByRole("application");
  const at = { ...onScreen(x, y), button: 0, pointerId: 1, pointerType: "mouse", ...more };
  fireEvent.pointerMove(canvas, at);
  fireEvent.pointerDown(canvas, at);
  fireEvent.pointerUp(canvas, at);
};
const original = Object.fromEntries(Object.keys(size).map((k) => [k, Object.getOwnPropertyDescriptor(Element.prototype, k)!]));
beforeAll(() => {
  for (const [k, v] of Object.entries(size)) Object.defineProperty(Element.prototype, k, { configurable: true, get: () => v });
  Element.prototype.setPointerCapture ??= () => undefined;
});
afterAll(() => {
  for (const [k, d] of Object.entries(original)) Object.defineProperty(Element.prototype, k, d);
});
beforeEach(() => localStorage.clear());

describe("Studio", () => {
  it("opens the parsed board and shows its facts", async () => {
    await open();
    expect(screen.getByRole("heading", { level: 1, name: "Motor board" })).toBeTruthy();
    expect(value("Size")).toBe("50.00 × 30.00 mm");
    expect(value("Pads")).toBe("7");
    expect(screen.getByRole("list", { name: "Components" }).querySelectorAll("li")).toHaveLength(4);
    expect(screen.getByRole("list", { name: "Messages" }).textContent).toContain("Texts are drawn in a plain typeface");
  });

  it("shows what zones, drawings and texts are, without fields for people who can't edit", async () => {
    await open(client({ projects: { get: vi.fn().mockResolvedValue(project({ my_role: "viewer" })) } }));
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(101, 118)); // the edge of the GND zone on the back
    expect((await screen.findByRole("menu")).textContent).toContain("Zone, GND, on B.Cu");
    expect([value("Type"), value("Net"), value("Layers"), value("Pads"), value("Clearance"), value("Priority"), value("Locked")]).toEqual(["Copper zone", "GND", "B.Cu", "Thermal spokes", "0.500 mm", "0", "No"]);
    expect(value("Area")).toBe("1344.0 mm²"); // from (101, 101) to (149, 129)
    expect(properties().getByText(/^Filled as in the file\./)).toBeTruthy();
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(105, 124)); // the circle on the silkscreen, r = 1 around (105, 125)
    expect([value("Shape"), value("Layer"), value("Diameter"), value("Filled")]).toEqual(["Circle", "F.SilkS", "2.000 mm", "No"]);
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(125, 127));
    expect([value("Text"), value("Layer"), value("Height"), value("Line width"), value("Style"), value("Rotation")]).toEqual(["VIA REF A", "F.SilkS", "1.000 mm", "0.150 mm", "Plain", "0°"]);
    expect(properties().queryAllByRole("textbox")).toEqual([]);
    expect(screen.queryByRole("button", { name: "Edit layers" })).toBeNull();
  });

  it("shows an EAGLE board the way EAGLE counts it, and says what VIA can't do with it", async () => {
    const eagle = revision({ source_format: "eagle", format_name: "EAGLE board", writable: false, y_axis: "up" });
    const d = structuredClone(normalized);
    Object.assign(d.source, { format: "eagle", format_version: "9.6.2", y_axis: "up" });
    for (const z of d.zones) z.fills = null; // the file has the outlines of its polygons, not their copper
    const explain = vi.fn().mockResolvedValue(aiOutput());
    const drafts = { get: vi.fn().mockResolvedValue({ version: null, cursor: 0, transactions: [], save: null, others: [] }), explain: vi.fn() };
    await open(client({
      designs: { get: vi.fn().mockResolvedValue(design({ current_revision: eagle, latest_revision: eagle, revisions: [eagle] })), list: vi.fn().mockResolvedValue([]) },
      pcb: { normalized: vi.fn().mockResolvedValue(d) }, drafts, ai: { status: vi.fn().mockResolvedValue({ enabled: true, provider: "x", text: true, structured_output: true, embeddings: false, external: false, default_model: "x" }), explain },
    }));
    expect(screen.getByRole("button", { name: "View only. VIA can show and check EAGLE boards, but can't write the format yet. Convert the board to KiCad to change it." })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Save/ })).toBeNull();
    const messages = screen.getByRole("list", { name: "Messages" }).textContent;
    expect(messages).toContain("The file holds the outlines of the zones, but not their copper, so what one net still misses can't be told.");
    expect(messages).not.toMatch(/KiCad|Fill all zones|Analyse the revision/);
    expect(screen.getByRole("region", { name: "Status" }).textContent).not.toMatch(/zone/i);

    fireEvent.contextMenu(screen.getByRole("application"), onScreen(125, 127)); // the text on the silkscreen: EAGLE counts Y up
    expect([value("X"), value("Y")]).toEqual(["125.000 mm", "-127.000 mm"]);
    fireEvent.pointerMove(screen.getByRole("application"), { ...onScreen(110, 105), pointerId: 1, pointerType: "mouse" });
    expect(screen.getByTitle(/Y increases upwards/).textContent).toMatch(/Y -10[45]\./);
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(101, 118)); // the edge of the GND zone on the back
    expect(properties().getByText("The file has the zone's outline, but not its copper.")).toBeTruthy();
    expect(properties().queryAllByRole("textbox")).toEqual([]);
    fireEvent.keyDown(document.body, { key: "Escape" });
    await userEvent.click(row("Components", /C1/)); // at (120, 115), as VIA counts
    expect([value("X"), value("Y")]).toEqual(["120.000 mm", "-115.000 mm"]);

    // The assistant is asked about the revision, because there is no draft of a board that can't be edited.
    fireEvent.keyDown(document.body, { key: "A", shiftKey: true });
    await userEvent.type(await screen.findByRole("textbox", { name: /assistant|question/i }), "What is C1 for?{Enter}");
    await waitFor(() => expect(explain).toHaveBeenCalledWith("d1", expect.objectContaining({ question: "What is C1 for?" })));
    expect(drafts.explain).not.toHaveBeenCalled();
  });

  it("converts a board of another tool, and goes on with the KiCad board", async () => {
    const eagle = revision({ source_format: "eagle", format_name: "EAGLE board", writable: false, y_axis: "up" });
    const notes = [{ code: "fonts", message: "1 text in a typeface that KiCad doesn't have." }];
    const kicad = revision({ id: "r2", revision_number: 2, parent_revision_id: "r1", conversion: { from_format: "EAGLE board", notes } });
    const get = vi.fn().mockResolvedValue(design({ current_revision: eagle, latest_revision: eagle, revisions: [eagle] }));
    const theirs = structuredClone(normalized);
    Object.assign(theirs.source, { format: "eagle", format_version: "9.6.2", y_axis: "up" });
    await open(client({
      designs: { get, list: vi.fn().mockResolvedValue([]) }, revisions: { convert: vi.fn().mockResolvedValue(kicad) },
      pcb: { normalized: vi.fn((_: string, id: string) => Promise.resolve(id === "r1" ? theirs : normalized)) },
    }));
    await userEvent.click(screen.getByRole("button", { name: "Convert to KiCad" }));
    get.mockResolvedValue(design({ current_revision: kicad, latest_revision: kicad, revisions: [kicad, eagle] }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Convert" }));
    expect(await screen.findByText("Converted to KiCad as r2")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("button", { name: /^View only/ })).toBeNull());
    expect(screen.queryByRole("button", { name: "Convert to KiCad" })).toBeNull();
    expect(screen.getByRole("button", { name: /^Save/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "What is different" }));
    const version = within(await screen.findByRole("article", { name: "Version r2" }));
    expect(within(version.getByRole("region", { name: "Different from the original" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual([notes[0]!.message]);

    // The original leads to it from now on.
    cleanup();
    await open(client({ designs: { get: vi.fn().mockResolvedValue(design({ current_revision: eagle, latest_revision: kicad, revisions: [kicad, eagle] })), list: vi.fn().mockResolvedValue([]) }, pcb: { normalized: vi.fn().mockResolvedValue(theirs) } }));
    expect(screen.getByRole("link", { name: "Open the KiCad board, r2" }).getAttribute("href")).toMatch(/\/studio\?revision=r2$/);
    expect(screen.queryByRole("button", { name: "Convert to KiCad" })).toBeNull();
  });

  it("shows an IPC-2581 board with the copper that is in the file", async () => {
    const ipc = revision({ source_format: "ipc2581", format_name: "IPC-2581 board", writable: false, y_axis: "up" });
    const d = structuredClone(normalized);
    Object.assign(d.source, { format: "ipc2581", format_version: "C", y_axis: "up" });
    for (const z of d.zones) Object.assign(z, { priority: null, clearance: null, min_thickness: null, pad_connection: null });
    await open(client({
      designs: { get: vi.fn().mockResolvedValue(design({ current_revision: ipc, latest_revision: ipc, revisions: [ipc] })), list: vi.fn().mockResolvedValue([]) },
      pcb: { normalized: vi.fn().mockResolvedValue(d) },
    }));
    expect(screen.getByRole("button", { name: "View only. VIA can show and check IPC-2581 boards, but can't write the format yet. Convert the board to KiCad to change it." })).toBeTruthy();
    const messages = screen.getByRole("list", { name: "Messages" }).textContent;
    expect(messages).toContain("The zones show the copper that they have in the file.");
    expect(messages).not.toMatch(/KiCad|can't be told/);
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(101, 118)); // the edge of the GND zone on the back
    expect(properties().getByText("The copper as it is in the file.")).toBeTruthy();
    // The format doesn't have those, so nothing is said about them.
    for (const label of ["Priority", "Clearance", "Min. width", "Smoothing"]) expect(properties().queryByText(label)).toBeNull();
  });

  it("doesn't say what is connected when the file leaves out copper", async () => {
    const ipc = revision({ source_format: "ipc2581", format_name: "IPC-2581 board", writable: false, y_axis: "up" });
    const shown = async (change: (d: typeof normalized) => void) => {
      const d = structuredClone(normalized);
      Object.assign(d.source, { format: "ipc2581", format_version: "C", y_axis: "up" });
      change(d);
      await open(client({
        designs: { get: vi.fn().mockResolvedValue(design({ current_revision: ipc, latest_revision: ipc, revisions: [ipc] })), list: vi.fn().mockResolvedValue([]) },
        pcb: { normalized: vi.fn().mockResolvedValue(d) },
      }));
      await userEvent.click(screen.getByRole("tab", { name: /^Messages/ }));
      const messages = screen.getByRole("list", { name: "Messages" }).textContent!;
      await userEvent.click(screen.getByRole("tab", { name: /^Connectivity/ }));
      const text = document.body.textContent!;
      cleanup();
      return { messages, text };
    };
    // An export for assembly has the outer layers only, so nothing is known of any net.
    const outer = await shown((d) => {
      d.tracks = d.tracks.filter((t) => t.net !== "SIG"); // two of them touch C1.2
      d.warnings.push({ code: "outer_copper_only", message: "Only the outer copper layers." });
    });
    expect(outer.messages).toContain("Only the outer copper layers.");
    expect(outer.messages).not.toContain("can't be told");
    expect(outer.text).toContain(`No two nets touch. ${normalized.nets.length} nets are left out: the file doesn't have the inner copper layers.`);
    expect(outer.text).not.toContain("Not routed");
    // A plane drawn as a negative: that is only so for its own net.
    const plane = await shown((d) => { for (const z of d.zones) if (z.net === "GND") Object.assign(z, { filled: true, fills: null }); });
    expect(plane.messages).toContain("so what one net still misses can't be told.");
    expect(plane.text).toContain("1 net is left out: the file doesn't have the copper of every zone.");
    expect(plane.text).not.toContain("Analyse");
  });

  it("shows a component's properties, and its pads' nets", async () => {
    await open();
    await userEvent.click(row("Components", /C1/));
    expect(value("Value")).toBe("100nF");
    expect([value("X"), value("Y"), value("Rotation"), value("Layer")]).toEqual(["120", "115", "90", "B.Cu"]);
    await userEvent.click(row("Pads", /GND/));
    expect(properties().getByRole("heading", { name: "Pad" })).toBeTruthy();
    expect(value("Size")).toBe("0.900 × 0.950 mm");
    expect(value("Name")).toBe("GND");
    await userEvent.click(screen.getByRole("button", { name: /Units: mm/ }));
    expect(value("Size")).toBe("35.4 × 37.4 mil"); // 0.9 / 0.0254 = 35.43, 0.95 / 0.0254 = 37.40
  });

  it("highlights a net from the list and shows its totals", async () => {
    await open();
    await userEvent.click(screen.getByRole("tab", { name: "Nets" }));
    await userEvent.type(screen.getByLabelText("Filter nets"), "sig");
    await userEvent.click(row("Nets", /SIG/));
    expect([value("Pads"), value("Tracks"), value("Vias")]).toEqual(["2", "4", "1"]);
    expect(properties().getByText("This revision has no net class for this net.")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(properties().getByRole("heading", { name: "Board" })).toBeTruthy();
  });

  it("shows the project's rules, and every class a net is in", async () => {
    const d = structuredClone(normalized);
    const netClass = (name: string, clearance: number, nets: string[]) => ({ name, clearance, track_width: null, via_diameter: null, via_drill: null, nets });
    Object.assign(d.constraints, {
      rules_source: "project_file",
      rules: { min_clearance: 0.15, use_height_for_length_calcs: true },
      net_classes: [netClass("Default", 0.2, ["GND"]), netClass("fast", 0.3, ["SIG"]), netClass("hv", 0.6, ["SIG"])],
      custom_rules: [{ name: "edge", condition: null, constraints: [{ raw: "(constraint edge_clearance (min 0.5mm))" }] }],
    });
    await open(client({ pcb: { normalized: vi.fn().mockResolvedValue(d) } }));
    expect([value("Min clearance"), value("edge")]).toEqual(["0.150 mm", "(constraint edge_clearance (min 0.5mm))"]);
    await userEvent.click(screen.getByRole("tab", { name: "Nets" }));
    await userEvent.click(row("Nets", /SIG/));
    expect(properties().getAllByText("Net class").map((l) => l.nextElementSibling!.textContent)).toEqual(["fast", "hv"]);
    expect(properties().getAllByText("Track width")[0]!.nextElementSibling!.textContent).toBe("Not set");
  });

  it("shows a track's properties when it is picked from the context menu", async () => {
    await open();
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(115, 110)); // on the SIG track (110.825,110)-(118,110)
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toContain("Track on F.Cu, SIG");
    expect([value("Type"), value("Net"), value("Width"), value("Length"), value("Start X"), value("Start Y"), value("End X")]).toEqual(["Straight", "SIG", "0.3", "7.175 mm", "110.825", "110", "118"]);
    await userEvent.click(within(menu).getByRole("menuitem", { name: "Highlight net" }));
    expect(screen.getByRole("button", { name: "Highlight the selected net" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("gives focus back to the canvas when the object menu is closed", async () => {
    await open();
    const canvas = screen.getByRole("application");
    fireEvent.contextMenu(canvas, { clientX: 500, clientY: 300 });
    await screen.findByRole("menu");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(canvas));
  });

  it("moves through a list with the arrow keys, without moving the board", async () => {
    await open();
    const zoomed = screen.getByTitle("Zoom, relative to the whole board");
    row("Components", /C1/).focus();
    await userEvent.keyboard("{ArrowDown}{Enter}"); // sorted: C1, H1, J1, R1
    expect(value("Reference")).toBe("H1");
    await userEvent.keyboard("{ArrowUp}{Enter}");
    expect(value("Reference")).toBe("C1");
    expect(zoomed.textContent).not.toBe("100%"); // the list zooms to the part
  });

  it("switches off tools that have nothing to act on", async () => {
    await open();
    const highlight = screen.getByRole("button", { name: "Highlight the selected net" });
    const view = async (name: string) => {
      await userEvent.click(screen.getByRole("button", { name: "View" }));
      return screen.findByRole(/^(Zoom|Fit)/.test(name) ? "menuitem" : "menuitemcheckbox", { name });
    };
    expect([highlight, await view("Zoom to selection")].map((b) => b.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(row("Components", /R1/));
    expect(highlight.getAttribute("aria-disabled")).toBe("true"); // a part has no single net
    await userEvent.click(await view("Zoom to selection"));
    expect(screen.getByTitle("Zoom, relative to the whole board").textContent).not.toBe("100%");
    const grid = await view("Grid");
    await userEvent.click(grid); // the menu stays, for the next one
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Dim inactive layers" }));
    expect(screen.getAllByRole("menuitemcheckbox").map((i) => i.getAttribute("aria-checked"))).toEqual(["false", "true", "true", "true", "true"]);
    await userEvent.keyboard("{Escape}");
    await userEvent.click(row("Pads", /SIG/));
    expect(highlight.getAttribute("aria-disabled")).toBeNull();
  });

  it("uses single-key shortcuts, but not while typing", async () => {
    await open();
    const pan = screen.getByRole("button", { name: "Pan" });
    await userEvent.type(screen.getByLabelText("Filter components"), "h");
    expect(pan.getAttribute("aria-pressed")).toBe("false");
    fireEvent.keyDown(document.body, { key: "h" });
    expect(pan.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(document.body, { key: "h", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "s", metaKey: true });
    expect(pan.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(document.body, { key: "?" });
    expect(await screen.findByRole("dialog", { name: "Keyboard and mouse" })).toBeTruthy();
  });

  it("finds a component from the keyboard, also when the list is closed", async () => {
    await open();
    const listed = () => within(screen.getByRole("list", { name: "Components" })).getAllByRole("listitem").map((l) => l.textContent.slice(0, 2));
    await userEvent.click(screen.getByRole("tab", { name: "Nets" }));
    await userEvent.click(screen.getByRole("button", { name: "Browser panel" }));
    const find = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "f", ctrlKey: true });
    find();
    expect(document.activeElement).toBe(screen.getByLabelText("Filter components"));
    await userEvent.keyboard("c1{Enter}");
    expect(properties().getByLabelText<HTMLInputElement>("Reference").value).toBe("C1");
    expect(document.activeElement).toBe(document.body); // the next key is for the board
    find();
    await userEvent.keyboard("j"); // it was selected, so this replaces it
    expect(listed()).toEqual(["J1"]);
    await userEvent.keyboard("{Escape}");
    expect(listed()).toEqual(["C1", "H1", "J1", "R1"]);
    await userEvent.keyboard("{Escape}");
    expect(document.activeElement).toBe(document.body);
  });

  it("lists what is wrong with the board's connections, and what can't be told", async () => {
    const d = structuredClone(normalized);
    d.tracks.splice(1, 1); // the VCC track from (109.175, 105) to (140, 105)
    d.zones[0]!.fills = null; // as stored by VIA before it read the copper of zones
    await open(client({ pcb: { normalized: vi.fn().mockResolvedValue(d) } }));
    await userEvent.click(screen.getByRole("tab", { name: "Connectivity3" }));
    const list = within(screen.getByRole("list", { name: "Connections" }));
    expect(list.getAllByRole("listitem").map((l) => l.textContent)).toEqual([
      "Short circuitC1.2 (GND) touches a track on B.Cu (SIG)", // the arc and the straight piece after it
      "Short circuitC1.2 (GND) touches a track on B.Cu (SIG)",
      "Not routedVCCa track on F.Cu from J1.1 to a track on F.Cu from R1.130.825 mm",
    ]);
    expect(screen.getByText(/1 net is left out: this revision was stored without the copper of its zones/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "2 short circuits, 1 not routed" })).toBeTruthy();
    await userEvent.click(list.getByRole("button", { name: /VCC/ }));
    expect([value("Tracks"), value("Nets")]).toEqual(["2", "1"]);
    await userEvent.click(screen.getByRole("tab", { name: "Nets" }));
    expect(row("Nets", /VCC/).textContent).toContain("1 open");
  });

  it("closes panels and remembers it", async () => {
    await open();
    await userEvent.click(screen.getByRole("button", { name: "Properties panel" }));
    expect(screen.queryByRole("region", { name: "Properties" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("via-studio-panels")!)).toMatchObject({ right: false, left: true });
    const edge = screen.getByRole("separator", { name: "Resize the browser panel" });
    fireEvent.keyDown(edge, { key: "ArrowRight" });
    expect(edge.getAttribute("aria-valuenow")).toBe("288");
  });

  it("opens the requested revision and marks it as not current", async () => {
    navigation.search = new URLSearchParams("revision=r0");
    const old = revision({ id: "r0", revision_number: 1 });
    const now = revision({ id: "r2", revision_number: 2 });
    const c = await open(client({ designs: { get: vi.fn().mockResolvedValue(design({ current_revision: now, revisions: [now, old] })), list: vi.fn().mockResolvedValue([]) } }));
    expect(c.pcb.normalized).toHaveBeenCalledWith("d1", "r0", expect.anything());
    expect(screen.getByText("Not current")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to the design" }).getAttribute("href")).toBe("/projects/p1/designs/d1?revision=r0");
  });

  it("explains a missing design, an unparsed one and a failed load", async () => {
    const missing = renderWith(<Studio />, client({ designs: { get: vi.fn().mockRejectedValue(new ApiError(404, "not_found", "Not found")) } }));
    expect(await screen.findByText("Design not found")).toBeTruthy();
    missing.unmount();
    const unparsed = renderWith(<Studio />, client({ designs: { get: vi.fn().mockResolvedValue(design({ current_revision: null })) } }));
    expect(await screen.findByText("No parsed board to open")).toBeTruthy();
    unparsed.unmount();
    const load = vi.fn().mockRejectedValueOnce(new ApiError(503, "unavailable", "Storage is down")).mockResolvedValue(normalized);
    renderWith(<Studio />, client({ pcb: { normalized: load } }));
    expect((await screen.findByRole("alert")).textContent).toContain("Storage is down");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("application")).toBeTruthy());
  });
});

describe("a board that an older version of VIA has read", () => {
  const outdated = design({ current_revision: revision({ outdated: true }), revisions: [revision({ outdated: true })] });
  const normalizedNow = vi.fn();
  const old = (revisions: Record<string, unknown>, role = "owner") => client({
    projects: { get: vi.fn().mockResolvedValue(project({ my_role: role as "owner" })) },
    designs: { get: vi.fn().mockResolvedValue(outdated) },
    drafts: { ...new DraftServer().drafts },
    pcb: { normalized: normalizedNow },
    revisions,
  });
  beforeEach(() => {
    navigation.search = new URLSearchParams();
    normalizedNow.mockReset().mockResolvedValue(normalized);
  });

  it("is read again before it opens for editing", async () => {
    const get = vi.fn().mockImplementation(async () => {
      expect(normalizedNow).not.toHaveBeenCalled();
      return revision();
    });
    const reimport = vi.fn().mockResolvedValue(revision({ status: "pending" }));
    renderWith(<Studio />, old({ get, reimport }));
    await screen.findByRole("application", undefined, { timeout: 5000 });
    expect([reimport.mock.calls, get.mock.calls.length]).toEqual([[["r1"]], 1]);
    expect(screen.queryByRole("button", { name: /^View only/ })).toBeNull();
  }, 10_000);

  it("opens as it is when that doesn't work, or for people who can't edit it", async () => {
    // As VIA stored it before drawings had ids.
    normalizedNow.mockResolvedValue({ ...normalized, graphics: normalized.graphics.map((g) => ({ ...g, id: undefined })) });
    const reimport = vi.fn().mockRejectedValue(new ApiError(503, "queue_unavailable", "Processing couldn't be started."));
    const failed = renderWith(<Studio />, old({ reimport }));
    expect(await screen.findByRole("button", { name: "View only. An older version of VIA has read this file, and reading it again didn't work. Upload the board again to edit it." })).toBeTruthy();
    failed.unmount();
    await open(old({ reimport }, "viewer"));
    expect(reimport).toHaveBeenCalledTimes(1);
  });

  it("waits while somebody else has it read again", async () => {
    const busy = design({ current_revision: revision({ status: "processing" }), revisions: [revision({ status: "processing" })] });
    const c = old({});
    c.designs.get = vi.fn().mockResolvedValueOnce(busy).mockResolvedValue(design());
    renderWith(<Studio />, c);
    expect(await screen.findByText("VIA is reading the board")).toBeTruthy();
    expect(await screen.findByRole("application", undefined, { timeout: 3000 })).toBeTruthy();
  });
});

describe("editing in Studio", () => {
  let server: DraftServer;
  beforeEach(() => {
    server = new DraftServer();
    navigation.search = new URLSearchParams();
    router.replace.mockReset();
  });
  const editing = (over: Record<string, Record<string, unknown>> = {}) => client({ drafts: { ...server.drafts }, changes: { ...server.changes }, ...over });
  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  const field = (label: string) => properties().getByLabelText<HTMLInputElement>(label);
  const press = (key: string, more: object = {}) => fireEvent.keyDown(document.body, { key, ...more });
  const change = async (label: string, text: string, where: Pick<ReturnType<typeof properties>, "getByLabelText"> = properties()) => {
    await userEvent.clear(where.getByLabelText(label));
    await userEvent.type(where.getByLabelText(label), `${text}{Enter}`);
  };
  const names = (list: string) => within(screen.getByRole("list", { name: list })).getAllByRole("listitem").map((l) => l.textContent);
  /** The connection changes and other work left for after an edit. */
  const settled = () => screen.findByText("Edits kept on VIA", undefined, { timeout: 5000 });

  it("moves a part by its coordinates, in any unit, and can undo it", async () => {
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    expect(button("Save").getAttribute("aria-disabled")).toBe("true");
    await change("X", "4400mil"); // 4400 x 0.0254 mm
    expect(value("X")).toBe("111.76");
    await change("Rotation", "45");
    await userEvent.selectOptions(field("Side"), "bottom");
    expect([value("Rotation"), value("Layer")]).toEqual(["135", "B.Cu"]); // mirrored left to right: 180 - 45
    expect(button("Save 3 unsaved edits")).toBeTruthy();
    expect(properties().queryByText("111.760 mm")).toBeNull();
    press("z", { ctrlKey: true });
    press("z", { ctrlKey: true });
    expect([value("Rotation"), value("Layer"), value("X")]).toEqual(["0", "F.Cu", "111.76"]);
    await userEvent.click(button("Undo: Move R1"));
    expect(value("X")).toBe("110");
    await userEvent.click(button("Redo: Move R1"));
    expect(value("X")).toBe("111.76");
    await settled();
    expect(server.requests.flatMap((r) => r.append.map((t) => t.label))).toEqual(["Move R1", "Rotate R1", "Flip R1"]);
    expect(server.cursor).toBe(1);
  });

  it("says what is wrong with a value and keeps it from the board", async () => {
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    await change("Reference", "C1");
    expect(properties().getByRole("alert").textContent).toBe("C1 is already used.");
    expect(field("Reference").getAttribute("aria-invalid")).toBe("true");
    await userEvent.type(field("Reference"), "{Escape}");
    expect([value("Reference"), properties().queryByRole("alert")]).toEqual(["R1", null]);
    await change("X", "far");
    expect(properties().getByRole("alert").textContent).toMatch(/Type a length/);
    await userEvent.click(row("Components", /C1/)); // what was typed for R1 doesn't turn up here
    expect([value("X"), properties().queryByRole("alert")]).toEqual(["120", null]);
    expect(button("Save").getAttribute("aria-disabled")).toBe("true");
  });

  it("edits reference, value, settings and fields", async () => {
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    await change("Reference", "R7");
    await change("Value", "22k\u2028"); // copied out of a document, with its line separator
    expect(names("Components").join()).toContain("R722k");
    await userEvent.click(field("Do not populate"));
    expect(field("Do not populate").checked).toBe(true);
    await userEvent.click(properties().getByRole("button", { name: "Add a field" }));
    await userEvent.type(field("Field name"), "Value");
    await userEvent.type(field("Field value"), "x");
    await userEvent.click(properties().getByRole("button", { name: "Add" }));
    expect(properties().getByRole("alert").textContent).toBe("KiCad uses Value itself.");
    await userEvent.clear(field("Field name"));
    await userEvent.type(field("Field name"), "MPN");
    await userEvent.click(properties().getByRole("button", { name: "Add" }));
    expect(value("MPN")).toBe("x");
    await change("MPN", " "); // an empty field goes away
    expect(properties().queryByLabelText("MPN")).toBeNull();
    await userEvent.click(field("Locked: can't be moved or deleted"));
    expect(value("X")).toBe("110.000 mm"); // to read only, now
    press("Delete");
    expect(await screen.findByText("R7 is locked. Unlock it in its properties first.")).toBeTruthy();
    expect(names("Components")).toHaveLength(4);
  });

  it("connects a pad to another net, and shows what that does", async () => {
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    await userEvent.click(row("Pads", /SIG/));
    await change("Net", "NOPE");
    expect(properties().getByRole("alert").textContent).toBe("There is no net with this name on the board.");
    await change("Net", "GND");
    expect([value("Net"), value("Name")]).toEqual(["GND", "GND"]);
    await userEvent.click(screen.getByRole("tab", { name: /Connectivity/ }));
    expect(names("Connections")).toEqual([
      "Short circuitR1.2 (GND) touches a track on F.Cu (SIG)",
      "Short, as beforeC1.2 (GND) touches a track on B.Cu (SIG)",
      "Short, as beforeC1.2 (GND) touches a track on B.Cu (SIG)",
      "Not routedGNDR1.2 to C1.210.101 mm", // from (110.825, 110) to (120, 114.225)
    ]);
    expect(within(screen.getByRole("region", { name: "Status" })).getByRole("button", { name: "3 short circuits, 1 not routed" })).toBeTruthy();
    await change("Net", " ");
    expect(value("Net")).toBe("");
  });

  /** A click on the board, in mm. */
  it("draws a track with the keyboard alone, and puts it on the board as one edit", async () => {
    await open(editing());
    tap(115, 110); // the SIG track from R1.2 to the via at (118, 110)
    press("Delete");
    await userEvent.click(screen.getByRole("tab", { name: /Connectivity/ }));
    expect(names("Connections")[0]).toBe("Came apartSIGR1.2 to a via from C1.17.175 mm");
    fireEvent.pointerLeave(screen.getByRole("application"));
    await userEvent.click(row("Components", /R1/));
    await userEvent.click(row("Pads", /SIG/));
    press("x");
    const options = within(screen.getByRole("toolbar", { name: "Route options" }));
    expect(options.getByLabelText<HTMLInputElement>("Track width").value).toBe("0.3");
    expect(options.getAllByText("most used on this net")).toHaveLength(2); // the via's size too
    const canvas = screen.getByRole("application");
    await waitFor(() => expect(document.activeElement).toBe(canvas));
    expect(canvas.textContent).toContain("Routing SIG on F.Cu. Move the end");
    // Onto the 0.5 mm grid at (111.5, 110), and from there 13 steps to the via.
    await userEvent.keyboard("{ArrowRight}".repeat(14));
    expect(screen.getByRole("region", { name: "Status" }).textContent).toContain("Net SIGLength 7.175");
    await userEvent.keyboard("{Enter}");
    expect(button("Undo: Route SIG")).toBeTruthy();
    expect(canvas.textContent).not.toContain("Routing");
    expect(names("Connections")).toHaveLength(2); // the two that were short before
    await settled();
    expect(server.transactions[1]!.changes).toMatchObject([{ kind: "add_track", after: { start: { x: 110.825, y: 110 }, end: { x: 118, y: 110 }, width: 0.3, layer: "F.Cu", net: "SIG" } }]);
  });

  it("goes on on the other side through a via, and takes clicks back", async () => {
    await open(editing());
    press("x");
    const options = within(screen.getByRole("toolbar", { name: "Route options" }));
    tap(149, 122); // not on the board's pour, which ends at x = 148.5
    expect(await screen.findByText(/^Begin on a pad, a via or a track/)).toBeTruthy();
    tap(140, 115); // J1.1, VCC: its tracks are 0.25 wide
    expect(options.getByText("most used on this net")).toBeTruthy();
    tap(145, 115);
    const layer = () => [options.getByLabelText<HTMLSelectElement>("Layer").value, options.getByText("Layer").parentElement!.querySelector<HTMLElement>("[style]")!.style.background];
    const before = layer();
    press("v");
    expect(options.getByRole("button", { name: "Place via" }).getAttribute("aria-pressed")).toBe("true");
    // The field names the layer behind the via, in its colour.
    expect([before, layer()]).toEqual([["F.Cu", "rgb(210, 80, 79)"], ["B.Cu", "rgb(77, 134, 217)"]]);
    tap(145, 120);
    expect(screen.getByRole("application").textContent).toContain("Routing VCC on B.Cu. 2 corners placed");
    tap(145, 125);
    press("Backspace");
    press("Escape"); // keeps what was clicked
    expect(button("Undo: Route VCC")).toBeTruthy();
    await settled();
    expect(server.transactions[0]!.changes.map((c) => [c.kind, c.after])).toEqual([
      ["add_track", { start: { x: 140, y: 115 }, end: { x: 145, y: 115 }, width: 0.25, layer: "F.Cu", net: "VCC" }],
      ["add_track", { start: { x: 145, y: 115 }, end: { x: 145, y: 120 }, width: 0.25, layer: "F.Cu", net: "VCC" }],
      ["add_via", { x: 145, y: 120, diameter: 0.6, drill: 0.3, net: "VCC" }], // as the only via of the board
    ]);
  });

  it("doesn't place a track or via too close to something else, unless told to", async () => {
    await open(editing());
    tap(140, 110); // on a VCC track
    press("n");
    press("v");
    const options = within(screen.getByRole("toolbar", { name: "Via options" }));
    const warning = "Too close to a track on F.Cu (SIG): 0.050 mm, 0.200 mm needed"; // 0.5 less half of 0.6 and of 0.3
    tap(114, 110.5);
    expect(within(screen.getByRole("region", { name: "Status" })).getByText(warning)).toBeTruthy();
    expect(await screen.findByText(`${warning}.`)).toBeTruthy(); // what a click says
    expect(button("Undo").getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(options.getByLabelText("Keep clearance"));
    tap(114, 110.5);
    expect(button("Undo: Add a via to VCC")).toBeTruthy();
    press("Escape"); // back to selecting
    tap(114, 110.6);
    expect(properties().getAllByRole("status")[0]!.textContent).toBe(warning);
    await change("Diameter", "0.2");
    expect(properties().getByRole("alert").textContent).toBe("Larger than the drill.");
    await change("Diameter", "0.4");
    expect(value("Annular ring")).toBe("0.050 mm");
    await change("Y", "111");
    expect(properties().queryAllByRole("status")).toEqual([]);
    await settled();
    expect(server.transactions.map((t) => t.label)).toEqual(["Add a via to VCC", "Edit a via: diameter", "Move a via"]);
  });

  it("edits one track or several at a time", async () => {
    await open(editing());
    tap(115, 110);
    await change("Width", "10mil");
    expect(value("Width")).toBe("0.254");
    await change("End X", "117");
    // The via and the track behind it go along.
    expect([value("End X"), value("Length")]).toEqual(["117", "6.175 mm"]);
    await userEvent.selectOptions(field("Layer"), "B.Cu");
    expect(value("Layer")).toBe("B.Cu");
    press("z", { ctrlKey: true });
    press("t"); // on to the via, two more tracks and an arc
    expect([value("Tracks"), value("Vias"), value("Type"), field("Width").value, field("Width").placeholder]).toEqual(["4", "1", "3 straight, 1 arc", "", "Different"]);
    await change("Width", "0.2");
    expect(value("Width")).toBe("0.2");
    await userEvent.click(field("Locked: can't be moved or deleted"));
    press("Delete");
    expect(await screen.findByText("All of these are locked. Unlock them first.")).toBeTruthy();
    await settled();
    expect(server.transactions.map((t) => [t.label, t.changes.length])).toEqual([["Edit a track: width", 1], ["Move a track's end", 3], ["Edit 4 tracks: width", 4], ["Edit 5 objects: locked", 5]]);
  });

  it("draws a zone on a net, has KiCad fill it, and says when its copper is out of date", async () => {
    await open(editing());
    expect(screen.queryByText(/without copper|out of date/)).toBeNull();
    press("p");
    const options = within(screen.getByRole("toolbar", { name: "Zone options" }));
    await userEvent.selectOptions(options.getByLabelText("Layer"), "F.Cu");
    await userEvent.selectOptions(options.getByLabelText("Net"), "VCC");
    for (const [x, y] of [[125, 107], [135, 107], [135, 113]] as const) tap(x, y);
    expect(screen.getByRole("application").textContent).toContain("Drawing: zone on F.Cu. 3 corners placed");
    await userEvent.click(options.getByRole("button", { name: "Close" }));
    press("Escape");
    expect([value("Type"), value("Net"), value("Area")]).toEqual(["Copper zone", "VCC", "30.0 mm²"]); // it is selected
    expect(field("F.Cu").checked).toBe(true);
    expect(properties().getByText(/^Not filled\. KiCad makes the copper\./)).toBeTruthy();
    expect(names("Messages").join()).toContain("One zone has no copper yet");
    await settled();
    const { id } = server.transactions[0]!.changes[0]!.target;
    // From (126, 107.2) to (134.8, 107.2) and (134.8, 112.6), in steps of 0.1 µm. KiCad leaves the other zone without copper.
    const island = { layer: "F.Cu", path: [1_260_000, 1_072_000, 88_000, 0, 0, 54_000], stroke: 0 };
    server.fills = [{ status: "done", kicad_version: "9.0.6", rules: "defaults", ids: [id, normalized.zones[0]!.id!], copper: [[island], []] } satisfies DraftFill];
    await userEvent.click(screen.getByRole("button", { name: "Zones out of date" })); // the other one may have to keep clear of it
    expect(await screen.findByRole("button", { name: "Undo: Fill zones" }, { timeout: 5000 })).toBeTruthy();
    expect(properties().getByText(/^Filled by KiCad 9\.0\.6, with its own default clearances/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /without copper|out of date/ })).toBeNull();
    tap(101, 118);
    expect(properties().getByText(/^KiCad filled it, and no copper was left\./)).toBeTruthy();
    tap(130, 107);
    await change("Clearance", "0.3"); // its copper would be different now, so it is gone
    expect(properties().getByText(/^Not filled\./)).toBeTruthy();
    press("z", { ctrlKey: true });
    tap(115, 110); // the SIG track
    press("Delete");
    expect(names("Messages").join()).toContain("is from before your last edits");
    expect(screen.getByRole("button", { name: "Zones out of date" })).toBeTruthy();
    await settled();
    expect(server.transactions.map((t) => t.changes.map((c) => c.kind))).toEqual([["add_zone"], ["fill_zones"], ["remove_track"]]);
  }, 15_000);

  it("says why zones can't be filled", async () => {
    const d = structuredClone(normalized);
    d.zones = [];
    const first = renderWith(<Studio />, editing({ pcb: { normalized: vi.fn().mockResolvedValue(d) } }));
    await screen.findByRole("application");
    expect(button("Fill all zones with KiCad. This board has no copper zone.").getAttribute("aria-disabled")).toBe("true");
    first.unmount();
    const { get } = server.drafts;
    await open(editing({ drafts: { ...server.drafts, get: async () => ({ ...(await get()), kicad: false }) } }));
    expect(button("Fill all zones with KiCad. KiCad isn't connected to this VIA, so zones can't be filled here.")).toBeTruthy();
  });

  it("edits a zone: its net, layers and how it is filled, within what KiCad takes", async () => {
    await open(editing());
    tap(101, 118);
    expect(value("Net")).toBe("GND");
    await change("Net", "NOPE");
    expect(properties().getByRole("alert").textContent).toBe("There is no net with this name on the board.");
    await change("Net", "VCC");
    await change("Name", "Power");
    expect(field("B.Cu").matches(":disabled")).toBe(true); // the only layer
    await userEvent.click(field("F.Cu"));
    await change("Priority", "1.5");
    expect(properties().getByRole("alert").textContent).toMatch(/^A whole number up to 10000/);
    await change("Priority", "2");
    await change("Min. width", "0.6"); // the spokes are 0.5 wide
    expect(properties().getByRole("alert").textContent).toBe("Not wider than the spokes.");
    await change("Min. width", "0.4");
    await userEvent.selectOptions(field("Pads"), "Solid");
    expect(properties().queryByLabelText("Spoke width")).toBeNull();
    await change("Min. width", "0.6");
    await userEvent.selectOptions(field("Pads"), "Thermal spokes"); // makes the spokes as wide as the zone needs
    expect(value("Spoke width")).toBe("0.6");
    await userEvent.selectOptions(field("Islands"), "Remove small ones");
    expect(value("Smaller than")).toBe("10");
    await userEvent.selectOptions(field("Smoothing"), "Fillet");
    await change("Radius", "1");
    await userEvent.click(field("Locked: can't be moved or deleted"));
    await settled();
    expect(server.transactions.map((t) => t.changes[0]!.after)).toEqual([
      { net: "VCC" }, { name: "Power" }, { layers: ["F.Cu", "B.Cu"] }, { priority: 2 }, { min_thickness: 0.4 }, { pad_connection: "solid" }, { min_thickness: 0.6 },
      { pad_connection: "thermal", thermal_bridge: 0.6 }, { islands: "below_area", island_area: 10 }, { smoothing: "fillet" }, { smoothing_radius: 1 }, { locked: true },
    ]);
  });

  it("draws a keep-out area from the menu, and changes what it keeps out", async () => {
    await open(editing());
    await userEvent.click(button("Draw"));
    await userEvent.click(await screen.findByRole("menuitem", { name: /^Keep-out area/ }));
    for (const [x, y] of [[125, 107], [135, 107], [135, 113], [125, 107]] as const) tap(x, y); // closed at its first corner
    press("Escape");
    expect(value("Type")).toBe("Keep-out area");
    expect(["Tracks", "Vias", "Pads", "Copper of zones", "Footprints"].map((l) => field(l).checked)).toEqual([true, true, true, false, false]); // as KiCad begins
    await userEvent.click(field("Copper of zones"));
    await userEvent.click(field("Tracks"));
    await settled();
    expect(server.transactions.slice(1).map((t) => t.changes[0]!.after)).toEqual([
      { keepout: { tracks: false, vias: false, pads: false, copper_pour: false, footprints: true } },
      { keepout: { tracks: true, vias: false, pads: false, copper_pour: false, footprints: true } },
    ]);
  });

  it("draws with the keyboard alone, and edits a shape by its measures", async () => {
    await open(editing());
    press("e");
    const options = within(screen.getByRole("toolbar", { name: "Rectangle options" }));
    await userEvent.selectOptions(options.getByLabelText("Layer"), "F.SilkS");
    fireEvent.change(options.getByLabelText("Line width"), { target: { value: "0.2" } });
    fireEvent.blur(options.getByLabelText("Line width"));
    const canvas = screen.getByRole("application");
    canvas.focus();
    await userEvent.keyboard("{ArrowRight}{Enter}{ArrowRight>4/}{ArrowDown>2/}{Enter}"); // from the middle of the view, by 2 x 1 mm
    expect(button("Undo: Draw a rectangle")).toBeTruthy();
    press("Escape");
    expect([value("Left"), value("Top"), value("Width"), value("Height"), value("Line width")]).toEqual(["125", "115", "2", "1", "0.2"]);
    await change("Width", "5");
    await change("Left", "120");
    await change("Height", "0");
    expect(properties().getByRole("alert")).toBeTruthy();
    await userEvent.click(field("Filled"));
    await userEvent.selectOptions(field("Layer"), "F.Cu");
    await change("Net", "GND");
    await userEvent.selectOptions(field("Layer"), "B.SilkS"); // there are no nets there
    await settled();
    expect(server.transactions.map((t) => t.changes[0]!.after)).toEqual([
      { shape: "rect", points: [[125, 115], [127, 116]], width: 0.2, layer: "F.SilkS" },
      { points: [[125, 115], [130, 116]] }, { points: [[120, 115], [125, 116]] }, { filled: true }, { layer: "F.Cu" }, { net: "GND" }, { layer: "B.SilkS", net: "" },
    ]);
  });

  it("measures circles, lines and polygons, and lets their corners be typed", async () => {
    await open(editing());
    fireEvent.contextMenu(screen.getByRole("application"), onScreen(105, 124)); // the circle around (105, 125)
    await userEvent.keyboard("{Escape}");
    await change("Diameter", "3");
    await change("Centre X", "106");
    press("y"); // a polygon
    await userEvent.selectOptions(within(screen.getByRole("toolbar", { name: "Polygon options" })).getByLabelText("Layer"), "F.SilkS");
    for (const [x, y] of [[125, 107], [135, 107], [135, 113], [125, 107]] as const) tap(x, y);
    press("Escape");
    expect(value("Area")).toBe("30.0 mm²");
    await change("Corner 3 Y", "111");
    expect(value("Area")).toBe("20.0 mm²");
    tap(125, 100, { ctrlKey: true }); // nothing but the outline is there
    press("Escape");
    tap(125, 100);
    expect([value("Shape"), value("Layer"), value("Length")]).toEqual(["Line", "Edge.Cuts", "50.000 mm"]);
    await change("End X", "155"); // the right edge comes along
    press("Escape");
    expect(value("Outline")).toBe("Closed, 1575.0 mm²"); // (50 + 55) / 2 x 30
    tap(125, 100);
    press("Delete");
    expect(value("Outline")).toContain("Open at");
    const [first] = properties().getAllByTitle("Show this place");
    expect(properties().getAllByTitle("Show this place").map((b) => b.textContent).sort()).toEqual(["100.000, 100.000", "155.000, 100.000"]);
    const zoom = screen.getByTitle("Zoom, relative to the whole board");
    expect(zoom.textContent).toBe("100%");
    await userEvent.click(first!);
    expect(zoom.textContent).not.toBe("100%");
    await settled();
    expect(server.transactions.map((t) => t.changes[0]!.after)).toMatchObject([
      { points: [[105, 125], [106.5, 125]] }, { points: [[106, 125], [107.5, 125]] }, { shape: "polygon" }, { points: [[125, 107], [135, 107], [135, 111]] }, { points: [[100, 100], [155, 100]] }, {},
    ]);
  });

  it("writes on the board and edits what is written", async () => {
    await open(editing());
    press("i");
    const options = within(screen.getByRole("toolbar", { name: "Text options" }));
    const text = options.getByLabelText("Text");
    expect(document.activeElement).toBe(text);
    await userEvent.selectOptions(options.getByLabelText("Layer"), "B.SilkS");
    await userEvent.type(text, "Rev B{Enter}");
    tap(130, 120);
    press("Escape");
    expect([value("Text"), value("Layer"), value("X"), value("Height"), field("Mirrored").checked]).toEqual(["Rev B", "B.SilkS", "130", "1", true]); // reads from behind
    await userEvent.click(field("Mirrored"));
    expect(properties().getByText("It reads mirrored when you look at its side of the board.")).toBeTruthy();
    press("z", { ctrlKey: true });
    const box = properties().getByLabelText("Text");
    await userEvent.clear(box);
    await userEvent.type(box, "Rev C{Enter}2026{Control>}{Enter}{/Control}");
    await userEvent.click(field("Bold"));
    await change("Rotation", "-90");
    await userEvent.selectOptions(field("Across"), "Left");
    await userEvent.clear(box);
    fireEvent.blur(box);
    expect(properties().getByRole("alert").textContent).toBe("A text can't be empty. Delete it instead.");
    await settled();
    expect(server.transactions.slice(1).map((t) => t.changes[0]!.after)).toEqual([{ text: "Rev C\n2026" }, { bold: true }, { rotation: 270 }, { align: "left" }]);
  });

  it("adds and removes corners where the menu is opened", async () => {
    await open(editing());
    const canvas = screen.getByRole("application");
    const menu = async (x: number, y: number, name: string) => {
      fireEvent.contextMenu(canvas, onScreen(x, y));
      await userEvent.click(await screen.findByRole("menuitem", { name }));
    };
    tap(101, 115); // the left edge of the GND zone
    expect(value("Type")).toBe("Copper zone");
    await menu(101, 115, "Add a corner here");
    fireEvent.contextMenu(canvas, onScreen(135, 125)); // in the middle there is no edge
    expect(within(await screen.findByRole("menu")).queryByRole("menuitem", { name: /corner/ })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await menu(101, 101, "Remove this corner");
    await settled();
    expect(server.transactions.map((t) => (t.changes[0]!.after as { outline: unknown }).outline)).toEqual([
      [[101, 101], [149, 101], [149, 129], [101, 129], [101, 115]],
      [[149, 101], [149, 129], [101, 129], [101, 115]],
    ]);
  });

  it("changes how many copper layers there are, and what they are called", async () => {
    await open(editing());
    await userEvent.click(button("Edit layers"));
    const dialog = within(await screen.findByRole("dialog", { name: "Layers" }));
    await userEvent.selectOptions(dialog.getByLabelText("Copper layers"), "4");
    const name = dialog.getByLabelText("Name of In1.Cu");
    await userEvent.type(name, "a/b{Enter}");
    expect(dialog.getByRole("alert").textContent).toContain("in the name of a layer");
    await userEvent.clear(name);
    await userEvent.type(name, "Ground{Enter}");
    await userEvent.type(dialog.getByLabelText("Name of In2.Cu"), "Ground{Enter}");
    expect(dialog.getByRole("alert").textContent).toBe("Another layer is called Ground already.");
    await userEvent.selectOptions(dialog.getByLabelText("Type of In1.Cu"), "Power");
    await userEvent.keyboard("{Escape}");
    expect(value("Copper layers")).toBe("4");
    await userEvent.click(screen.getByRole("tab", { name: "Layers" }));
    expect(names("Layers").slice(0, 4).map((l) => l!.replace("Active", ""))).toEqual(["F.Cu", "In1.CuGround", "In2.Cu", "B.Cu"]);
    // What is on a layer keeps it.
    press("x");
    tap(140, 115);
    await userEvent.selectOptions(within(screen.getByRole("toolbar", { name: "Route options" })).getByLabelText("Layer"), "In1.Cu");
    press("Escape");
    await settled();
    expect(server.transactions.map((t) => t.changes[0])).toMatchObject([
      { kind: "set_copper_layer_count", after: { count: 4 } }, { kind: "edit_layer", target: { id: "In1.Cu" }, after: { user_name: "Ground" } }, { kind: "edit_layer", after: { type: "power" } },
    ]);
  });

  it("tells after a save what KiCad did with the zones", async () => {
    const next = revision({ id: "r2", revision_number: 2 });
    const get = vi.fn().mockResolvedValueOnce(design()).mockResolvedValue(design({ current_revision: next, latest_revision: next, revisions: [next, revision()] }));
    await open(editing({ designs: { get, list: vi.fn().mockResolvedValue([]) } }));
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    server.statuses = [{ status: "applied", result_revision_id: "r2", result: { zones: { filled: false, message: "KiCad didn't answer in time." }, kicad: { version: "9.0.6", opens: true, differences: [] } } }];
    await userEvent.click(button("Save 1 unsaved edit"));
    Object.assign(server, { version: null, transactions: [], cursor: 0 });
    expect(await screen.findByText("Saved as r2", undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText("KiCad didn't answer in time. KiCad 9.0.6 opens it and counts the same as VIA.")).toBeTruthy();
    await userEvent.click(button("Name this version"));
    expect(within(screen.getByRole("article", { name: "Version r2" })).getByRole("textbox", { name: "Name" })).toBeTruthy();
  });

  it("lists the versions with what made them and what KiCad says about their files", async () => {
    const [r1, r2, r3, r4] = [
      revision({ id: "r1", kicad: { version: "9.0.6", opens: true, differences: [] } }),
      revision({ id: "r2", revision_number: 2, parent_revision_id: "r1", kicad: { version: "9.0.6", opens: true, differences: [{ what: "tracks", kicad: 12, via: 13 }] } }),
      revision({ id: "r3", revision_number: 3, parent_revision_id: "r2", name: "Fits the case", created_by: { id: "u2", display_name: "Bo" }, object_counts: { component_count: 1, track_count: 9, via_count: 0, zone_count: 1, copper_layer_count: 2 } }),
      revision({ id: "r4", revision_number: 4, status: "failed", error_message: "The file ends too early.", object_counts: {} }),
    ];
    const made = (id: string, title: string | null, finding_count: number | null) => ({ revision_id: id, title, finding_count });
    const rename = vi.fn(async (id: string, name: string | null) => ({ ...r3, id, name }));
    await open(editing({
      designs: { get: vi.fn().mockResolvedValue(design({ current_revision: r3, latest_revision: r4, revisions: [r4, r3, r2, r1] })), list: vi.fn().mockResolvedValue([]) },
      changes: { lineage: vi.fn().mockResolvedValue([made("r3", "Studio: 1 part edited", 2), made("r2", "Wider power tracks", null), made("r1", null, 0)]) },
      revisions: { rename },
    }));
    await userEvent.click(button("r3, Fits the case. Versions of the board"));
    await waitFor(() => expect(names("Versions").map((t) => t!.replace(/\w{3} \d+, 2026.*$/, ""))).toEqual(["r4board.kicad_pcbAda Lovelace", "r3Fits the caseCurrentBo", "r2Wider power tracksAda Lovelace", "r1board.kicad_pcbAda Lovelace"]));
    const version = () => within(screen.getByRole("article", { name: /^Version/ }));
    const says = (label: string) => version().getByText(label).nextElementSibling!.textContent;
    expect([says("Made from"), says("KiCad"), says("Checks"), says("On the board")]).toEqual(["r2: Studio: 1 part edited", "KiCad hasn't opened this file.", "2 findings in the last analysis", "1 part, 9 tracks, 0 vias, 1 zone, 2 copper layers"]);
    expect(version().queryByRole("button", { name: "Make current" })).toBeNull(); // it is
    await change("Name", "Fits the case, thinner", version());
    expect(rename).toHaveBeenCalledWith("r3", "Fits the case, thinner");
    expect(await screen.findByRole("button", { name: "r3, Fits the case, thinner. Versions of the board" })).toBeTruthy();
    await change("Name", " ", version());
    expect(rename).toHaveBeenLastCalledWith("r3", null);
    await userEvent.click(row("Versions", /^r2/));
    expect([says("KiCad"), says("Checks")]).toEqual(["KiCad 9.0.6 opens this file, but counts 12 tracks where VIA reads 13.", "Not analysed yet"]);
    expect(version().getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/projects/p1/designs/d1/studio?revision=r2");
    expect(version().getByRole("link", { name: "Download" }).getAttribute("href")).toBe("/api/v1/files/f1/download");
    await userEvent.click(row("Versions", /^r1/));
    expect([says("Made from"), says("KiCad"), says("Checks")]).toEqual(["Uploaded as board.kicad_pcb", "KiCad 9.0.6 opens this file and counts the same parts, pads, tracks, vias, zones, nets and copper layers as VIA.", "0 findings in the last analysis"]);
    await userEvent.click(row("Versions", /^r4/));
    expect(says("State")).toBe("VIA couldn't read it. The file ends too early.");
    expect([version().queryByRole("link", { name: "Open" }), version().queryByRole("button", { name: "Make current" })]).toEqual([null, null]);
  });

  it("compares the board with another version, and with itself before the edits", async () => {
    const [r1, r2] = [revision(), revision({ id: "r2", revision_number: 2, parent_revision_id: "r1" })];
    const older = structuredClone(normalized);
    older.components[1]!.value = "1uF"; // C1 is 100nF now
    older.tracks.pop(); // the one of GND
    await open(editing({
      designs: { get: vi.fn().mockResolvedValue(design({ current_revision: r2, latest_revision: r2, revisions: [r2, r1] })), list: vi.fn().mockResolvedValue([]) },
      pcb: { normalized: vi.fn(async (_: string, id: string) => (id === "r1" ? older : normalized)) },
    }));
    press("V", { shiftKey: true });
    expect(screen.queryByRole("button", { name: /^Compare/ })).toBeNull(); // r2 is on the screen, as it was saved
    await userEvent.click(row("Versions", /^r1/));
    await userEvent.click(button("Compare with r2"));
    await screen.findByRole("list", { name: "Differences" });
    expect(names("Differences")).toEqual(["ChangedPartC1Value: 1uF → 100nF", "AddedNetGND1 track added"]);
    const bar = () => within(screen.getByRole("toolbar", { name: "Comparison" }));
    const shown = () => bar().getAllByRole("radio").map((r) => [r.textContent, r.getAttribute("aria-checked")]);
    expect(shown()).toEqual([["r1", "false"], ["Both", "true"], ["r2", "false"]]);
    expect(bar().getByRole("status").textContent).toBe("1 added, 1 changed");
    expect(screen.getByText(/^Design rules, net classes and the copper/)).toBeTruthy();

    await userEvent.click(row("Differences", /C1/));
    const table = () => screen.getByRole("article", { name: "Difference" }).querySelector("table")!;
    const cells = () => [...table().rows].map((r) => [...r.cells].map((c) => c.textContent));
    expect(cells()).toEqual([["What", "r1", "r2"], ["Value", "1uF", "100nF"]]);
    await userEvent.click(row("Differences", /GND/));
    expect(cells()).toEqual([["What", "r2"], ["Tracks", "1"], ["Length", "15.000 mm"], ["Widths", "0.5 mm"], ["Layers", "B.Cu"]]);
    press("o");
    expect(shown()[0]).toEqual(["r1", "true"]);
    press("o");
    expect(shown()[2]).toEqual(["r2", "true"]);
    await userEvent.click(bar().getByRole("radio", { name: "Both" }));
    // The board can't be edited meanwhile. Picking a part closes nothing, Escape goes back to the versions.
    expect(button("Route").getAttribute("aria-disabled")).toBe("true");
    press("Escape");
    expect(screen.queryByRole("toolbar", { name: "Comparison" })).toBeNull();
    expect(within(screen.getByRole("article", { name: "Version r1" })).getByRole("button", { name: "Compare with r2" })).toBeTruthy();

    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    await userEvent.click(row("Versions", /^r2/));
    await userEvent.click(button("Compare with your edits"));
    await screen.findByRole("list", { name: "Differences" });
    expect(names("Differences")).toEqual(["ChangedPartR1Position: 110, 110 mm → 111, 110 mm", "ChangedNetSIG1 track changed", "ChangedNetVCC1 track changed"]); // its tracks went along
    expect(shown().map(([name]) => name)).toEqual(["r2", "Both", "r2 with your edits"]);
    await settled();
    press("s", { ctrlKey: true }); // the edits that were looked at
    await waitFor(() => expect(server.saved).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("toolbar", { name: "Comparison" })).toBeNull();
  }, 15_000);

  it("opens with a comparison for somebody who asked for one, and says when it can't", async () => {
    navigation.search = new URLSearchParams("compare=r1");
    const [r1, r2] = [revision(), revision({ id: "r2", revision_number: 2, parent_revision_id: "r1" })];
    const get = vi.fn((_: string, id: string) => (id === "r1" ? Promise.reject(new ApiError(503, "unavailable", "VIA can't be reached.")) : Promise.resolve(normalized)));
    await open(client({
      projects: { get: vi.fn().mockResolvedValue(project({ my_role: "viewer" })) }, // who can't edit it can look at it
      designs: { get: vi.fn().mockResolvedValue(design({ current_revision: r2, latest_revision: r2, revisions: [r2, r1] })), list: vi.fn().mockResolvedValue([]) },
      pcb: { normalized: get },
    }));
    const again = await screen.findByRole("button", { name: "Try again" });
    expect(screen.getAllByText("VIA can't be reached.")).toHaveLength(2); // over the board and in the list
    get.mockResolvedValue(normalized);
    await userEvent.click(again);
    expect(await screen.findByText("VIA reads both boards the same.")).toBeTruthy();
    expect(screen.getByRole("toolbar", { name: "Comparison" }).textContent).toContain("No difference");
    await userEvent.click(within(screen.getByRole("tabpanel", { name: /^Versions/ })).getByRole("button", { name: "Versions" }));
    expect(names("Versions")).toHaveLength(2);
  });

  it("goes back to an earlier version, once the edits to this one are stored", async () => {
    const [r1, r2] = [revision(), revision({ id: "r2", revision_number: 2, parent_revision_id: "r1" })];
    const at = (current: typeof r1) => design({ current_revision: current, latest_revision: r2, revisions: [r2, r1] });
    const get = vi.fn().mockResolvedValue(at(r2));
    const restore = vi.fn().mockRejectedValueOnce(new ApiError(409, "apply_in_progress", "The board is being saved.")).mockImplementation(async () => (get.mockResolvedValue(at(r1)), r1));
    await open(editing({ designs: { get, list: vi.fn().mockResolvedValue([]) }, revisions: { restore } }));
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    press("V", { shiftKey: true });
    await userEvent.click(row("Versions", /^r1/));
    const make = async () => {
      await userEvent.click(button("Make current"));
      expect(screen.getByRole("group", { name: "Make current" }).textContent).toContain("Nothing is deleted: r2 stays in this list, and so does your unsaved edit to r2.");
      await userEvent.click(button("Make r1 current"));
    };
    server.next = [new ApiError(422, "invalid_draft", "The edit history doesn't add up.")];
    await make();
    expect(await screen.findByText("Your last edits aren't stored yet. Try again once they are.")).toBeTruthy();
    expect(restore).not.toHaveBeenCalled();
    await userEvent.click(button("Try again"));
    await settled();
    await userEvent.click(button("Make r1 current"));
    expect(await screen.findByText("The board is being saved.")).toBeTruthy();
    await userEvent.click(button("Make r1 current"));
    expect(await screen.findByText("r1 is the current version again")).toBeTruthy();
    expect(restore).toHaveBeenLastCalledWith("r1");
    expect(await screen.findByRole("button", { name: "r1. Versions of the board" })).toBeTruthy();
    expect(server.transactions).toHaveLength(1); // kept, for r2
  });

  it("places one more of a footprint with the keyboard alone", async () => {
    await open(editing());
    await userEvent.click(screen.getByRole("tab", { name: "Footprints" }));
    expect(names("Footprints").find((n) => n!.includes("R_0603"))).toBe("R_0603_1608Metric1Place");
    await userEvent.click(button("Place R_0603_1608Metric"));
    const canvas = screen.getByRole("application");
    await waitFor(() => expect(document.activeElement).toBe(canvas));
    expect(canvas.textContent).toContain("Add R2");
    // The middle of the 50 x 30 mm board at (100,100), on the 0.5 mm grid, then two steps right and one down.
    await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowDown}r{Enter}");
    expect([value("Reference"), value("X"), value("Y"), value("Rotation")]).toEqual(["R2", "126", "115.5", "90"]);
    expect(value("Value")).toBe("R_0603_1608Metric");
    expect(names("Pads")).toEqual(["1No net", "2No net"]);
    expect(names("Footprints").find((n) => n!.includes("R_0603"))).toBe("R_0603_1608Metric2Place");
  });

  it("moves with the arrow keys, duplicates and deletes", async () => {
    await open(editing());
    const zoomed = screen.getByTitle("Zoom, relative to the whole board");
    await userEvent.click(row("Components", /R1/));
    press("ArrowLeft");
    press("ArrowUp");
    expect([value("X"), value("Y")]).toEqual(["109.5", "109.5"]);
    press("ArrowLeft", { shiftKey: true });
    expect(value("X")).toBe("109");
    expect(button("Save 1 unsaved edit")).toBeTruthy(); // steps that follow each other are one edit
    press("d", { ctrlKey: true });
    expect(button("Move").getAttribute("aria-pressed")).toBe("true");
    press("Escape");
    expect(names("Components")).toHaveLength(4);
    press("d", { ctrlKey: true });
    press("Enter");
    expect(names("Components")).toHaveLength(5);
    press("Backspace");
    expect(names("Components")).toHaveLength(4);
    expect(screen.queryByRole("heading", { name: "Component" })).toBeNull();
    expect(zoomed.textContent).toBeTruthy();
  });

  it("lists what was done, goes back to any of it, and discards all of it after asking", async () => {
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    await change("Value", "1k");
    await userEvent.click(screen.getByRole("tab", { name: "History2" }));
    expect(names("Edits")).toEqual(["2Edit R1: value", "1Move R13 objects", "r1 as it was opened"]); // two tracks went along
    await userEvent.click(row("Edits", /as it was opened/));
    expect([value("X"), value("Value")]).toEqual(["110", "10k"]);
    await userEvent.click(row("Edits", /Edit R1/));
    expect([value("X"), value("Value")]).toEqual(["111", "1k"]);
    await settled();
    await userEvent.click(button("Discard all edits"));
    expect(server.discarded).toBe(0);
    await userEvent.click(button("Discard"));
    await waitFor(() => expect(screen.getByText(/Nothing has been edited since r1 was opened/)).toBeTruthy());
    expect([server.discarded, value("X")]).toEqual([1, "110"]);
  });

  it("saves the edits as the next revision and goes on with it", async () => {
    const next = revision({ id: "r2", revision_number: 2 });
    const get = vi.fn().mockResolvedValueOnce(design()).mockResolvedValue(design({ current_revision: next, latest_revision: next, revisions: [next, revision()] }));
    const moved = structuredClone(normalized);
    moved.components[0]!.position.x = 111;
    const c = editing({
      designs: { get, list: vi.fn().mockResolvedValue([]) },
      pcb: { normalized: vi.fn(async (_d: string, r: string) => structuredClone(r === "r2" ? moved : normalized)) },
    });
    await open(c);
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    const canvas = screen.getByRole("application");
    server.statuses = [{ status: "applying" }, { status: "applied", result_revision_id: "r2", result: { zones: null } }];
    await userEvent.click(button("Save 1 unsaved edit"));
    expect(button("Saving")).toBeTruthy();
    expect(button("Rotate").getAttribute("aria-disabled")).toBe("true"); // nothing changes under way
    expect(field("X").matches(":disabled")).toBe(true);
    Object.assign(server, { version: null, transactions: [], cursor: 0 });
    expect(await screen.findByText("Saved as r2", undefined, { timeout: 5000 })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("application")).not.toBe(canvas));
    expect([value("Reference"), value("X")]).toEqual(["R1", "111"]); // still selected
    expect(screen.getByText("r2")).toBeTruthy();
    expect(button("Save").getAttribute("aria-disabled")).toBe("true");
    expect(c.pcb.normalized).toHaveBeenCalledTimes(2);
  });

  it("says why a save failed, part by part, and keeps the edits", async () => {
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    server.statuses = [{ status: "failed", error_message: "1 of 1 changes couldn't be applied." }];
    server.lastSave = { change_set_id: "cs1", status: "failed", error_code: "patch_refused", error_message: "1 of 1 changes couldn't be applied.", refused: [{ target: { kind: "component", id: "x", label: "R1" }, reason: "the footprint contains a dimension" }] };
    press("s", { ctrlKey: true });
    const alert = await screen.findByRole("alert", undefined, { timeout: 5000 });
    expect(alert.textContent).toContain("Not saved. 1 of 1 changes couldn't be applied. Your edits are still here.");
    expect(alert.textContent).toContain("R1: the footprint contains a dimension");
    expect(value("X")).toBe("111");
    await change("X", "112"); // and can be changed again
    await userEvent.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks which edits count when another tab has edited the board", async () => {
    await open(editing());
    server.next = [new ApiError(409, "draft_conflict", "This board has been edited in another tab or window.")];
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    expect((await screen.findByRole("alert", undefined, { timeout: 3000 })).textContent).toContain("edited in another tab");
    expect(screen.getByText("Edits only in this tab")).toBeTruthy();
    await userEvent.click(button("The ones on this screen"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(screen.getByText("Edits kept on VIA")).toBeTruthy());
    expect(server.transactions).toHaveLength(1);
    // The other way round: another tab turns R1 over, this one moves it again.
    server.transactions = [{ label: "Rotate R1", changes: [{ kind: "edit_component", target: { kind: "component", id: normalized.components[0]!.id! }, after: { rotation: 90 } }] }];
    server.version = "theirs";
    await change("X", "112");
    await userEvent.click(await screen.findByRole("button", { name: "The other ones" }, { timeout: 3000 }));
    await waitFor(() => expect([value("X"), value("Rotation")]).toEqual(["110", "90"]));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Edits kept on VIA")).toBeTruthy();
  });

  it("goes on with the newest revision when the edited one is no longer current", async () => {
    const newer = revision({ id: "r5", revision_number: 5 });
    const get = vi.fn().mockResolvedValueOnce(design()).mockResolvedValue(design({ current_revision: newer, latest_revision: newer, revisions: [newer, revision()] }));
    const save = vi.fn().mockRejectedValue(new ApiError(409, "base_not_current", "The design has a newer revision than the one you edited."));
    await open(editing({ designs: { get, list: vi.fn().mockResolvedValue([]) }, drafts: { ...server.drafts, save } }));
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    press("s", { ctrlKey: true });
    await userEvent.click(await screen.findByRole("button", { name: "Open the newest revision" }, { timeout: 3000 }));
    expect(await screen.findByText("r5")).toBeTruthy();
    expect(screen.queryByText(/^Saved as/)).toBeNull();
    expect(value("Reference")).toBe("R1");
  });

  it("checks the board with its edits, and shows what was found and where", async () => {
    const review = vi.fn().mockResolvedValue({ status: "dismissed", status_reason: "Meant so." });
    const near = { bbox: { min_x: 109, min_y: 109, max_x: 111, max_y: 111 }, points: [{ x: 110, y: 110 }], layers: ["F.Cu"] };
    const about = (description: string, more: object = {}) => boardFinding({ fingerprint: description, description, ...more });
    server.checks = [boardCheck([
      about("R1 is 0.10 mm from a track.", { new: true, region: near, objects: [{ kind: "component", id: R1, label: "R1" }, { kind: "track", id: "gone", label: "Track on F.Cu" }], evidence: [{ kind: "measured", label: "Clearance", value: "0.10 mm", numeric_value: 0.1, unit: "mm", expected: "0.20 mm" }] }),
      about("C1 is 0.15 mm from a track.", { new: false, stored_id: "s2" }),
      about("GND isn't connected.", { new: false, stored_id: "s3", rule: "net_not_connected", title: "Net not connected", source: "via_deterministic", severity: "critical", objects: [{ kind: "net", id: "GND", label: "GND" }] }),
    ], {
      compared_with: { run_id: "a1", revision_number: 1, finished_at: null }, zones: { filled: false, message: "This file has no clearances." }, resolved: [about("VCC isn't connected.")],
      checks: [{ check_id: "courtyards", version: "1", status: "skipped", finding_count: 0, duration_ms: 1, message: "The footprints have none." }],
    })];
    await open(editing({ analysis: { review } }));
    const panel = () => within(screen.getByRole("tabpanel", { name: /^Checks/ }));
    await userEvent.click(row("Components", /R1/));
    await change("X", "111");
    await userEvent.click(screen.getByRole("tab", { name: "Checks" }));
    expect(await panel().findByText(/hasn't been checked yet/)).toBeTruthy();
    await userEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Check the board" }));
    expect(panel().getByText("Checking the board")).toBeTruthy();
    expect((await panel().findByText(/unsaved edit/, undefined, { timeout: 5000 })).textContent).toBe("r1 with 1 unsaved edit. Compared with the analysis of r1. The zones count with the copper they have in the file. This file has no clearances.");
    expect(server.checkedVersions).toEqual([server.version]);
    expect(panel().getByRole("list", { name: "Checks that didn't run" }).textContent).toBe("Courtyards didn't run: The footprints have none.");
    expect(names("Findings")).toEqual(["HighClearance violation2", "CriticalNet not connected. GND isn't connected.VIA check"]);
    await userEvent.click(row("Findings", /Clearance violation/));
    expect(names("Findings").slice(1, 3)).toEqual(["R1 is 0.10 mm from a track.NewKiCad DRC", "C1 is 0.15 mm from a track.KiCad DRC"]);

    // A finding selects what it is about. What is gone can't be gone to.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await userEvent.click(row("Findings", /^R1 is/));
    expect(value("Reference")).toBe("R1");
    const finding = () => within(panel().getByRole("article", { name: "Finding" }));
    expect(finding().getByText("Clearance").nextElementSibling!.textContent).toBe("0.10 mm (expected 0.20 mm)");
    expect(finding().getByText("Track on F.Cu").closest("button")).toBeNull();
    expect(finding().getByText(/^It isn't in the analysis of the saved revision/)).toBeTruthy();
    await userEvent.click(row("Findings", /GND/));
    expect(button("Highlight the selected net").getAttribute("aria-pressed")).toBe("true");

    // One that the saved revision has too can be decided about.
    await userEvent.click(row("Findings", /^C1 is/));
    await userEvent.type(finding().getByLabelText("Review note"), "Meant so.");
    await userEvent.click(finding().getByRole("button", { name: "Dismiss" }));
    expect(review).toHaveBeenCalledWith("s2", "dismissed", "Meant so.");
    expect(row("Findings", /^C1 is/).textContent).toContain("Dismissed");
    await userEvent.click(finding().getByRole("button", { name: "Close the finding" }));

    await userEvent.click(panel().getByRole("button", { name: "New 1" }));
    expect(names("Findings")).toEqual(["HighClearance violation. R1 is 0.10 mm from a track.NewKiCad DRC"]);
    await userEvent.click(panel().getByRole("button", { name: "Solved 1" }));
    expect(names("Findings")).toHaveLength(1);
    press("z", { ctrlKey: true });
    expect(panel().getByText("From before your last edits")).toBeTruthy();
    press("y", { ctrlKey: true });
    expect(panel().queryByText("From before your last edits")).toBeNull();
  }, 15_000);

  it("shows what VIA proposes on the board, and changes nothing before it is taken", async () => {
    const C1 = "a1f0b6a4-0000-4000-8000-000000000002";
    const passed = proposal([]).validation;
    server.proposed = [proposed([
      proposal([moving(R1, "R1", { x: 110, y: 110 }, { x: 112, y: 109 }), moving(C1, "C1", { x: 120, y: 115 }, { x: 121, y: 115 })], { trade_offs: ["Moves routed parts."] }),
      proposal([moving(C1, "C1", { x: 120, y: 115 }, { x: 121, y: 115 })], { key: "bad", title: "A bad one", validation: { ...passed, status: "failed", new_problems: ["Two parts overlap."] } }),
    ], ["Layers: every copper layer carries routing."])];
    await open(editing());
    await userEvent.click(row("Components", /R1/));
    fireEvent.keyDown(document.body, { key: "O", shiftKey: true });
    const panel = () => within(screen.getByRole("tabpanel", { name: /^Optimize/ }));
    await userEvent.click(panel().getByRole("checkbox", { name: "Board area" }));
    await userEvent.click(panel().getByRole("checkbox", { name: "Placement" }));
    await userEvent.click(panel().getByRole("button", { name: "Propose improvements" }));
    expect(panel().getByText("Looking for improvements")).toBeTruthy();
    await panel().findByRole("list", { name: "Proposals" }, { timeout: 5000 });
    expect(server.asked).toEqual([expect.objectContaining({ objectives: ["manufacturability", "placement"], version: null })]);
    expect(names("Proposals")).toEqual(["Needs routingMove parts closer to what they connect toRatsnest length −12.3 mm2 changes", "Failed checksA bad oneRatsnest length −12.3 mm1 change"]);
    expect(panel().getByText("Layers: every copper layer carries routing.")).toBeTruthy();

    // One that VIA's checks are against can be looked at, but not be taken.
    await userEvent.click(row("Proposals", /A bad one/));
    const bar = () => within(screen.getByRole("toolbar", { name: "Proposal on the board" }));
    expect(bar().getByRole("button", { name: "Take 1 change" }).hasAttribute("disabled")).toBe(true);
    expect(panel().getByText("Two parts overlap.")).toBeTruthy();
    await userEvent.click(panel().getByRole("button", { name: "Reject" }));
    expect(screen.queryByRole("toolbar", { name: "Proposal on the board" })).toBeNull();
    expect(names("Proposals")[1]).toContain("Rejected");

    await userEvent.click(row("Proposals", /Move parts closer/));
    expect(names("Proposals").slice(1, 3)).toEqual(["Move componentR1(110, 110) → (112, 109) mm", "Move componentC1(120, 115) → (121, 115) mm"]);
    await userEvent.click(row("Components", /R1/));
    expect([value("X"), field("X").matches(":disabled")]).toEqual(["112", true]);
    expect(button("Save").getAttribute("aria-disabled")).toBe("true");
    press("o");
    expect([value("X"), bar().getByRole("radio", { name: "Now" }).getAttribute("aria-checked")]).toEqual(["110", "true"]);
    press("s", { ctrlKey: true });
    expect(await screen.findByText("Take the proposal or close it first.")).toBeTruthy();
    press("o");
    await userEvent.click(panel().getByRole("checkbox", { name: "Move component C1" }));
    expect(server.requests).toEqual([]);
    await userEvent.click(bar().getByRole("button", { name: "Take 1 change" }));
    await settled();
    expect(server.transactions).toEqual([{ label: "Optimize: Move parts closer to what they connect to", changes: expect.arrayContaining([expect.objectContaining({ kind: "edit_component", target: expect.objectContaining({ id: R1 }), after: { x: 112, y: 109 } })]) }]);
    await userEvent.click(row("Components", /R1/));
    expect([names("Proposals")[0]!.includes("Taken"), value("X")]).toEqual([true, "112"]);
    expect(panel().getByText("From before your last edits")).toBeTruthy();
    press("z", { ctrlKey: true });
    expect([names("Proposals")[0]!.includes("Taken"), value("X")]).toEqual([false, "110"]);
    expect(panel().getByRole("button", { name: "Show on the board" })).toBeTruthy();
  }, 15_000);

  it("asks the assistant about what is selected, and leaves what it suggests to the person", async () => {
    const knowledge = [{ entry_id: "e1", version: 1, title: "Decoupling", category: "component_selection" as const, verification_status: "verified" as const, source: "Datasheet", status: "approved" as const, cited: true }];
    const suggestion = { objective: "placement" as const, components: ["R1"], why: "R1 is far from C1." };
    const explain = vi.fn()
      .mockRejectedValueOnce(new ApiError(403, "consent_required", "The project owner hasn't allowed it."))
      .mockResolvedValue(aiOutput({ references: [{ kind: "component", id: "R1" }, { kind: "component", id: "R1" }, { kind: "net", id: "GND" }, { kind: "component", id: "U9" }], optimizations: [suggestion] }, { knowledge }));
    const grantConsent = vi.fn().mockResolvedValue({});
    const status = vi.fn().mockResolvedValue({ enabled: true, provider: "someone", text: true, structured_output: true, embeddings: false, external: true, default_model: null });
    server.proposed = [proposed([], ["Nothing is shorter."])];
    await open(editing({ drafts: { ...server.drafts, explain }, ai: { status, grantConsent } }));
    await userEvent.click(row("Components", /R1/));
    fireEvent.keyDown(document.body, { key: "A", shiftKey: true });
    const panel = () => within(screen.getByRole("tabpanel", { name: "Assistant" }));
    await panel().findByText(/What VIA measures of the board is sent to Someone, never the file/);
    expect(panel().getByRole("button", { name: "R1" }).getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(panel().getByRole("button", { name: "What does this part do on this board?" }));
    await userEvent.click(await panel().findByRole("button", { name: "Allow AI processing for this project" }));
    const answer = within(await panel().findByRole("article", { name: "What does this part do on this board?" }));
    expect([grantConsent.mock.calls, explain.mock.calls.length, explain.mock.lastCall![1].focus]).toEqual([[["p1"]], 2, { kind: "component", id: "R1" }]);
    expect(answer.getByText("AI suggestion · unverified")).toBeTruthy();
    expect(answer.getByRole("link", { name: "Decoupling" }).getAttribute("target")).toBe("_blank");
    // What it refers to is on the board, once each; what isn't there is no link.
    expect([answer.getAllByRole("button", { name: "R1" }).length, answer.queryByRole("button", { name: "U9" })]).toEqual([1, null]);
    await userEvent.click(answer.getByRole("button", { name: "Net GND" }));
    expect(button("Highlight the selected net").getAttribute("aria-pressed")).toBe("true");

    // Another question is asked with the keyboard.
    await userEvent.type(panel().getByRole("textbox", { name: "Question" }), "And the board?{Enter}");
    await panel().findByRole("article", { name: "And the board?" });
    expect((panel().getByRole("textbox", { name: "Question" }) as HTMLTextAreaElement).value).toBe("");

    await userEvent.click(answer.getByRole("button", { name: "Work it out" }));
    expect(await screen.findByText("Nothing is shorter.", undefined, { timeout: 5000 })).toBeTruthy();
    expect(server.asked).toEqual([expect.objectContaining({ objectives: ["placement"], constraints: expect.objectContaining({ fixed_components: ["C1", "J1", "H1"] }) })]);
    expect(server.requests).toEqual([]);
  }, 15_000);

  it("takes a finding or a proposal to the assistant, and says when there is none", async () => {
    server.analysis = boardCheck([boardFinding()], { run_id: "run1" });
    server.proposed = [proposed([proposal([moving(R1, "R1", { x: 110, y: 110 }, { x: 112, y: 109 })])])];
    const status = vi.fn().mockResolvedValue({ enabled: true, provider: "own", text: true, structured_output: true, embeddings: false, external: false, default_model: null });
    const c = await open(editing({ ai: { status } }));
    await userEvent.click(screen.getByRole("tab", { name: "Checks" }));
    await userEvent.click(within(await screen.findByRole("list", { name: "Findings" })).getByRole("button"));
    await userEvent.click(screen.getByRole("button", { name: "Ask about it" }));
    expect((await screen.findByRole("textbox", { name: "Question" })).getAttribute("placeholder")).toBe("Ask about Clearance violation");
    expect(screen.queryByText(/is sent to/)).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: /^Optimize/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Placement" }));
    await userEvent.click(within(screen.getByRole("tabpanel", { name: /^Optimize/ })).getByRole("button", { name: "Propose improvements" }));
    await userEvent.click(within(await screen.findByRole("list", { name: "Proposals" }, { timeout: 5000 })).getByRole("button"));
    await userEvent.click(screen.getByRole("button", { name: "Ask about it" }));
    expect(screen.getByRole("textbox", { name: "Question" }).getAttribute("placeholder")).toBe("Ask about Move parts closer to what they connect to");
    expect(c.drafts.explain).not.toHaveBeenCalled();

    status.mockResolvedValue({ enabled: false, provider: "disabled", text: false, structured_output: false, embeddings: false, external: false, default_model: null });
    await userEvent.click(screen.getByRole("tab", { name: "Properties" }));
    await userEvent.click(screen.getByRole("tab", { name: "Assistant" }));
    expect(await screen.findByText(/no AI provider is configured on this VIA server/)).toBeTruthy();
  }, 15_000);

  it("shows what VIA Learn knows about what is selected", async () => {
    const search = vi.fn().mockResolvedValue(page([entry()], 12));
    await open(editing({ learn: { search } }));
    await userEvent.click(screen.getByRole("tab", { name: "Learn" }));
    expect(await screen.findByText("Copper pour under a regulator")).toBeTruthy();
    expect(search).toHaveBeenLastCalledWith({ q: undefined, limit: 10 }, expect.anything());
    await userEvent.click(row("Components", /C1/));
    await waitFor(() => expect(search).toHaveBeenLastCalledWith({ q: "capacitor decoupling 100nF", limit: 10 }, expect.anything()));
    expect((await screen.findByText(/The best 1 of 12 entries/)).textContent).toContain("Open VIA Learn");
    search.mockResolvedValue(page([]));
    const field = screen.getByRole("searchbox", { name: "Search VIA Learn" });
    await userEvent.clear(field);
    await userEvent.type(field, "stackup{Enter}");
    expect(await screen.findByText(/Try other words, or fewer/)).toBeTruthy();
    expect(search).toHaveBeenLastCalledWith({ q: "stackup", limit: 10 }, expect.anything());
  });

  it("opens the finding that somebody comes for", async () => {
    navigation.search = new URLSearchParams("revision=r1&finding=f1");
    server.analysis = boardCheck([boardFinding({ objects: [{ kind: "component", id: R1, label: "R1" }] })]);
    await open(editing());
    expect((await screen.findByRole("article", { name: "Finding" })).textContent).toContain("Clearance violation");
    expect(value("Reference")).toBe("R1");
  });

  it("proposes nothing to people who can't edit the board", async () => {
    await open(editing({ projects: { get: vi.fn().mockResolvedValue(project({ my_role: "viewer" })) } }));
    expect(screen.getByRole("button", { name: /^Propose improvements\. You can view this project/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "Optimize" }));
    expect(screen.getByText(/Improvements are proposed for a board that you can edit/)).toBeTruthy();
  });

  it("shows viewers what the revision's own analysis found", async () => {
    server.analysis = boardCheck([boardFinding({ id: "s1", stored_id: "s1" })]);
    await open(editing({ projects: { get: vi.fn().mockResolvedValue(project({ my_role: "viewer" })) } }));
    expect(screen.getByRole("button", { name: /^Check the board\. Only people who can edit/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("tab", { name: "Checks" }));
    await userEvent.click(within(await screen.findByRole("list", { name: "Findings" })).getByRole("button"));
    expect(screen.getByRole("article", { name: "Finding" }).textContent).toContain("Copper this close can short.");
    expect(screen.queryByLabelText("Review note")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  });

  it("points to unsaved edits of another revision", async () => {
    const discard = vi.fn().mockResolvedValue(undefined);
    const get = vi.fn().mockResolvedValue({ version: null, cursor: 0, transactions: [], save: null, others: [{ revision_id: "r0", revision_number: 7, edits: 3, updated_at: "2026-12-22T10:00:00Z" }] });
    await open(editing({ drafts: { ...server.drafts, get, discard } }));
    const notice = screen.getByText("You have 3 unsaved edits to r7.").closest("[role=status]") as HTMLElement;
    expect(within(notice).getByRole("link", { name: "Open r7" }).getAttribute("href")).toBe("/projects/p1/designs/d1/studio?revision=r0");
    await userEvent.click(within(notice).getByRole("button", { name: "Discard them" }));
    await waitFor(() => expect(screen.queryByText(/unsaved edits to r7/)).toBeNull());
    expect(discard).toHaveBeenCalledWith("d1", "r0");
  });

  it("brings unsaved edits of another revision to this one, and says what doesn't fit", async () => {
    const edit = (name: string, id: string, after: object) => ({ kind: "edit_component", target: { kind: "component", id: `a1f0b6a4-0000-4000-8000-0000000000${id}`, label: name }, after });
    const track = { target: { kind: "track", id: "t", label: "GND" }, reason: "It isn't in this revision any more." };
    const bringOver = vi.fn().mockResolvedValue({
      changes: [edit("R1", "01", { value: "4k7" })], refused: [{ ...track, target: { ...track.target, id: "t2" } }, track],
      notes: [{ target: { kind: "component", id: "x", label: "R1" }, reason: "Value changed in this revision too, and your edit replaces that." }],
    });
    const old = { version: "v1", cursor: 1, transactions: [{ label: "Value", changes: [edit("R1", "01", { value: "4k7" })], created_at: "2026-12-22T10:00:00Z" }], save: null, others: [], kicad: true };
    const get = async (_: string, id: string) => (id === "r0" ? old : { ...(await server.drafts.get()), others: [{ revision_id: "r0", revision_number: 7, edits: 1, updated_at: "2026-12-22T10:00:00Z" }] });
    await open(editing({ drafts: { ...server.drafts, get, bringOver } }));
    await userEvent.click(screen.getByRole("button", { name: "Bring it to r1" }));
    const result = await screen.findByRole("alert");
    expect(result.textContent).toContain("Your edits to r7 are on this board now, as one step, except for these:Track GND (2): It isn't in this revision any more.Worth a second look:R1: Value changed in this revision too, and your edit replaces that.");
    expect([field("Value").value, names("Components").length]).toEqual(["4k7", 4]);
    expect(screen.getByText("2 edits to r7 don't fit this board.").parentElement!.textContent).toMatch(/Open r7Discard them$/); // bringing them again wouldn't help
    await userEvent.click(within(result).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/on this board now/)).toBeNull();
  });

  it("only shows the board to people who can't edit it, and says why", async () => {
    const drafts = { get: vi.fn() };
    const viewer = renderWith(<Studio />, editing({ projects: { get: vi.fn().mockResolvedValue(project({ my_role: "viewer" })) }, drafts }));
    await screen.findByRole("application");
    expect(screen.getByRole("button", { name: "View only. You can view this project, but not edit it." })).toBeTruthy();
    await userEvent.click(row("Components", /R1/));
    expect([value("X"), value("Locked"), properties().queryAllByRole("textbox").length]).toEqual(["110.000 mm", "No", 0]);
    expect(screen.queryByRole("button", { name: /^Save/ })).toBeNull();
    press("V", { shiftKey: true });
    const version = within(screen.getByRole("article", { name: "Version r1" }));
    expect([version.queryByRole("textbox"), version.queryByRole("button")]).toEqual([null, null]);
    expect(version.getByRole("link", { name: "Download" })).toBeTruthy();
    expect(button("Rotate").getAttribute("aria-disabled")).toBe("true");
    for (const key of ["r", "m", "Delete", "ArrowLeft"]) press(key);
    expect([value("Rotation"), value("X"), names("Components").length]).toEqual(["0°", "110.000 mm", 4]);
    expect(drafts.get).not.toHaveBeenCalled(); // VIA wouldn't give it, and it would be empty
    viewer.unmount();
    navigation.search = new URLSearchParams("revision=r0");
    const now = revision({ id: "r2", revision_number: 2 });
    await open(editing({ designs: { get: vi.fn().mockResolvedValue(design({ current_revision: now, revisions: [now, revision({ id: "r0" })] })), list: vi.fn().mockResolvedValue([]) } }));
    expect(screen.getByRole("button", { name: "View only. Only the current revision can be edited." })).toBeTruthy();
  });
});
