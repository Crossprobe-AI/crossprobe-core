/**
 * The board's own rules (board.rules), checked, and currents in a design spec (board.currents): each becomes a track width by IPC-2221, before the
 * spec's own track widths so that it takes priority, never narrower than a width the spec gives the
 * net, and nothing when the board's default width already carries it.
 */
import { describe, expect, it } from "vitest";
import { bareBoardNets, checkDesignSpec, currentTrackWidth, specTrackWidths, unmatchedBoardNets, type DesignSpec } from "../src/index.js";

const libs = { symbol: () => undefined, footprint: () => undefined };
const problems = (board: Record<string, unknown>, about: string) =>
  checkDesignSpec({ name: "t", board: { width: 10, height: 10, ...board }, parts: [{ ref: "R1", symbol: "Device:R", value: "1k", footprint: "", pins: {} }] } as unknown as DesignSpec, libs).filter((p) => p.includes(about));

describe("the board's own rules in a design spec", () => {
  it("are sizes in mm, with the drill smaller than the via", () => {
    expect(problems({ rules: { clearance: 0.1, trackWidth: 0.15, viaDiameter: 0.45, viaDrill: 0.2 } }, "board.rules")).toEqual([]);
    expect(problems({ rules: { clearance: -1, viaDiameter: 0.3, viaDrill: 0.4, spacing: 1 } }, "board.rules")).toHaveLength(3);
  });
  it("and currents are amperes", () => {
    expect(problems({ currents: { "+5V": 2 } }, "currents")).toEqual([]);
    expect(problems({ currents: { "+5V": -1, VM: "2A", X: 100 } }, "currents")).toHaveLength(3);
  });
});

describe("currents in a design spec", () => {
  it("are track widths by IPC-2221 (outer layer, 1 oz, 10 °C), rounded up to 0.05 mm", () => {
    expect([0.5, 1, 2, 3, 4, 10].map((a) => currentTrackWidth(a))).toEqual([0.15, 0.35, 0.8, 1.4, 2.05, 7.2]);
  });

  it("come first, as wide as the widest width given for the net", () => {
    const b = { trackWidths: [{ nets: ["+5V", "+3V3"], width: 0.5 }, { nets: ["V*"], width: 1 }], currents: { "+5V": 2, "+3V3": 0.6, VM: 1, "/SENSE": 1, GND: 0.3 } };
    expect(specTrackWidths(b, 0.2)).toEqual([
      { nets: ["+5V"], width: 0.8 },
      { nets: ["+3V3"], width: 0.5 },
      { nets: ["VM"], width: 1 },
      { nets: ["/SENSE"], width: 0.35 },
      ...b.trackWidths,
    ]);
    expect(specTrackWidths({ trackWidths: b.trackWidths })).toEqual(b.trackWidths);
  });
});

describe("net names in the board's settings", () => {
  const spec = (board: Record<string, unknown>) =>
    ({
      name: "t",
      board: { width: 10, height: 10, ...board },
      parts: [{ ref: "U1", symbol: "x", value: "x", footprint: "", pins: { "1": "AZ_A1", "2": "AZ_A2", "3": "+24V", "4": "GND" } }],
    }) as unknown as DesignSpec;

  it("may be written as the read tools print local nets, with a leading slash", () => {
    const b = bareBoardNets(
      spec({
        pour: "/GND",
        currents: { "/AZ_A1": 2, "+24V": 4 },
        voltages: { "/AZ_*": 24 },
        trackWidths: [{ nets: ["/AZ_A2"], width: 0.5 }],
        netClasses: [{ nets: ["/AZ_A1"], clearance: 0.3, viaFence: { net: "/GND" } }],
        lengthMatch: [{ nets: ["/AZ_A1", "AZ_A2"], maxSkew: 1 }],
        planes: [{ net: "/+24V", layer: "In2.Cu" }],
        stitch: [{ net: "/GND" }],
      }),
    ).board;
    expect(b.pour).toBe("GND");
    expect(b.currents).toEqual({ AZ_A1: 2, "+24V": 4 });
    expect(b.voltages).toEqual({ "AZ_*": 24 });
    expect(b.trackWidths).toEqual([{ nets: ["AZ_A2"], width: 0.5 }]);
    expect(b.netClasses).toEqual([{ nets: ["AZ_A1"], clearance: 0.3, viaFence: { net: "GND" } }]);
    expect(b.lengthMatch?.[0]!.nets).toEqual(["AZ_A1", "AZ_A2"]);
    expect(b.planes?.[0]!.net).toBe("+24V");
    expect(b.stitch?.[0]!.net).toBe("GND");
    // And the widths then name the board's nets.
    expect(specTrackWidths(b).map((t) => t.nets)).toEqual([["AZ_A1"], ["+24V"], ["AZ_A2"]]);
  });

  it("that match no net are listed, with where they are written", () => {
    const s = bareBoardNets(spec({ currents: { "/AZ_A1": 2, AZ_B1: 2 }, voltages: { "AZ_*": 24, "EL_*": 24 }, netClasses: [{ nets: ["VM", "+24V"], clearance: 0.3 }] }));
    expect(unmatchedBoardNets(s)).toEqual([
      { where: "board.currents", name: "AZ_B1" },
      { where: "board.voltages", name: "EL_*" },
      { where: "board.netClasses", name: "VM" },
    ]);
  });
});
