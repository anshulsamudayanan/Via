/**
 * What is different between two boards, each as it is on the screen: a revision as VIA reads its file, with the unsaved
 * edits to it if there are any.
 *
 * An object is the same one on both when it has the same id. Files from before KiCad 6 don't name everything, and a
 * board can come back from another tool with new names. What is left over then is the same one when everything about it
 * is, and a part also when it is the only one with its reference on either board. The rest was added or removed.
 *
 * Not compared are design rules, net classes and the copper that KiCad has filled zones with.
 */

import type { Footprint, PcbLayerDef, Point } from "@via/types";

import { type GraphicNow, ringArea, RULES, type TextFacts, type TextNow, type ZoneFacts, type ZoneNow } from "./board-objects";
import { angle, applyState, placementOf, round6 } from "./component-state";
import { exactLength, formatArea, formatLength, type Units } from "./grid";
import type { LiveBoard } from "./live-board";
import { exists, KIND, netObjects, type Scene } from "./scene";
import { byName, ISLANDS, listed, PADS, plural, RULE_LABELS, SHAPES, SIDES, SMOOTHING, words } from "./words";

export type How = "added" | "removed" | "changed";
/** A text with lengths in it, in the unit that somebody reads them in. */
export type Shown = (units: Units) => string;

/** One thing about an object, on either board. Null: there is no such thing there. */
export interface Fact {
  what: string;
  was: Shown | null;
  now: Shown | null;
}

export interface Difference {
  kind: "board" | "layer" | "part" | "copper" | "zone" | "drawings" | "text";
  how: How;
  /** The part's reference, the net of the tracks and vias, the layer of the drawings. */
  name: string;
  /** In a few words. */
  note: Shown;
  facts: readonly Fact[];
  /** Its objects, on the older board and on the newer one. */
  was: readonly number[];
  now: readonly number[];
}

// ------------------------------------------------------------------ what there is to say about an object

/** `key`: what it is compared by. */
interface Value {
  key: string;
  shown: Shown;
}
/** The first few say what it is, and are told of one that was added or removed. */
type Described = readonly (readonly [what: string, value: Value])[];
const MAIN = 5;

const text = (v: string | null | undefined): Value => ({ key: v ?? "", shown: () => v || "None" });
const flag = (v: boolean | undefined): Value => text(v ? "Yes" : "No");
const choice = <T extends string>(options: readonly (readonly [T, string])[], v: T | null): Value => text(options.find(([o]) => o === v)?.[1] ?? "Not set");
const degrees = (v: number): Value => text(`${angle(v)}°`);
/** Lengths that belong together: a position, a width and a height. */
const lengths = (mm: readonly number[], between = ", "): Value => ({ key: mm.map(round6).join(" "), shown: (u) => `${mm.map((v) => exactLength(v, u)).join(between)} ${u}` });
const length = (mm: number | null | undefined): Value => (typeof mm === "number" ? lengths([mm]) : text("Not set"));
const area = (mm2: number | null): Value => (mm2 === null ? text("Not known") : { key: mm2.toFixed(4), shown: (u) => formatArea(mm2, u) });
/** `live`: the board it is on, whose tool may count Y the other way. */
const point = ({ x, y }: Point, live: LiveBoard): Value => ({ ...lengths([x, y]), shown: lengths([x, live.yShown(y)]).shown });

/** Fields that say again what the part says itself. */
const TWICE = new Set(["Reference", "Value", "Footprint"]);

function part(c: Footprint, live: LiveBoard): Described {
  const { rotation, side } = placementOf(c);
  const nets = new Map<string, Set<string>>();
  for (const p of c.pads) nets.set(p.number, (nets.get(p.number) ?? new Set()).add(p.net ?? ""));
  return [
    ["Value", text(c.value)], ["Footprint", text(c.footprint)], ["Position", point(c.position, live)], ["Rotation", degrees(rotation)], ["Side", text(side === "top" ? "Front" : "Back")],
    ["Reference", text(c.reference)], ["Locked", flag(c.locked)], ["Attributes", text(c.attributes.map(words).sort().join(", "))],
    ...Object.entries(c.properties).filter(([name]) => !TWICE.has(name)).map(([name, v]) => [name, text(v)] as const),
    ...[...nets].map(([number, names]) => [number ? `Net of pad ${number}` : "Net of pads without a number", text([...names].sort().join(", "))] as const),
  ];
}

const zone = (z: ZoneNow & ZoneFacts, live: LiveBoard): Described => [
  ["Net", text(z.net)], ["Layers", text([...z.layers].sort().join(", "))],
  ["Outline", {
    key: [z.outline, ...z.holes].map((ring) => ring.map((p) => p.map(round6)).join(" ")).join("|"),
    shown: (u) => {
      const [x, y] = [z.outline.map((p) => p[0]), z.outline.map((p) => live.yShown(p[1]))];
      const corner = (of: (...values: number[]) => number) => `${exactLength(of(...x), u)}, ${exactLength(of(...y), u)}`;
      const size = formatArea(ringArea(z.outline) - z.holes.reduce((sum, h) => sum + ringArea(h), 0), u);
      return `${[plural(z.outline.length, "corner"), ...(z.holes.length ? [plural(z.holes.length, "cut-out")] : []), size].join(", ")}, from ${corner(Math.min)} to ${corner(Math.max)} ${u}`;
    },
  }],
  ["Name", text(z.name)], ["Priority", text(String(z.priority))], ["Clearance", length(z.clearance)], ["Min. width", length(z.min_thickness)],
  ["Pads", choice(PADS, z.pad_connection)], ["Gap at pads", length(z.thermal_gap)], ["Spoke width", length(z.thermal_bridge)],
  ["Islands", choice(ISLANDS, z.islands)], ["Small islands", area(z.island_area)], ["Smoothing", choice(SMOOTHING, z.smoothing)], ["Radius", length(z.smoothing_radius)],
  ["Keeps out", text(z.keepout && (listed(RULES.filter((r) => !z.keepout![r]).map((r) => RULE_LABELS[r])) || "Nothing"))], ["Locked", flag(z.locked)], ["Hatched", flag(z.hatched)],
];

const boardText = (t: TextNow & TextFacts, live: LiveBoard): Described => [
  ["Layer", text(t.layer)], ["Position", point(t, live)], ["Rotation", degrees(t.rotation)], ["Size", lengths([t.width, t.height], " × ")], ["Line width", length(t.thickness)],
  ["Text", text(t.text)], ["Style", text(([["Bold", t.bold], ["Italic", t.italic], ["Mirrored", t.mirrored]] as const).filter(([, on]) => on).map(([name]) => name).join(", ") || "Plain")],
  ["Across", choice(SIDES.align, t.align)], ["Upwards", choice(SIDES.valign, t.valign)], ["Font", text(t.font ?? (live.isKicad ? "KiCad's own" : null))], ["Locked", flag(t.locked)],
];

const layer = (l: PcbLayerDef): Described => [["Type", text(l.source_type && words(l.source_type))], ["Name", text(l.user_name)]];

function whole({ outline: { bounds: b, closed, area: inside }, stack, board: { info } }: LiveBoard): Described {
  const sheets = info.stackup?.layers.map((l) => [l.name, l.material, l.thickness === null ? null : `${l.thickness} mm`].filter(Boolean).join(" "));
  return [
    ["Size", b ? lengths([b.maxX - b.minX, b.maxY - b.minY], " × ") : text("No outline")], ["Area", area(inside)], ["Outline", text(!b ? "None" : closed ? "Closed" : "Open")],
    ["Copper layers", text(String(stack.length))], ["Thickness", length(info.constraints.board_thickness)],
    ["Stackup", { key: JSON.stringify(info.stackup ?? null), shown: () => sheets?.join(", ") || "None" }], ["Title", text(info.title)],
  ];
}

/** Layers without the copper ones, if it goes through all of those: a pad or via like that is on every one there is. */
function through(layers: readonly string[], { stack }: LiveBoard): readonly string[] {
  return stack.length > 1 && layers.includes(stack[0]!) && layers.includes(stack.at(-1)!) ? [...layers.filter((l) => !stack.includes(l)), "*.Cu"] : layers;
}

/** Everything about a track or via except its net. The ends of a track can be the other way round. */
function copperKey(live: LiveBoard, i: number): string {
  const { kind, geom, geomStart, layerSets, layers } = live.scene;
  if (kind[i] === KIND.via) {
    const { x, y, diameter, drill, locked } = live.via(i);
    return [...[x, y, diameter, drill].map(round6), ...through(layerSets[layers[i]!]!, live), locked].join(" ");
  }
  const { start, end, width, layer: on, locked } = live.track(i);
  const ends = [start, end].map(({ x, y }) => `${round6(x)} ${round6(y)}`).sort();
  const [a, z] = [geomStart[i]!, geomStart[i + 1]!];
  const bend = z - a > 5 ? [...geom.subarray(a + 1 + 2 * ((z - a - 1) >> 2), a + 3 + 2 * ((z - a - 1) >> 2))].map((v) => v.toFixed(4)) : []; // an arc's middle
  return [...ends, ...bend, round6(width), on, locked].join(" ");
}

const drawingKey = ({ shape, points, width, layer: on, filled, net, locked }: GraphicNow): string => [shape, ...points.flat().map(round6), round6(width), on, filled, net, locked].join(" ");

// ------------------------------------------------------------------ which objects are the same ones

interface Pairs {
  both: (readonly [was: number, now: number])[];
  gone: number[];
  made: number[];
}

function objects(s: Scene, kind: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.count; i++) if (s.kind[i] === kind && exists(s, i)) out.push(i);
  return out;
}

type Key = (live: LiveBoard, i: number) => string;
const byId: Key = (live, i) => live.scene.ids[i]!;

/** Finds the objects of a kind that are on both boards: by their ids, and what is left over then by the other keys, one after the other. */
function pair(older: LiveBoard, newer: LiveBoard, kind: number, ...others: Key[]): Pairs {
  const both: Pairs["both"] = [];
  let [gone, made] = [objects(older.scene, kind), objects(newer.scene, kind)];
  for (const key of [byId, ...others]) {
    if (!gone.length || !made.length) break;
    const found = new Map<string, number[]>();
    for (const i of made) {
      const k = key(newer, i);
      const alike = found.get(k);
      if (alike) alike.push(i);
      else found.set(k, [i]);
    }
    gone = gone.filter((i) => {
      const now = found.get(key(older, i))?.pop();
      if (now !== undefined) both.push([i, now]);
      return now === undefined;
    });
    made = [...found.values()].flat();
  }
  return { both, gone, made };
}

// ------------------------------------------------------------------ rows

/** What two values read like. Something can be different that they don't say. */
export function said({ was, now }: Fact, units: Units): readonly [string, string] {
  const [a, b] = [was?.(units) ?? "None", now?.(units) ?? "None"];
  return [a, a === b ? `${b}, but different in detail` : b];
}

function differ(was: Described | null, now: Described | null): Fact[] {
  if (!was || !now) return (was ?? now ?? []).slice(0, MAIN).map(([what, { shown }]) => ({ what, was: was && shown, now: now && shown }));
  const [before, after] = [new Map(was), new Map(now)];
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((what) => {
    const [a, b] = [before.get(what), after.get(what)];
    return (a?.key ?? "") === (b?.key ?? "") ? [] : [{ what, was: a?.shown ?? null, now: b?.shown ?? null }];
  });
}

const MAX_NAMED = 4;

function inShort(how: How, facts: readonly Fact[]): Shown {
  if (how !== "changed") return (u) => facts.slice(0, 3).map((f) => (f.now ?? f.was)!(u)).filter((t) => t !== "None").join(", ");
  const [first] = facts;
  if (facts.length === 1) return (u) => `${first!.what}: ${said(first!, u).join(" → ")}`;
  const names = facts.map((f) => f.what);
  return () => listed(names.length > MAX_NAMED ? [...names.slice(0, MAX_NAMED - 1), `${names.length - MAX_NAMED + 1} more`] : names);
}

/** A row for something that stands by itself. None when there is no difference. */
function row(kind: Difference["kind"], name: string, facts: Fact[], was: readonly number[] | null, now: readonly number[] | null): Difference[] {
  if (was && now && !facts.length) return [];
  const how = !was ? "added" : !now ? "removed" : "changed";
  return [{ kind, how, name, note: inShort(how, facts), facts, was: was ?? [], now: now ?? [] }];
}

/** Rows for all objects of a kind that are described one by one. `more` finds what can only be told with both at hand. */
function rows(older: LiveBoard, newer: LiveBoard, kind: Difference["kind"], of: number, describe: (live: LiveBoard, i: number) => Described, more: (was: number, now: number) => Fact[] = () => [], ...others: Key[]): Difference[] {
  const { both, gone, made } = pair(older, newer, of, (live, i) => describe(live, i).map(([what, v]) => `${what}=${v.key}`).join("\n"), ...others);
  const name = (live: LiveBoard, i: number) => live.scene.labels[i] || "(unnamed)";
  return [
    ...both.flatMap(([i, k]) => row(kind, name(newer, k), [...differ(describe(older, i), describe(newer, k)), ...more(i, k)], [i], [k])),
    ...gone.flatMap((i) => row(kind, name(older, i), differ(describe(older, i), null), [i], null)),
    ...made.flatMap((k) => row(kind, name(newer, k), differ(null, describe(newer, k)), null, [k])),
  ].sort((a, b) => byName(a.name, b.name));
}

/** What names an object, and what is told by itself. */
const NAMES = new Set(["id", "uuid", "net"]);

/** Whether two pads or lines of a part are the same, up to what turning a part rounds off. */
function alike(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) < 1e-5;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return (a ?? null) === (b ?? null);
  const [p, q] = [a as Record<string, unknown>, b as Record<string, unknown>];
  for (const k in p) if (!NAMES.has(k) && !alike(p[k], q[k])) return false;
  for (const k in q) if (!(k in p) && !NAMES.has(k) && !alike(null, q[k])) return false;
  return true;
}

/** How many of them are different, whatever their order. */
function different(was: readonly unknown[], now: readonly unknown[]): number {
  const left = was.filter((a, k) => !(k in now) || !alike(a, now[k]));
  const rest = now.filter((b, k) => !(k in was) || !alike(was[k], b));
  return rest.filter((b) => {
    const k = left.findIndex((a) => alike(a, b));
    if (k >= 0) left.splice(k, 1);
    return k < 0;
  }).length;
}

/** What is different about the footprint itself, wherever the part is. */
function shapes(older: LiveBoard, a: Footprint, newer: LiveBoard, b: Footprint): Fact[] {
  const there = applyState(a, placementOf(b), older.flip);
  const pads = (c: Footprint, live: LiveBoard) => c.pads.map((p) => ({ ...p, layers: through(p.layers, live) }));
  return ([["Pads", pads(there, older), pads(b, newer)], ["Drawings", there.graphics, b.graphics]] as const).flatMap(([what, was, now]): Fact[] => {
    const other = different(was, now);
    if (!other && was.length === now.length) return [];
    return [{ what, was: () => String(was.length), now: () => (other ? `${now.length}, ${other} of them different` : String(now.length)) }];
  });
}

function parts(older: LiveBoard, newer: LiveBoard): Difference[] {
  const source = (live: LiveBoard, i: number) => live.part(i).source;
  const count = (live: LiveBoard) => live.components().reduce((n, c) => n.set(c.source.reference, (n.get(c.source.reference) ?? 0) + 1), new Map<string, number>());
  const [was, now] = [count(older), count(newer)];
  const byReference: Key = (live, i) => {
    const { reference } = source(live, i);
    return reference && was.get(reference) === 1 && now.get(reference) === 1 ? reference : `\0${live === older} ${i}`;
  };
  return rows(older, newer, "part", KIND.component, (live, i) => part(source(live, i), live), (i, k) => shapes(older, source(older, i), newer, source(newer, k)), byReference);
}

interface Group {
  /** How many of what were added, removed or changed. */
  counts: Record<How, Map<string, number>>;
  was: number[];
  now: number[];
}

/** Puts together what is different about many small objects. `of` says which of them belong together, `word` what one is called. */
function grouped(older: LiveBoard, newer: LiveBoard, kinds: readonly number[], key: Key, of: Key, word: Key): Map<string, Group> {
  const groups = new Map<string, Group>();
  const add = (how: How, live: LiveBoard, i: number): Group => {
    const [name, what] = [of(live, i), word(live, i)];
    let g = groups.get(name);
    if (!g) groups.set(name, (g = { counts: { added: new Map(), removed: new Map(), changed: new Map() }, was: [], now: [] }));
    g.counts[how].set(what, (g.counts[how].get(what) ?? 0) + 1);
    (live === older ? g.was : g.now).push(i);
    return g;
  };
  for (const kind of kinds) {
    const { both, gone, made } = pair(older, newer, kind, (live, i) => `${of(live, i)}\0${key(live, i)}`);
    for (const i of gone) add("removed", older, i);
    for (const k of made) add("added", newer, k);
    for (const [i, k] of both) {
      if (of(older, i) !== of(newer, k)) {
        add("removed", older, i);
        add("added", newer, k);
      } else if (key(older, i) !== key(newer, k)) add("changed", newer, k).was.push(i);
    }
  }
  return groups;
}

const counted = ({ counts }: Group): string =>
  (["added", "removed", "changed"] as const).flatMap((how) => (counts[how].size ? [`${listed([...counts[how]].map(([what, n]) => plural(n, what)))} ${how}`] : [])).join(", ");

const sorted = (groups: Map<string, Group>) => [...groups].sort(([a], [b]) => byName(a, b));

/** The tracks and vias of each net. */
function copper(older: LiveBoard, newer: LiveBoard): Difference[] {
  const net: Key = ({ scene: s }, i) => s.nets[s.net[i]!]?.name ?? "";
  const word: Key = ({ scene: s }, i) => (s.kind[i] === KIND.via ? "via" : "track");
  /** Of the whole net. */
  const all = (live: LiveBoard, name: string) => {
    const { scene: s } = live;
    const at = s.nets.findIndex((n) => n.name === name);
    const tracks = at < 0 ? [] : netObjects(s, at).filter((i) => s.kind[i] === KIND.track).map((i) => live.track(i));
    const { vias = 0, length: mm = 0 } = s.nets[at] ?? {};
    const widths = [...new Set(tracks.map((t) => round6(t.width)))].sort((a, b) => a - b);
    return {
      any: tracks.length + vias > 0,
      facts: [
        ["Tracks", text(String(tracks.length))], ["Vias", text(String(vias))], ["Length", { key: mm.toFixed(3), shown: (u: Units) => `${formatLength(mm, u)} ${u}` }],
        ["Widths", widths.length ? lengths(widths) : text("")], ["Layers", text([...new Set(tracks.map((t) => t.layer))].sort().join(", "))],
      ] as Described,
    };
  };
  return sorted(grouped(older, newer, [KIND.track, KIND.via], copperKey, net, word)).map(([name, g]) => {
    const [was, now] = [all(older, name), all(newer, name)];
    const how = !name || (was.any && now.any) ? "changed" : now.any ? "added" : "removed";
    return { kind: "copper", how, name: name || "No net", note: () => counted(g), facts: name ? differ(was.facts, now.facts) : [], was: g.was, now: g.now };
  });
}

/** The board's own drawings on each layer, its outline among them. */
function drawings(older: LiveBoard, newer: LiveBoard): Difference[] {
  const on: Key = (live, i) => live.graphic(i).layer;
  const count = (live: LiveBoard) => objects(live.scene, KIND.graphic).reduce((n, i) => n.set(on(live, i), (n.get(on(live, i)) ?? 0) + 1), new Map<string, number>());
  const [was, now] = [count(older), count(newer)];
  return sorted(grouped(older, newer, [KIND.graphic], (live, i) => drawingKey(live.graphic(i)), on, (live, i) => SHAPES[live.graphic(i).shape].toLowerCase())).map(([name, g]) => ({
    kind: "drawings", how: !was.has(name) ? "added" : !now.has(name) ? "removed" : "changed", name, note: () => counted(g),
    facts: differ([["Drawings", text(String(was.get(name) ?? 0))]], [["Drawings", text(String(now.get(name) ?? 0))]]), was: g.was, now: g.now,
  }));
}

function layers(older: LiveBoard, newer: LiveBoard): Difference[] {
  const [was, now] = [older, newer].map((live) => new Map(live.layers.map((l) => [l.name, layer(l)]))) as [Map<string, Described>, Map<string, Described>];
  return [...new Set([...was.keys(), ...now.keys()])].flatMap((name) => {
    const [a, b] = [was.get(name) ?? null, now.get(name) ?? null];
    return row("layer", name, differ(a, b), a && [], b && []);
  });
}

/** Everything that is different, the board as a whole first. */
export const compareBoards = (older: LiveBoard, newer: LiveBoard): Difference[] => [
  ...row("board", "Board", differ(whole(older), whole(newer)), [], []),
  ...layers(older, newer),
  ...parts(older, newer),
  ...copper(older, newer),
  ...rows(older, newer, "zone", KIND.zone, (live, i) => zone(live.zone(i), live)),
  ...drawings(older, newer),
  ...rows(older, newer, "text", KIND.text, (live, i) => boardText(live.text(i), live)),
];
