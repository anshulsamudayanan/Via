import { expect, test } from "@playwright/test";

import { chooseFile, createProject, REFERENCE_BOARD, register, uniqueEmail } from "./helpers";

/**
 * VIA Studio on a real parsed board, in a real browser: the canvas, picking, box selection, nets, the object
 * menu and access control. Positions come from the board file (R1 at 110, 110; the board is 50 x 30 mm).
 */
test("studio opens a parsed board, selects objects, traces a net and stays private", async ({ page, browser }) => {
  await register(page, "Studio Engineer", uniqueEmail("studio"));
  const projectUrl = await createProject(page, "Studio e2e");
  await chooseFile(page, projectUrl, REFERENCE_BOARD);
  await page.getByRole("link", { name: "Open design" }).click();
  await page.getByRole("link", { name: "Open in Studio" }).click();
  await page.waitForURL("**/studio");

  const canvas = page.getByRole("application");
  const properties = page.getByRole("region", { name: "Properties" });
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
  await expect(properties).toContainText("110.000 mm");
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

  // Editing doesn't exist yet, and says so.
  await expect(page.getByRole("button", { name: "Save (not available yet)" })).toBeVisible();

  // Someone else can't open it by its address.
  const other = await browser.newContext();
  const stranger = await other.newPage();
  await register(stranger, "Stranger", uniqueEmail("stranger"));
  await stranger.goto(page.url());
  await expect(stranger.getByText("Design not found")).toBeVisible();
  await other.close();
});
