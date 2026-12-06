/**
 * Currents in a design spec (board.currents): each becomes a track width by IPC-2221, before the
 * spec's own track widths so that it takes priority, never narrower than a width the spec gives the
 * net, and nothing when the board's default width already carries it.
 */
import { describe, expect, it } from "vitest";
import { currentTrackWidth, specTrackWidths } from "../src/index.js";

describe("currents in a design spec", () => {
  it("are track widths by IPC-2221 (outer layer, 1 oz, 10 °C), rounded up to 0.05 mm", () => {
    expect([0.5, 1, 2, 3, 4, 10].map(currentTrackWidth)).toEqual([0.15, 0.35, 0.8, 1.4, 2.05, 7.2]);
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
