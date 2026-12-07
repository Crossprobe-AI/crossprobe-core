/**
 * Groups kept apart (spec.groups[].awayFrom): both ways round, through repeats, in the spec check, and
 * in the placer, which keeps the parts that far apart where the board has room.
 */
import { describe, expect, it } from "vitest";
import { checkDesignSpec, expandRepeats, groupSeparations, placeParts, type DesignLibraries, type DesignSpec, type PlaceItem } from "../src/index.js";

describe("spec.groups", () => {
  it("each group's separations, both ways round, the larger distance where both ask", () => {
    const seps = groupSeparations({ groups: { Power: { awayFrom: ["RF", "GNSS"] }, RF: { awayFrom: ["Power"], distance: 15 } } });
    expect(seps.get("Power")).toEqual([
      { group: "RF", distance: 15 },
      { group: "GNSS", distance: 10 },
    ]);
    expect(seps.get("RF")).toEqual([{ group: "Power", distance: 15 }]);
    expect(seps.get("GNSS")).toEqual([{ group: "Power", distance: 10 }]);
    expect(groupSeparations({}).size).toBe(0);
  });

  it("a repeated group's copies keep away as it does", () => {
    const spec = {
      name: "r",
      board: { width: 40, height: 40 },
      groups: { Drive: { awayFrom: ["Sense"] } },
      repeat: [{ group: "Drive", count: 2, rename: { A: ["B"] } }],
      parts: [
        { ref: "R1", symbol: "Device:R", value: "1k", pins: { "1": "OUT_A", "2": "GND" }, group: "Drive" },
        { ref: "R9", symbol: "Device:R", value: "1k", pins: { "1": "S", "2": "GND" }, group: "Sense" },
      ],
    } as unknown as DesignSpec;
    const out = expandRepeats(spec).spec;
    expect(out.groups).toEqual({ Drive: { awayFrom: ["Sense"] }, "Drive 2": { awayFrom: ["Sense"] } });
    expect(groupSeparations(out).get("Sense")!.map((s) => s.group).sort()).toEqual(["Drive", "Drive 2"]);
  });

  it("what the spec check says", () => {
    const libs: DesignLibraries = { symbol: () => undefined, footprint: () => undefined };
    const spec = (groups: unknown) => ({ name: "g", board: { width: 20, height: 20 }, groups, parts: [{ ref: "R1", symbol: "Device:R", value: "1k", pins: {}, group: "Power" }] }) as unknown as DesignSpec;
    const says = (groups: unknown) => checkDesignSpec(spec(groups), libs).join("\n");
    expect(says({ RF: { awayFrom: ["Power"] } })).toMatch(/"groups.RF": no part is in group "RF" \(the parts' groups: "Power"\)/);
    expect(says({ Power: { awayFrom: ["Power"] } })).toMatch(/"awayFrom" names "Power", its own group/);
    expect(says({ Power: { awayFrom: ["GNSS"] } })).toMatch(/"awayFrom" names "GNSS", which no part is in/);
    expect(says({ Power: { awayFrom: [], distance: 0 } })).toMatch(/"distance" is in mm/);
    expect(says(["Power"])).toMatch(/"groups" maps group names/);
  });
});

describe("placeParts with groups kept apart", () => {
  // A switcher (U1, L1) and a receiver (U2) that share a supply: the nets pull them together.
  const items = (apart: boolean): PlaceItem[] => {
    const away = (group: string) => (apart ? { awayFrom: [{ group, distance: 12 }] } : {});
    return [
      { reference: "U1", extent: { x: -2, y: -2, w: 4, h: 4 }, pads: [{ x: -1, y: 0, net: "VIN" }, { x: 1, y: 0, net: "V3" }, { x: 0, y: 1, net: "GND" }], group: "Power", ...away("RF") },
      { reference: "L1", extent: { x: -2, y: -2, w: 4, h: 4 }, pads: [{ x: -1, y: 0, net: "V3" }, { x: 1, y: 0, net: "SW" }], group: "Power", ...away("RF") },
      { reference: "U2", extent: { x: -3, y: -3, w: 6, h: 6 }, pads: [{ x: -2, y: 0, net: "V3" }, { x: 2, y: 0, net: "GND" }, { x: 0, y: 2, net: "RF_IN" }], group: "RF", ...away("Power") },
      { reference: "J1", extent: { x: -2, y: -2, w: 4, h: 4 }, pads: [{ x: 0, y: 0, net: "RF_IN" }, { x: 1, y: 0, net: "GND" }], group: "RF", ...away("Power") },
    ];
  };
  const AREA = { x: 0, y: 0, w: 50, h: 30 };
  // Edge to edge of the parts' boxes (all square, so turning doesn't change them).
  const gap = (placed: ReturnType<typeof placeParts>["placed"], a: string, b: string, list: PlaceItem[]) => {
    const box = (r: string) => {
      const it = list.find((i) => i.reference === r)!, at = placed[r]!.at;
      return { x0: at.x + it.extent.x, y0: at.y + it.extent.y, x1: at.x + it.extent.x + it.extent.w, y1: at.y + it.extent.y + it.extent.h };
    };
    const p = box(a), q = box(b);
    return Math.hypot(Math.max(0, p.x0 - q.x1, q.x0 - p.x1), Math.max(0, p.y0 - q.y1, q.y0 - p.y1));
  };
  const least = (placed: ReturnType<typeof placeParts>["placed"], list: PlaceItem[]) => Math.min(...["U1", "L1"].flatMap((a) => ["U2", "J1"].map((b) => gap(placed, a, b, list))));

  it("keeps the two groups the distance apart, where the nets alone put them side by side", () => {
    const near = placeParts(items(false), AREA);
    expect(near.unplaced).toEqual([]);
    expect(least(near.placed, items(false))).toBeLessThan(5);
    const far = placeParts(items(true), AREA);
    expect(far.unplaced).toEqual([]);
    expect(least(far.placed, items(true))).toBeGreaterThanOrEqual(12 - 1e-6);
  });
});
