/**
 * Signal chains (spec.chains): each part beside the one before it, its signal pads on a line from the
 * first part, a shunt part across that line; and what the spec check says.
 */
import { describe, expect, it } from "vitest";
import { chainItems, checkDesignSpec, expandRepeats, footprintPoint, placeParts, type DesignLibraries, type DesignSpec, type PlaceItem } from "../src/index.js";

// An edge SMA (J2), a pi network (C18 to ground, R13 in series, C17 to ground), a transceiver (U5) and,
// pulling the transceiver away, a microcontroller (U1) with its decoupling capacitor.
const two = (ref: string, a: string, b: string): PlaceItem => ({ reference: ref, extent: { x: -1, y: -0.5, w: 2, h: 1 }, pads: [{ x: -0.5, y: 0, net: a, number: "1", r: 0.35 }, { x: 0.5, y: 0, net: b, number: "2", r: 0.35 }] });
const ITEMS: PlaceItem[] = [
  { reference: "J2", extent: { x: -3, y: -3, w: 6, h: 6 }, edge: "left", opening: { x: 0, y: -1 }, pads: [{ x: 0, y: 0, net: "RF_A", number: "1", r: 0.5 }, { x: -2, y: 2, net: "GND", number: "2", r: 0.8 }, { x: 2, y: 2, net: "GND", number: "3", r: 0.8 }] },
  two("C18", "RF_A", "GND"),
  two("R13", "RF_A", "RF_B"),
  two("C17", "RF_B", "GND"),
  {
    reference: "U5",
    extent: { x: -2.5, y: -2.5, w: 5, h: 5 },
    pads: [
      { x: -2, y: 0, net: "RF_B", number: "1", r: 0.3 },
      { x: 0, y: 2, net: "GND", number: "2", r: 0.3 },
      { x: 2, y: 0, net: "VDD", number: "3", r: 0.3 },
      { x: 2, y: -1, net: "SCK", number: "4", r: 0.3 },
      { x: 2, y: 1, net: "MOSI", number: "5", r: 0.3 },
    ],
  },
  {
    reference: "U1",
    extent: { x: -4, y: -4, w: 8, h: 8 },
    pads: [
      { x: -3.5, y: -1, net: "SCK", number: "1", r: 0.3 },
      { x: -3.5, y: 1, net: "MOSI", number: "2", r: 0.3 },
      { x: 3.5, y: 0, net: "VDD", number: "3", r: 0.3 },
      { x: 0, y: 3.5, net: "GND", number: "4", r: 0.3 },
    ],
  },
  two("C1", "VDD", "GND"),
];
const AREA = { x: 0, y: 0, w: 60, h: 40 };
const CHAIN = ["J2", "C18", "R13", "C17", "U5"];

const padsOf = (items: PlaceItem[], placed: ReturnType<typeof placeParts>["placed"], ref: string) => {
  const it = items.find((i) => i.reference === ref)!, p = placed[ref]!;
  return it.pads.map((q) => ({ net: q.net, ...footprintPoint(q, p.at, p.rotate) }));
};

describe("chainItems", () => {
  it("each part sits beside the pad of the part before it on their signal net, not on ground", () => {
    const out = chainItems(ITEMS, [CHAIN], ["GND"]);
    const by = (r: string) => out.find((i) => i.reference === r)!;
    expect(by("J2").near).toBeUndefined();
    expect(by("C18").near).toBe("J2:1");
    expect(by("R13").near).toBe("C18:1");
    expect(by("C17").near).toBe("R13:2");
    expect(by("U5").near).toBe("C17:1");
    expect(by("R13").chain).toEqual({ start: "J2", end: "U5", after: "C18", in: "RF_A", out: "RF_B" });
    expect(by("C18").chain).toMatchObject({ in: "RF_A", out: "RF_A" });
    expect(by("U1").chain).toBeUndefined();
  });

  it("runs from the last part when only that one is on an edge", () => {
    const out = chainItems(ITEMS, [[...CHAIN].reverse()], ["GND"]);
    expect(out.find((i) => i.reference === "U5")!.chain).toMatchObject({ start: "J2", end: "U5", after: "C17" });
  });
});

describe("placeParts with a signal chain", () => {
  const items = chainItems(ITEMS, [CHAIN], ["GND"]);
  const { placed, unplaced } = placeParts(items, AREA, { weakNets: ["GND"], gap: 0.5 });

  it("places the chain in order, inwards from the connector, its signal pads on one line", () => {
    expect(unplaced).toEqual([]);
    const j = padsOf(items, placed, "J2").find((q) => q.net === "RF_A")!;
    const signal = (ref: string) => padsOf(items, placed, ref).filter((q) => q.net === "RF_A" || q.net === "RF_B");
    // In order along x, each part's signal pads not far off the connector's centre pin's line.
    let last = j.x;
    for (const ref of CHAIN.slice(1)) {
      const s = signal(ref);
      for (const q of s) expect(Math.abs(q.y - j.y), `${ref} off the line`).toBeLessThan(0.6);
      expect(Math.min(...s.map((q) => q.x)), `${ref} back past the part before it`).toBeGreaterThanOrEqual(last - 0.6);
      last = Math.max(...s.map((q) => q.x));
    }
    // A series part lies along the line, the way in before the way on.
    const r13 = padsOf(items, placed, "R13");
    expect(r13.find((q) => q.net === "RF_A")!.x).toBeLessThan(r13.find((q) => q.net === "RF_B")!.x);
    // Short: from the connector's pin to the transceiver's within a few mm.
    const u5 = padsOf(items, placed, "U5").find((q) => q.net === "RF_B")!;
    expect(u5.x - j.x).toBeLessThan(12);
  });

  it("turns a shunt part across the line: its ground pad off to one side", () => {
    for (const ref of ["C18", "C17"]) {
      const pads = padsOf(items, placed, ref);
      const sig = pads.find((q) => q.net !== "GND")!, gnd = pads.find((q) => q.net === "GND")!;
      expect(Math.abs(gnd.x - sig.x), ref).toBeLessThan(0.05);
      expect(Math.abs(gnd.y - sig.y), ref).toBeGreaterThan(0.9);
    }
  });
});

describe("spec.chains in the spec check", () => {
  const libs: DesignLibraries = { symbol: () => undefined, footprint: () => undefined };
  const spec = (chains: unknown, place?: object) =>
    ({
      name: "c",
      board: { width: 20, height: 20 },
      chains,
      parts: [
        { ref: "J1", symbol: "Connector:Conn_Coaxial", value: "SMA", pins: { "1": "RF", "2": "GND" } },
        { ref: "C1", symbol: "Device:C", value: "1p", pins: { "1": "RF", "2": "GND" }, place },
        { ref: "R1", symbol: "Device:R", value: "1k", pins: { "1": "A", "2": "B" } },
      ],
    }) as unknown as DesignSpec;
  const says = (chains: unknown, place?: object) => checkDesignSpec(spec(chains, place), libs).filter((p) => p.includes("chains")).join("\n");

  it("says what is wrong with a chain", () => {
    expect(says([["J1", "C1"]])).toBe("");
    expect(says(["J1", "C1"])).toMatch(/"chains\[0\]" is a list of two references or more/);
    expect(says({ a: 1 })).toMatch(/"chains" is a list of chains/);
    expect(says([["J1", "U9"]])).toMatch(/no part is "U9"/);
    expect(says([["J1", "C1", "J1"]])).toMatch(/J1 is in this chain twice/);
    expect(says([["J1", "C1"], ["C1", "J1"]])).toMatch(/C1 is in chains\[0\] too/);
    expect(says([["C1", "R1"]])).toMatch(/C1 and R1 share no net/);
    expect(says([["J1", "C1"]], { near: "J1" })).toMatch(/C1 has "place.near", but a chain puts it beside J1/);
  });
});

describe("spec.chains with a repeated group", () => {
  it("each copy of a group has its own copy of a chain wholly in it", () => {
    const spec = {
      name: "r",
      board: { width: 40, height: 40 },
      chains: [["J1", "C1"], ["J1", "U9"]],
      repeat: [{ group: "Ch", count: 2, rename: { RF_A: ["RF_B"] } }],
      parts: [
        { ref: "J1", symbol: "Connector:Conn_Coaxial", value: "SMA", pins: { "1": "RF_A", "2": "GND" }, group: "Ch" },
        { ref: "C1", symbol: "Device:C", value: "1p", pins: { "1": "RF_A", "2": "GND" }, group: "Ch" },
        { ref: "U9", symbol: "Device:R", value: "1k", pins: { "1": "X", "2": "GND" } },
      ],
    } as unknown as DesignSpec;
    const out = expandRepeats(spec);
    expect(out.problems.join("\n")).toBe("");
    expect(out.spec.chains).toEqual([["J1", "C1"], ["J1", "U9"], ["J2", "C2"]]);
  });
});
