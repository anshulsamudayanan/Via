import type { FindingListItem, FindingListPage, RunListItem } from "@via/types";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { mockClient, navigation, page, renderWith, router } from "@/test/helpers";

vi.mock("@/components/viewer/board-viewer", () => ({ BoardViewer: ({ designName }: { designName: string }) => <div>Board view: {designName}</div> }));

import { AnalysisBrowser } from "./analysis-browser";

const finding = (o: Partial<FindingListItem> = {}): FindingListItem => ({
  id: "f1", run_id: "run1", design: { id: "d1", name: "Motor board" }, project: { id: "p1", name: "Motor Controller" },
  revision_id: "r2", revision_number: 2, check_id: "board_outline", rule: "outline_open", category: "manufacturing",
  severity: "high", source: "via_deterministic", verification: "verified", title: "Board outline is open", status: "open",
  components: [], nets: [], created_at: "2026-11-25T10:00:00Z", ...o,
});
const findingsPage = (items: FindingListItem[], o: Partial<FindingListPage> = {}): FindingListPage => ({
  ...page(items), by_severity: { high: 1, low: 4 }, designs_analysed: 3, ...o,
});

beforeEach(() => {
  navigation.pathname = "/analysis";
  navigation.search = new URLSearchParams();
  router.replace.mockReset();
});

describe("AnalysisBrowser", () => {
  const detail = {
    ...finding(), confidence: 1, description: "The outline has a gap.", explanation: "", suggested_resolution: "Close the outline.",
    evidence: [{ kind: "measurement", label: "Gap", value: "0.4 mm", numeric_value: 0.4, unit: "mm", expected: "closed" }], history: [],
    region: { bbox: { min_x: 1, min_y: 2, max_x: 3, max_y: 4 }, points: [], layers: ["Edge.Cuts"] }, check_version: "1", fingerprint: "x",
    status_reason: null, status_changed_at: null, inherited: false, run_id: "run1", project_id: "p1", design_id: "d1", objects: [],
  };

  it("shows open findings across designs with severity totals, and opens one in a sheet with its evidence and a link to its design", async () => {
    const browseFindings = vi.fn().mockResolvedValue(findingsPage([finding(), finding({ id: "f2", severity: "low", rule: "copper_pad_no_net", title: "Pad without net", components: ["R1"] })]));
    const getFinding = vi.fn().mockResolvedValue(detail);
    renderWith(<AnalysisBrowser />, mockClient({ analysis: { browseFindings, finding: getFinding }, projects: { list: vi.fn().mockResolvedValue(page([])) } }));

    const list = await screen.findByRole("list", { name: "Findings, grouped by rule" });
    expect(within(list).getByText("R1")).toBeTruthy();
    expect(screen.getByText("latest analysis of 3 designs")).toBeTruthy();
    const high = within(screen.getByRole("group", { name: "Filter by severity" })).getByRole("button", { name: /high/i });
    expect(high.textContent).toContain("1");
    expect(browseFindings).toHaveBeenCalledWith(expect.objectContaining({ status: "open", offset: 0 }), expect.anything());

    await userEvent.click(within(list).getByRole("button", { name: /Board outline is open/ }));
    const sheet = await screen.findByRole("dialog");
    expect(await within(sheet).findByText("0.4 mm")).toBeTruthy();
    expect(within(sheet).getByText("Close the outline.")).toBeTruthy();
    expect(within(sheet).getByText(/Edge\.Cuts/)).toBeTruthy();
    expect(within(sheet).getByText("Board view: Motor board")).toBeTruthy();
    expect(within(sheet).getByRole("link", { name: "Open in design" }).getAttribute("href")).toBe("/projects/p1/designs/d1?tab=analysis&revision=r2&finding=f1");

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(high);
    expect(router.replace).toHaveBeenLastCalledWith("/analysis?severity=high", { scroll: false });
  });

  it("groups findings of one rule into a single expandable row with a count", async () => {
    const browseFindings = vi.fn().mockResolvedValue(findingsPage([
      finding({ id: "a", rule: "hole_clearance", title: "Hole clearance violation", components: ["J1"] }),
      finding({ id: "b", rule: "hole_clearance", title: "Hole clearance violation", components: ["R1"], design: { id: "d2", name: "Other board" } }),
      finding({ id: "c", rule: "outline_open", title: "Board outline is open" }),
    ]));
    renderWith(<AnalysisBrowser />, mockClient({ analysis: { browseFindings }, projects: { list: vi.fn().mockResolvedValue(page([])) } }));
    const group = await screen.findByRole("button", { name: /Hole clearance violation/ });
    expect(group.textContent).toContain("×2");
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getAllByRole("button", { name: /Hole clearance violation/ })).toHaveLength(1);
    await userEvent.click(group);
    expect(group.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getAllByRole("button", { name: /Hole clearance violation/ })).toHaveLength(3);
  });

  it("moves with j and k and opens the highlighted finding with Enter", async () => {
    const browseFindings = vi.fn().mockResolvedValue(findingsPage([finding({ id: "a", title: "First" }), finding({ id: "b", rule: "other", title: "Second" })]));
    const getFinding = vi.fn().mockResolvedValue({ ...detail, id: "b", title: "Second" });
    renderWith(<AnalysisBrowser />, mockClient({ analysis: { browseFindings, finding: getFinding }, projects: { list: vi.fn().mockResolvedValue(page([])) } }));
    await screen.findByRole("button", { name: /First/ });
    const user = userEvent.setup();
    await user.keyboard("jj");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(getFinding).toHaveBeenCalledWith("b", expect.anything()));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("says so when nothing has been analysed yet", async () => {
    const browseFindings = vi.fn().mockResolvedValue(findingsPage([], { by_severity: {}, designs_analysed: 0 }));
    renderWith(<AnalysisBrowser />, mockClient({ analysis: { browseFindings }, projects: { list: vi.fn().mockResolvedValue(page([])) } }));
    expect(await screen.findByText("No analyses yet")).toBeTruthy();
  });

  it("lists runs with status, severities and failures", async () => {
    navigation.search = new URLSearchParams("view=runs&status=failed");
    const run = (o: Partial<RunListItem>): RunListItem => ({
      id: "run1", status: "succeeded", design: { id: "d1", name: "Motor board" }, project: { id: "p1", name: "Motor Controller" },
      project_archived: false, revision_id: "r2", revision_number: 2, finding_count: 5, by_severity: { high: 1, low: 4 }, error_code: null,
      triggered_by: { id: "u1", display_name: "Ada Lovelace" }, created_at: "2026-11-25T10:00:00Z", finished_at: "2026-11-25T10:01:00Z", ...o,
    });
    const browseRuns = vi.fn().mockResolvedValue(page([run({}), run({ id: "run2", status: "failed", finding_count: null, by_severity: {}, error_code: "worker_lost" })]));
    renderWith(<AnalysisBrowser />, mockClient({ analysis: { browseRuns }, projects: { list: vi.fn().mockResolvedValue(page([])) } }));
    const list = await screen.findByRole("list", { name: "Analysis runs" });
    expect(within(list).getByText("1 high")).toBeTruthy();
    expect(within(list).getByText("worker_lost")).toBeTruthy();
    expect(within(list).getAllByRole("link", { name: /Motor board/ })[0]!.getAttribute("href")).toBe("/projects/p1/designs/d1?tab=analysis&revision=r2");
    await waitFor(() => expect(browseRuns).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }), expect.anything()));
  });
});
