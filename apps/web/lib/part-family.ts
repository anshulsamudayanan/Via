export type PartFamily = "resistor" | "capacitor" | "diode" | "led" | "inductor" | "connector" | "ic" | "other";

export const FAMILY_LABEL: Record<PartFamily, string> = {
  resistor: "Resistor",
  capacitor: "Capacitor",
  diode: "Diode",
  led: "LED",
  inductor: "Inductor",
  connector: "Connector",
  ic: "Integrated circuit",
  other: "Other part",
};

/**
 * A part's family, read from its KiCad footprint ("Library:Name") only. It is a hint for an icon, not data
 * from the design, so anything that doesn't clearly match is "other".
 */
export function partFamily(footprint: string): PartFamily {
  const at = footprint.indexOf(":");
  const lib = (at < 0 ? "" : footprint.slice(0, at)).toLowerCase();
  const name = (at < 0 ? footprint : footprint.slice(at + 1)).toLowerCase();
  if (/^led|^led_/.test(name) || lib.includes("led")) return "led";
  if (lib.startsWith("resistor") || /^r_/.test(name)) return "resistor";
  if (lib.startsWith("capacitor") || /^(c_|cp_)/.test(name)) return "capacitor";
  if (lib.startsWith("diode") || /^d_/.test(name)) return "diode";
  if (lib.startsWith("inductor") || /^l_/.test(name)) return "inductor";
  if (lib.startsWith("connector") || /^(pinheader|pinsocket|usb_|jst_|molex|terminalblock)/.test(name)) return "connector";
  if (lib.startsWith("package_") || /^(soic|tssop|qfn|qfp|lqfp|bga|dip|sot-|to-)/.test(name)) return "ic";
  return "other";
}
