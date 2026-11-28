import fs from "node:fs";

import { expect, test } from "@playwright/test";

import { REFERENCE_BOARD, register, uniqueEmail } from "./helpers";

const H = { "X-VIA-Request": "1" };

// One account for every sidebar page: registration is rate limited per IP (10/hour), and the
// whole e2e suite must stay under it.
test("sidebar pages: dashboard, designs, analysis and components", async ({ page }) => {
  test.setTimeout(300_000);
  await register(page, "Sidebar Tester", uniqueEmail("sidebar"));
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  // A new account gets a first step, not empty tables.
  await expect(page.getByRole("heading", { name: "Start with a board" })).toBeVisible();

  const created = await page.request.post("/api/v1/projects", { headers: { "X-VIA-Request": "1" }, data: { name: "Dash board project" } });
  expect(created.ok()).toBeTruthy();
  await page.reload();
  await expect(page.getByText(/1 active project · 0 PCB designs/)).toBeVisible();
  await expect(page.getByRole("list", { name: "Overview" }).getByText("Boards analysed")).toBeVisible();
  // Sidebar count beside Projects is the real number of active projects.
  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: /Projects/ })).toContainText("1");
  await expect(page.getByRole("table").getByRole("link", { name: "Dash board project" })).toBeVisible();
  await expect(page.getByRole("link", { name: /System status: |All systems operational|Degraded service/ }).first()).toBeVisible();

  // Dashboard dropzone: a wrong file is refused locally; a real board uploads and toasts a link.
  const picker = page.locator('input[type=file][aria-label="Choose a board file"]');
  await picker.setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") });
  await expect(page.getByText(/Unsupported file type/).first()).toBeVisible();
  await picker.setInputFiles(REFERENCE_BOARD);
  const toast = page.getByRole("status").filter({ hasText: "Board uploaded" });
  await expect(toast).toBeVisible({ timeout: 30_000 });
  await expect(toast.getByRole("link", { name: "Open design" })).toHaveAttribute("href", /\/projects\/[0-9a-f-]+\/designs\/[0-9a-f-]+$/);

  // Global search finds the project and opens it.
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search projects and pages" }).fill("Dash board");
  await expect(page.getByRole("option", { name: /Dash board project/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+$/);
  await page.goto("/dashboard");

  // Collapse persists across reloads.
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await page.reload();
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
  await page.getByRole("button", { name: "Expand sidebar" }).click();

  // Theme switch.
  const theme = await page.locator("html").getAttribute("data-theme");
  await page.getByRole("button", { name: /Switch to (light|dark) theme/ }).first().click();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", theme ?? "dark");

  // Mobile: a drawer, no horizontal scroll.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();
  await page.getByRole("dialog", { name: "Navigation" }).getByRole("link", { name: "Projects" }).click();
  await expect(page).toHaveURL(/\/projects$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);

  // ----- Designs: boards across projects, with filters.
  await page.setViewportSize({ width: 1280, height: 800 });
  const board = fs.readFileSync(REFERENCE_BOARD);
  for (const name of ["Alpha project", "Beta project"]) {
    const project = await (await page.request.post("/api/v1/projects", { headers: H, data: { name } })).json();
    const resp = await page.request.post("/api/v1/pcb/import", {
      headers: H,
      multipart: { project_id: project.id, file: { name: `${name.split(" ")[0]!.toLowerCase()}.kicad_pcb`, mimeType: "application/octet-stream", buffer: board } },
    });
    expect(resp.status()).toBe(202);
  }

  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Designs" }).click();
  await expect(page).toHaveURL(/\/designs$/);
  await expect(page.getByRole("heading", { name: "Designs" })).toBeVisible();
  // Cards are the default view; the table is the List view.
  const cards = page.getByRole("list", { name: "Designs" });
  await expect(cards.getByRole("link", { name: "alpha", exact: true })).toBeVisible();
  await expect(cards.getByRole("link", { name: "beta", exact: true })).toBeVisible();
  await page.getByRole("radio", { name: "List" }).click();
  const table = page.getByRole("table");
  await expect(table.getByRole("link", { name: "alpha", exact: true })).toBeVisible();
  await expect(table.getByRole("link", { name: "beta", exact: true })).toBeVisible();
  await expect(table.getByText("Imported").first()).toBeVisible({ timeout: 60_000 });

  await page.getByRole("searchbox", { name: "Search designs" }).fill("beta");
  await expect(page).toHaveURL(/q=beta/);
  await expect(table.getByRole("link", { name: "alpha", exact: true })).toHaveCount(0);
  await expect(table.getByRole("link", { name: "beta", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Failed" }).click();
  await expect(page.getByText("No matching designs")).toBeVisible();

  await page.goto("/designs");
  await table.getByRole("link", { name: "alpha", exact: true }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]+\/designs\/[0-9a-f-]+$/);

  // ----- Analysis and Components.
  const project = await (await page.request.post("/api/v1/projects", { headers: H, data: { name: "Cross project" } })).json();
  const imported = await (
    await page.request.post("/api/v1/pcb/import", {
      headers: H,
      multipart: { project_id: project.id, file: { name: "cross.kicad_pcb", mimeType: "application/octet-stream", buffer: fs.readFileSync(REFERENCE_BOARD) } },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/v1/revisions/${imported.revision.id}`)).json()).status, { timeout: 60_000 })
    .toBe("ready");
  const run = await (await page.request.post(`/api/v1/designs/${imported.design.id}/analysis-runs`, { headers: H, data: {} })).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/v1/analysis-runs/${run.id}`)).json()).status, { timeout: 120_000 })
    .toMatch(/succeeded|failed/);

  // Analysis: findings from the latest run, each linking to the finding in its design.
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Analysis" }).click();
  await expect(page.getByRole("heading", { name: "Analysis" })).toBeVisible();
  await expect(page.getByText("latest analysis of 1 design")).toBeVisible();
  const findings = page.getByRole("list", { name: "Findings, grouped by rule" });
  const first = findings.getByRole("button").first();
  await expect(first).toBeVisible();
  // A single finding opens in a sheet; a group of several expands first.
  if ((await first.getAttribute("aria-expanded")) !== null) await first.click();
  const row = (await first.getAttribute("aria-expanded")) !== null ? findings.getByRole("button").nth(1) : first;
  const title = (await row.locator("span.truncate").first().textContent())!;
  await row.click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await sheet.getByRole("link", { name: "Open in design" }).click();
  await expect(page).toHaveURL(/tab=analysis.*finding=/);
  await expect(page.getByLabel("Finding details").getByRole("heading", { name: title })).toBeVisible();

  await page.goto("/analysis?view=runs");
  await expect(page.getByRole("list", { name: "Analysis runs" }).getByRole("link", { name: /^cross r1/ })).toBeVisible();

  // Components: grouped parts, linking into the design's component list.
  await page.goto("/components");
  await expect(page.getByRole("heading", { name: "Components" })).toBeVisible();
  const parts = page.getByRole("table");
  await expect(parts.getByRole("link", { name: "cross" }).first()).toBeVisible();
  await page.getByRole("searchbox", { name: "Search components" }).fill("R1");
  await expect(page).toHaveURL(/q=R1/);
  await parts.getByRole("link", { name: "cross" }).first().click();
  await expect(page).toHaveURL(/tab=components&q=/);
});
