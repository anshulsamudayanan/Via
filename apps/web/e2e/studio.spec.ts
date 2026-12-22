import fs from "node:fs";

import { expect, test } from "@playwright/test";

import { chooseFile, createProject, REFERENCE_BOARD, register, uniqueEmail } from "./helpers";

/**
 * VIA Studio on a real parsed board, in a real browser: the canvas, picking, box selection, nets and the object
 * menu, then editing, from dragging a part to the KiCad file of the next revision. Positions come from the board
 * file (R1 at 110, 110; the board is 50 x 30 mm). isolation.spec.ts checks that other people can't open it.
 */
test("studio opens a parsed board, selects and edits objects, and saves the next revision", async ({ page }) => {
  await register(page, "Studio Engineer", uniqueEmail("studio"));
  const projectUrl = await createProject(page, "Studio e2e");
  await chooseFile(page, projectUrl, REFERENCE_BOARD);
  await page.getByRole("link", { name: "Open design" }).click();
  await page.getByRole("link", { name: "Open in Studio" }).click();
  await page.waitForURL("**/studio");

  const canvas = page.getByRole("application");
  const properties = page.getByRole("region", { name: "Properties" });
  const field = (label: string) => properties.getByLabel(label, { exact: true });
  await expect(properties).toContainText("50.00 × 30.00 mm");
  await expect(page.getByRole("list", { name: "Components" }).getByRole("listitem")).toHaveCount(4);

  // The canvas really has the board on it: many colours, not one background.
  const colours = await canvas.locator("canvas").first().evaluate((c: HTMLCanvasElement) => {
    const { data } = c.getContext("2d")!.getImageData(0, 0, c.width, c.height);
    const seen = new Set<number>();
    for (let i = 0; i < data.length; i += 4) seen.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!);
    return seen.size;
  });
  expect(colours).toBeGreaterThan(20);

  // Find R1 from the list, then point at it: the readout and the object under the pointer agree with the file.
  await page.getByRole("list", { name: "Components" }).getByRole("button", { name: /R1/ }).click();
  await expect(field("X")).toHaveValue("110");
  const box = (await canvas.boundingBox())!;
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(centre.x, centre.y);
  const status = page.getByRole("region", { name: "Status" });
  await expect(status).toContainText("110.000");
  await expect(status).toContainText("R1");

  // Fit, then drag a box over the whole board from left to right.
  await page.keyboard.press("f");
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 20, box.y + box.height - 20, { steps: 5 });
  await page.mouse.up();
  await expect(properties.getByRole("heading", { level: 2 })).toHaveText("19 objects"); // 4 parts, 8 tracks, 1 via, 1 zone, 5 drawings
  await page.keyboard.press("Escape");
  await expect(properties.getByRole("heading", { level: 2 })).toHaveText("Board");

  // Trace a net, then use the object menu on R1.
  await page.getByRole("tab", { name: "Nets" }).click();
  await page.getByRole("list", { name: "Nets" }).getByRole("button", { name: /SIG/ }).click();
  await expect(properties).toContainText("14.920 mm"); // 7.175 + 2√2 + π + 1.775
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Components" }).click();
  await page.getByRole("list", { name: "Components" }).getByRole("button", { name: /R1/ }).click();
  await page.mouse.click(centre.x, centre.y, { button: "right" });
  await page.getByRole("menuitem", { name: "Fit board" }).click();
  await expect(page.getByTitle("Zoom, relative to the whole board")).toHaveText("100%");

  // Drag R1, and turn it on the way. It lands where the status bar says.
  await page.keyboard.press("z");
  for (let i = 0; i < 4; i++) await page.keyboard.press("-");
  await page.mouse.move(centre.x, centre.y);
  await page.mouse.down();
  await page.mouse.move(centre.x + 150, centre.y + 90, { steps: 5 });
  await page.keyboard.press("r");
  await expect(status).toContainText("Rotation 90°");
  const [dx, dy] = /By ([+-][\d.]+), ([+-][\d.]+)/.exec(await status.innerText())!.slice(1).map(Number) as [number, number];
  expect([dx > 0, dy > 0, dx % 0.5, dy % 0.5]).toEqual([true, true, 0, 0]);
  await page.mouse.up();
  await expect(field("X")).toHaveValue(String(110 + dx));
  await expect(field("Y")).toHaveValue(String(110 + dy));
  await expect(field("Rotation")).toHaveValue("90");

  // Change its value, undo and redo that, and place one more of its footprint.
  await field("Value").fill("4k7");
  await field("Value").press("Enter");
  await page.keyboard.press("Control+z");
  await expect(field("Value")).toHaveValue("10k");
  await page.keyboard.press("Control+y");
  await expect(field("Value")).toHaveValue("4k7");
  await page.getByRole("tab", { name: "Footprints" }).click();
  await page.getByRole("button", { name: "Place R_0603_1608Metric" }).click();
  await page.keyboard.press("Enter");
  await expect(field("Reference")).toHaveValue("R2");

  // The edits are on the server before they are saved.
  await expect(status).toContainText("Edits kept on VIA");
  await page.reload();
  await page.getByRole("button", { name: "Save 3 unsaved edits" }).click();
  await expect(page.getByText("Saved as r2")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();

  // The new revision's file has them, and everything else as it was.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download board file" }).click()]);
  const [before, after] = [REFERENCE_BOARD, await download.path()].map((f) => fs.readFileSync(f, "utf8")) as [string, string];
  expect(after).toContain(`(at ${110 + dx} ${110 + dy} 90)`);
  expect(after).toContain('"4k7"');
  expect(after.split('(footprint "Resistor_SMD:R_0603_1608Metric"')).toHaveLength(3);
  // The other three footprints, the drawings, the via and tracks away from R1, and the zone, character for character.
  for (const [from, to] of [['(footprint "Capacitor_SMD', "(gr_line"], ["(gr_line", "(segment"], ["(via (at", undefined]] as const) {
    const same = before.slice(before.indexOf(from), to && before.indexOf(to)).trim();
    expect(same.length).toBeGreaterThan(500);
    expect(after.includes(same), `${from} … is unchanged`).toBe(true);
  }
  await page.getByRole("link", { name: "Back to the design" }).click();
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  await expect(page.getByText("Studio: 1 part edited, 2 tracks edited, 1 part added")).toBeVisible();
});
