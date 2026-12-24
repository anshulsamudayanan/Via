import fs from "node:fs";

import { expect, test } from "@playwright/test";

import { chooseFile, createProject, REFERENCE_BOARD, register, signIn } from "./helpers";

/**
 * VIA Studio on a real parsed board, in a real browser: the canvas, picking, box selection, nets and the object
 * menu, then editing, from dragging a part and routing a net to the KiCad file of the next revision. Positions come from the board
 * file (R1 at 110, 110; the board is 50 x 30 mm). isolation.spec.ts checks that other people can't open it.
 *
 * It runs in Chromium first, then in Firefox and WebKit, all with the account that the first one makes.
 */
test("studio opens a parsed board, selects and edits objects, and saves the next revision", async ({ page, browserName }) => {
  const email = `studio-${process.env.E2E_RUN}@example.com`;
  if (browserName === "chromium") await register(page, "Studio Engineer", email);
  else await signIn(page, email);
  const name = `Studio in ${browserName}`;
  const projectUrl = await createProject(page, name);
  // Through the list of projects: a click waits for the page to come to rest, which its glass once kept Firefox from.
  await page.goto("/projects");
  await page.getByRole("link", { name }).click();
  await page.waitForURL(projectUrl);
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

  // Find R1 from the keyboard, then point at it: the readout and the object under the pointer agree with the file.
  await page.keyboard.press("Control+f");
  await page.keyboard.type("r1");
  await page.keyboard.press("Enter");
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
  await expect(properties.getByRole("heading", { level: 2 })).toHaveText("20 objects"); // 4 parts, 8 tracks, 1 via, 1 zone, 5 drawings, 1 text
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

  // Route from J1.1 to the other side of the board, click by click and through a via.
  await page.getByRole("tab", { name: "Components" }).click();
  await page.getByRole("list", { name: "Components" }).getByRole("button", { name: /J1/ }).click();
  await properties.getByRole("list", { name: "Pads" }).getByRole("button", { name: /VCC/ }).click();
  await page.keyboard.press("z");
  for (let i = 0; i < 9; i++) await page.keyboard.press("-");
  /** Moves the pointer there, and says where that is on the board. */
  const pointAt = async (x: number, y: number) => {
    const before = await status.innerText();
    await page.mouse.move(centre.x + x, centre.y + y);
    await expect(status).not.toHaveText(before, { useInnerText: true });
    return /X\s*([\d.]+)\s*Y\s*([\d.]+)/.exec(await status.innerText())!.slice(1).map(Number) as [number, number];
  };
  await pointAt(0, 0);
  await expect(status).toContainText("J1.1");
  await page.keyboard.press("x");
  await expect(status).toContainText("Net VCC");
  await page.keyboard.press("w");
  await page.keyboard.type("0.3");
  await page.keyboard.press("Enter");
  await pointAt(60, 0);
  await page.mouse.click(centre.x + 60, centre.y);
  await page.keyboard.press("v");
  await expect(status).toContainText("F.Cu to B.Cu");
  const [viaX, viaY] = await pointAt(120, 40);
  await page.mouse.click(centre.x + 120, centre.y + 40);
  const [endX, endY] = await pointAt(120, 90);
  await page.mouse.click(centre.x + 120, centre.y + 90);
  await page.getByRole("button", { name: "Finish" }).click();
  await page.getByRole("tab", { name: /^History/ }).click();
  await expect(page.getByRole("tabpanel", { name: /^History/ })).toContainText("Route VCC");

  // A copper zone on the net, a frame and a text on the silkscreen.
  await page.keyboard.press("p");
  const options = (tool: string) => page.getByRole("toolbar", { name: `${tool} options` });
  await options("Zone").getByLabel("Layer").selectOption("F.Cu");
  await options("Zone").getByLabel("Net").selectOption("GND");
  const click = async (x: number, y: number) => {
    const at = await pointAt(x, y);
    await page.mouse.click(centre.x + x, centre.y + y);
    return at;
  };
  const zone = [await click(-200, -120), await click(-100, -120), await click(-100, -60)];
  await options("Zone").getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Draw", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Rectangle/ }).click();
  await options("Rectangle").getByLabel("Layer").selectOption("F.SilkS");
  const frame = [await click(-200, -30), await click(-120, 10)];
  await page.keyboard.press("i");
  await options("Text").getByLabel("Text", { exact: true }).fill("Rev B");
  await page.keyboard.press("Enter");
  const text = await click(-160, -10);
  await page.keyboard.press("Escape");
  await expect(field("Text")).toHaveValue("Rev B");
  await expect(status).toContainText(/Zones out of date/);

  // The board is checked with these edits, before they are saved. A finding leads to its place.
  await expect(status).toContainText("Edits kept on VIA");
  await page.keyboard.press("Shift+C");
  const checks = page.getByRole("tabpanel", { name: /^Checks/ });
  await expect(checks.getByText("r1 with 7 unsaved edits.")).toBeVisible({ timeout: 60_000 });
  const findings = checks.getByRole("list", { name: "Findings" });
  await findings.getByRole("button", { name: /Copper spacing|Clearance|short/i }).first().click();
  if (!(await checks.getByRole("article", { name: "Finding" }).isVisible())) await findings.locator("li:has([aria-expanded=true]) + li").getByRole("button").click();
  await expect(checks.getByRole("article", { name: "Finding" })).toContainText("What it is about");

  // VIA proposes where parts could go. It is on the board for a look, an edit once it is taken, and gone with one undo.
  await page.keyboard.press("Shift+O");
  const optimize = page.getByRole("tabpanel", { name: /^Optimize/ });
  for (const goal of ["Board area", "Manufacturability"]) await optimize.getByRole("checkbox", { name: goal }).uncheck();
  await optimize.getByRole("checkbox", { name: "Placement" }).check();
  await optimize.getByRole("button", { name: "Propose improvements" }).click();
  await optimize.getByRole("button", { name: /Move parts closer/ }).click({ timeout: 60_000 });
  const preview = page.getByRole("toolbar", { name: "Proposal on the board" });
  await expect(page.getByRole("button", { name: "Save 7 unsaved edits" })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("o");
  await expect(preview.getByRole("radio", { name: "Now" })).toBeChecked();
  await page.keyboard.press("o");
  await preview.getByRole("button", { name: /^Take/ }).click();
  await expect(page.getByRole("button", { name: "Save 8 unsaved edits" })).toBeVisible();
  await page.keyboard.press("Control+z");

  // The edits are on the server before they are saved.
  await expect(status).toContainText("Edits kept on VIA");
  await page.reload();
  await page.getByRole("button", { name: "Save 7 unsaved edits" }).click();
  await expect(page.getByText("Saved as r2")).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();

  // The new version gets a name. Beside the one before, the board shows what is different.
  await page.getByRole("button", { name: "Name this version" }).click();
  await page.getByRole("article", { name: "Version r2" }).getByLabel("Name").fill("Second pull-up");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^r2, Second pull-up/ })).toBeVisible();
  await page.getByRole("list", { name: "Versions" }).getByRole("button", { name: /r1/ }).click();
  await page.getByRole("button", { name: "Compare with r2" }).click();
  const differences = page.getByRole("list", { name: "Differences" });
  for (const what of [/Changed.*Part.*R1/, /Added.*Part.*R2/, /Changed.*Net.*VCC.*1 via/, /Added.*Zone.*GND/, /Added.*Text.*Rev B/]) await expect(differences.getByRole("button", { name: what })).toBeVisible();
  await differences.getByRole("button", { name: /Changed.*Part.*R1/ }).click();
  await expect(page.getByRole("article", { name: "Difference" }).getByRole("row", { name: /^Value/ }).getByRole("cell")).toHaveText(["10k", "4k7"]);
  await page.keyboard.press("o");
  await expect(page.getByRole("toolbar", { name: "Comparison" }).getByRole("radio", { name: "r1" })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("toolbar", { name: "Comparison" })).toBeHidden();

  // The new revision's file has them, and everything else as it was.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("link", { name: "Download board file" }).click()]);
  const [before, after] = [REFERENCE_BOARD, await download.path()].map((f) => fs.readFileSync(f, "utf8")) as [string, string];
  expect(after).toContain(`(at ${110 + dx} ${110 + dy} 90)`);
  expect(after).toContain('"4k7"');
  expect(after.split('(footprint "Resistor_SMD:R_0603_1608Metric"')).toHaveLength(3);
  // The route: on along y = 115 and then at 45 degrees to the via, and from there on the other side.
  const written = after.replace(/\s+/g, " ").replace(/ \)/g, ")");
  const turn = viaX - (viaY - 115);
  for (const piece of [
    `(segment (start 140 115) (end ${turn} 115) (width 0.3) (layer "F.Cu")`,
    `(segment (start ${turn} 115) (end ${viaX} ${viaY}) (width 0.3) (layer "F.Cu")`,
    `(via (at ${viaX} ${viaY}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")`,
    `(segment (start ${viaX} ${viaY}) (end ${endX} ${endY}) (width 0.3) (layer "B.Cu")`,
    `(polygon (pts ${zone.map(([x, y]) => `(xy ${x} ${y})`).join(" ")}))`,
    `(gr_rect (start ${frame[0]!.join(" ")}) (end ${frame[1]!.join(" ")})`,
    `(gr_text "Rev B" (at ${text.join(" ")}`,
  ]) expect(written.includes(piece), piece).toBe(true);
  // The other three footprints, the drawings, the via and tracks away from R1, and the zone, character for character.
  for (const [from, to] of [['(footprint "Capacitor_SMD', "(gr_line"], ["(gr_line", "(segment"], ["(via (at", "(zone"], ["(zone", undefined]] as const) {
    const same = before.slice(before.indexOf(from), to ? before.indexOf(to) : before.lastIndexOf(")")).trim();
    expect(same.length).toBeGreaterThan(400);
    expect(after.includes(same), `${from} … is unchanged`).toBe(true);
  }
  await page.getByRole("link", { name: "Back to the design" }).click();
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  await expect(page.getByText("Studio: 1 part edited, 2 tracks edited, 1 part added")).toBeVisible();
});
