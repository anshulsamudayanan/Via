import { ApiError } from "@via/api-client";
import type { PCBDesign } from "@via/types";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import board from "@/test/fixtures/reference-board.json";
import { design, mockClient, navigation, project, renderWith, revision } from "@/test/helpers";

import { Studio } from "./studio";

const normalized = board as unknown as PCBDesign;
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
const value = (label: string) => properties().getAllByText(label)[0]!.nextElementSibling!.textContent;

// jsdom does no layout; give the canvas a size so there is a viewport.
const size = { clientWidth: 1000, clientHeight: 600 };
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
    expect(screen.getByRole("list", { name: "Messages" }).textContent).toContain("Text on the board isn't parsed");
  });

  it("shows a component's properties, and its pads' nets", async () => {
    await open();
    await userEvent.click(row("Components", /C1/));
    expect(value("Value")).toBe("100nF");
    expect([value("X"), value("Y"), value("Rotation"), value("Layer")]).toEqual(["120.000 mm", "115.000 mm", "90°", "B.Cu"]);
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

  it("fetches a track's properties when it is picked from the context menu", async () => {
    await open();
    const canvas = screen.getByRole("application");
    // 50 x 30 mm board fitted in 1000 x 600 with a 6% margin of each side: find the scale from the outline's own width.
    const scale = Math.min(880 / 50.05, 528 / 30.05);
    const [x, y] = [500 + (115 - 125) * scale, 300 + (110 - 115) * scale]; // on the SIG track (110.825,110)-(118,110)
    fireEvent.contextMenu(canvas, { clientX: x, clientY: y });
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toContain("Track on F.Cu, SIG");
    expect(await properties().findByText("Straight")).toBeTruthy();
    expect([value("Width"), value("Length"), value("Start")]).toEqual(["0.300 mm", "7.175 mm", "110.825, 110.000"]);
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
    const zoom = screen.getByRole("button", { name: "Zoom to selection" });
    expect([highlight, zoom].map((b) => b.getAttribute("aria-disabled"))).toEqual(["true", "true"]);
    await userEvent.click(row("Components", /R1/));
    expect([highlight, zoom].map((b) => b.getAttribute("aria-disabled"))).toEqual(["true", null]); // a part has no single net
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

  it("says which tools don't exist yet, and doesn't pretend to have results", async () => {
    await open();
    for (const name of ["Save", "Undo", "Redo", "Move", "Route", "Validate"]) {
      expect(screen.getByRole("button", { name: `${name} (not available yet)` }).getAttribute("aria-disabled")).toBe("true");
    }
    await userEvent.click(screen.getByRole("tab", { name: "Design rules" }));
    expect(screen.getByRole("link", { name: "Analysis" }).getAttribute("href")).toBe("/projects/p1/designs/d1?tab=analysis");
    await userEvent.click(screen.getByRole("tab", { name: "Connectivity" }));
    expect(screen.getByText(/doesn't check connections yet/)).toBeTruthy();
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
