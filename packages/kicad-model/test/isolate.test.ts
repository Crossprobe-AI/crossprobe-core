/**
 * Isolated groups (spec.groups[].isolate): the group's parts on a tongue of board in a corner, an
 * L-shaped slot round it from edge to edge with one bridge, and what the spec check says.
 */
import { describe, expect, it } from "vitest";
import { checkDesignSpec, isolateGroups, rectangleOutline, type DesignLibraries, type DesignSpec } from "../src/index.js";

// Footprints with a courtyard and pads: a 3 x 3 mm sensor with four pads, a 0402-sized capacitor.
const fp = (name: string, w: number, h: number, pads: Array<[string, number, number]>) =>
  `(footprint "${name}" (layer "F.Cu")
  (fp_rect (start ${-w / 2} ${-h / 2}) (end ${w / 2} ${h / 2}) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))
${pads.map(([n, x, y]) => `  (pad "${n}" smd rect (at ${x} ${y}) (size 0.5 0.5) (layers "F.Cu" "F.Paste" "F.Mask"))`).join("\n")}
)`;
const FOOTPRINTS: Record<string, string> = {
  "T:Sensor": fp("Sensor", 3.6, 3.6, [["1", -1, -1], ["2", 1, -1], ["3", 1, 1], ["4", -1, 1]]),
  "T:C": fp("C", 2, 1, [["1", -0.5, 0], ["2", 0.5, 0]]),
  "T:MCU": fp("MCU", 8, 8, [["1", -3, -3], ["2", -3, 3], ["3", 3, -3], ["4", 3, 3]]),
};
const spec = (isolate: object, more: object = {}): DesignSpec =>
  ({
    name: "iso",
    board: { width: 40, height: 30 },
    groups: { Sensor: { isolate } },
    parts: [
      { ref: "U2", symbol: "S:Sensor", value: "SHT40", footprint: "T:Sensor", pins: { "1": "SDA", "2": "SCL", "3": "+3V3", "4": "GND" }, group: "Sensor" },
      { ref: "C9", symbol: "Device:C", value: "100n", footprint: "T:C", pins: { "1": "+3V3", "2": "GND" }, group: "Sensor" },
      { ref: "U1", symbol: "S:MCU", value: "MCU", footprint: "T:MCU", pins: { "1": "SDA", "2": "SCL", "3": "+3V3", "4": "GND" } },
    ],
    ...more,
  }) as unknown as DesignSpec;
const inside = (p: { x: number; y: number }, r: { x: number; y: number; width: number; height: number }) => p.x >= r.x && p.y >= r.y && p.x <= r.x + r.width && p.y <= r.y + r.height;

describe("isolateGroups", () => {
  it("puts the group on a tongue in the corner, a slot round it from edge to edge, one bridge", () => {
    const out = isolateGroups(spec({ edge: "bottom" }), (id) => FOOTPRINTS[id]);
    expect(out.problems).toEqual([]);
    const iso = out.isolated[0]!;
    expect(iso).toMatchObject({ group: "Sensor", edge: "bottom", nets: ["+3V3", "GND", "SCL", "SDA"] });
    // In the bottom-left corner, small.
    expect(iso.tongue.x).toBe(0);
    expect(iso.tongue.y + iso.tongue.height).toBe(30);
    expect(iso.tongue.width * iso.tongue.height).toBeLessThan(120);
    // The parts are fixed on the tongue; the other part is not.
    for (const ref of ["U2", "C9"]) {
      const pl = out.spec.parts.find((p) => p.ref === ref)!.place!;
      expect(inside({ x: pl.x!, y: pl.y! }, iso.tongue), ref).toBe(true);
      expect(pl.rotate).toBeDefined();
    }
    expect(out.spec.parts.find((p) => p.ref === "U1")!.place).toBeUndefined();
    // Two slots, one along the tongue's top from the left edge, one up its right side from the bottom
    // edge; the bridge between them, at the corner of the L, 3 mm or more.
    expect(out.spec.board.cutouts).toEqual(iso.slots);
    const [along, up] = iso.slots;
    expect(along).toMatchObject({ x: 0, y: iso.tongue.y - 1, height: 1 });
    expect(up).toMatchObject({ x: iso.tongue.width, width: 1 });
    expect(up!.y + up!.height).toBe(30);
    expect(iso.bridge).toMatchObject({ x: along!.width, y: along!.y, height: 1 });
    expect(iso.bridge.x + iso.bridge.width).toBe(up!.x);
    expect(iso.bridge.width).toBeGreaterThanOrEqual(3);
    // The board stays in one piece, held by the bridge.
    expect(rectangleOutline(0, 0, 40, 30, { cutouts: out.spec.board.cutouts }).outer).toHaveLength(1);
  });

  it("each edge and end: the tongue in that corner", () => {
    const corner = (isolate: object) => isolateGroups(spec(isolate), (id) => FOOTPRINTS[id]).isolated[0]!.tongue;
    const t = corner({ edge: "top", align: "end" });
    expect([t.x + t.width, t.y]).toEqual([40, 0]);
    const l = corner({ edge: "left", align: "end" });
    expect([l.x, l.y + l.height]).toEqual([0, 30]);
    const r = corner({ edge: "right" });
    expect([r.x + r.width, r.y]).toEqual([40, 0]);
  });

  it("a wider bridge when asked; a problem when the board has no room", () => {
    expect(isolateGroups(spec({ edge: "bottom", bridge: 5 }), (id) => FOOTPRINTS[id]).isolated[0]!.bridge.width).toBe(5);
    const small = { ...spec({ edge: "bottom" }), board: { width: 8, height: 8 } } as DesignSpec;
    expect(isolateGroups(small, (id) => FOOTPRINTS[id]).problems.join("\n")).toMatch(/do not fit on a tongue of board at the bottom edge/);
  });

  it("leaves a spec without isolated groups as it is", () => {
    const s = { ...spec({ edge: "bottom" }), groups: {} } as DesignSpec;
    expect(isolateGroups(s, () => undefined)).toEqual({ spec: s, isolated: [], problems: [] });
  });
});

describe("groups[].isolate in the spec check", () => {
  const libs: DesignLibraries = { symbol: () => undefined, footprint: () => undefined };
  const says = (isolate: unknown, more: object = {}) => checkDesignSpec(spec(isolate as object, more), libs).filter((p) => p.includes("isolate")).join("\n");
  it("says what is wrong", () => {
    expect(says({ edge: "bottom" })).toBe("");
    expect(says({ edge: "middle" })).toMatch(/"edge" is the board edge the group's tongue is on/);
    expect(says({ edge: "bottom", align: "left" })).toMatch(/"align" is start/);
    expect(says({ edge: "bottom", bridge: 0.2 })).toMatch(/"bridge" is its width in mm, 1 to 30/);
    expect(says({ edge: "bottom", slot: 9 })).toMatch(/"slot" is its width in mm, 0.5 to 5/);
    expect(says("bottom")).toMatch(/is an object/);
    const fixed = { parts: [{ ref: "U2", symbol: "S:Sensor", value: "SHT40", footprint: "T:Sensor", pins: { "1": "GND" }, group: "Sensor", place: { x: 3, y: 3 } }] };
    expect(says({ edge: "bottom" }, fixed)).toMatch(/U2 has "place.x", but an isolated group's parts are placed on its tongue/);
    const two = { groups: { Sensor: { isolate: { edge: "bottom" } }, Other: { isolate: { edge: "bottom" } } }, parts: [...spec({}).parts, { ref: "R1", symbol: "Device:R", value: "1k", pins: {}, group: "Other" }] };
    expect(says({}, two)).toMatch(/group "Sensor" is isolated in the same corner/);
  });
});
