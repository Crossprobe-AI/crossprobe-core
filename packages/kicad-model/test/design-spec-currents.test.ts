/**
 * The board's own rules (board.rules), checked, and currents in a design spec (board.currents): each becomes a track width by IPC-2221, before the
 * spec's own track widths so that it takes priority, never narrower than a width the spec gives the
 * net, and nothing when the board's default width already carries it.
 */
import { describe, expect, it } from "vitest";
import { checkDesignSpec, currentTrackWidth, specTrackWidths, type DesignSpec } from "../src/index.js";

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
