import { readFileSync } from "node:fs";

import { expect, test } from "@playwright/test";

import { chooseFile, createProject, EAGLE_BOARD, IPC_2581_BOARD, makeZip, REFERENCE_BOARD, register, uniqueEmail } from "./helpers";

const PROJECT = {
  board: { design_settings: { rules: { min_clearance: 0.15, min_track_width: 0.18 } } },
  net_settings: {
    classes: [
      { name: "Default", clearance: 0.2, track_width: 0.25 },
      { name: "Power", clearance: 0.3, track_width: 0.5 },
    ],
    netclass_patterns: [{ netclass: "Power", pattern: "VCC" }],
  },
};

test("a KiCad project .zip is imported with its design rules, and EAGLE and IPC-2581 boards to look at and check", async ({ page }) => {
  await register(page, "Project Importer", uniqueEmail("zip"));
  const projectUrl = await createProject(page, "Zip import");
  const archive = makeZip({
    "ref/ref.kicad_pcb": readFileSync(REFERENCE_BOARD),
    "ref/ref.kicad_pro": JSON.stringify(PROJECT),
  });
  await chooseFile(page, projectUrl, { name: "ref.zip", mimeType: "application/zip", buffer: archive });
  await expect(page.getByText("4 components", { exact: false })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("link", { name: "Open design" }).click();
  await page.waitForURL("**/designs/**");
  await expect(page.getByText("ref/ref.kicad_pcb")).toBeVisible();
  await expect(page.getByText("Project file · 2 net classes")).toBeVisible();
  await expect(page.getByRole("img", { name: /Board view of/ })).toBeVisible();

  // An archive without a board is refused with a clear reason.
  await chooseFile(page, projectUrl, { name: "empty.zip", mimeType: "application/zip", buffer: makeZip({ "notes.txt": "hi" }) });
  await expect(page.getByText("Couldn't upload empty.zip")).toBeVisible();
  await expect(page.getByText(/doesn't contain a \.kicad_pcb board/)).toBeVisible();

  // An EAGLE board is read, shown and checked. VIA says that it can't change it, and nothing in KiCad's name.
  await chooseFile(page, projectUrl, EAGLE_BOARD);
  await expect(page.getByText("8 components, 3 nets", { exact: false })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("link", { name: "Open design" }).click();
  await page.waitForURL("**/designs/**");
  await expect(page.getByText("EAGLE board 9.6.2")).toBeVisible();
  await expect(page.getByText("40 × 30 mm")).toBeVisible();
  await expect(page.getByText("VIA can show and check EAGLE boards, but can't write the format yet. Convert the board to KiCad to change it.")).toBeVisible();
  await expect(page.getByText("Checked with KiCad")).toBeHidden();
  await page.getByRole("link", { name: "Analysis", exact: true }).last().click();
  await page.getByRole("button", { name: "Run analysis" }).click();
  await expect(page.getByText(/\d+ checks ran, \d+ skipped/)).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Show checks" }).click();
  await expect(page.getByText("KiCad's design rule check needs a KiCad board.", { exact: false })).toBeVisible();
  await page.getByRole("link", { name: "Open in Studio" }).click();
  await expect(page.getByRole("button", { name: /^View only\. VIA can show and check EAGLE boards/ })).toBeVisible();
  await page.getByRole("list", { name: "Components" }).getByRole("button", { name: /R1/ }).click();
  const properties = page.getByRole("region", { name: "Properties" });
  await expect(properties.getByText("10k")).toBeVisible();
  await expect(properties.getByRole("textbox")).toHaveCount(0);

  // Converted to KiCad it can be edited. KiCad fills the zones, opens the result and counts the same as VIA.
  await page.getByRole("button", { name: "Convert to KiCad" }).click();
  await page.getByRole("dialog", { name: "Convert to KiCad" }).getByRole("button", { name: "Convert" }).click();
  await expect(page.getByText("Converted to KiCad as r2")).toBeVisible({ timeout: 90_000 });
  await expect(page.getByRole("button", { name: /^View only/ })).toBeHidden();
  await page.getByRole("button", { name: "What is different" }).click();
  const version = page.getByRole("article", { name: "Version r2" });
  await expect(version.getByText(/KiCad 9\.0\.6 filled the zones, with the rules of the original/)).toBeVisible();
  await expect(version.getByText(/KiCad 9\.0\.6 opens this file and counts the same/)).toBeVisible();
  await expect(version.getByText("r1: Converted to KiCad")).toBeVisible();
  await page.getByRole("list", { name: "Components" }).getByRole("button", { name: /R1/ }).click();
  await expect(properties.getByRole("textbox", { name: "Value" })).toHaveValue("10k");

  // So is an IPC-2581 board, which other tools export. A part on its back keeps its place and its layer's own name.
  await chooseFile(page, projectUrl, IPC_2581_BOARD);
  await expect(page.getByText("4 components, 3 nets", { exact: false })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("link", { name: "Open design" }).click();
  await page.waitForURL("**/designs/**");
  await expect(page.getByText("IPC-2581 board C")).toBeVisible();
  await expect(page.getByText("60 × 40 mm")).toBeVisible();
  await expect(page.getByText("VIA can show and check IPC-2581 boards, but can't write the format yet. Convert the board to KiCad to change it.")).toBeVisible();
  await page.goto(`${page.url()}/studio`);
  await page.getByRole("list", { name: "Components" }).getByRole("button", { name: /U1/ }).click();
  await expect(properties.getByText("20.000 mm", { exact: true }).first()).toBeVisible();

  // From the design's page as well. This format has no rules, so nobody fills the zones with some.
  await page.goBack();
  await page.getByRole("button", { name: "Convert to KiCad" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Convert" }).click();
  await expect(page.getByRole("list", { name: "Different from the original" })).toContainText("The file has no design rules.", { timeout: 90_000 });
  await expect(page.getByText("From revision 1 (IPC-2581 board).")).toBeVisible();
  await expect(page.getByText(/opens this file and counts the same/)).toBeVisible();
});
