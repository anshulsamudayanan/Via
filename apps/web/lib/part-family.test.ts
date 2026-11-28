import { describe, expect, it } from "vitest";

import { partFamily } from "./part-family";

describe("partFamily", () => {
  it.each([
    ["Resistor_SMD:R_0603_1608Metric", "resistor"],
    ["Capacitor_SMD:C_0805_2012Metric", "capacitor"],
    ["Diode_SMD:D_SOD-123", "diode"],
    ["LED_SMD:LED_0603_1608Metric", "led"],
    ["Inductor_SMD:L_1210", "inductor"],
    ["Connector_USB:USB_C_Receptacle", "connector"],
    ["Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical", "connector"],
    ["Package_SO:SOIC-8_3.9x4.9mm_P1.27mm", "ic"],
    ["MountingHole:MountingHole_3.2mm_M3", "other"],
    ["Custom", "other"],
  ])("reads %s as %s", (footprint, family) => expect(partFamily(footprint)).toBe(family));
});
