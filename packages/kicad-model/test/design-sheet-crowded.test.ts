/**
 * A symbol drawn as two boxes side by side, with pins facing each other across the gap between
 * them: the sheet layout can't widen a gap inside a symbol, so it reports the pins whose labels run
 * across it, and only those.
 */
import { describe, expect, it } from "vitest";
import { layoutDesignSheet, resolveLibrarySymbol, type DesignSpec } from "../src/index.js";

const font = `(effects (font (size 1.27 1.27)))`;
const box = (x0: number, x1: number) => `(rectangle (start ${x0} 5.08) (end ${x1} -5.08) (stroke (width 0.254) (type default)) (fill (type background)))`;
const pin = (n: string, x: number, angle: number) => `(pin passive line (at ${x} 0 ${angle}) (length 2.54) (name "P${n}" ${font}) (number "${n}" ${font}))`;
// Boxes from -20.32 to -10.16 and 10.16 to 20.32: pins 1 and 2 face each other 15.24 mm apart, pins 3
// and 4 face outwards.
const lib = `(kicad_symbol_lib (version 20241209) (generator "test")
  (symbol "TwoBox" (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 7.62 0) ${font})
    (property "Value" "TwoBox" (at 0 -7.62 0) ${font})
    (symbol "TwoBox_1_1" ${box(-20.32, -10.16)} ${box(10.16, 20.32)}
      ${pin("1", -7.62, 180)} ${pin("2", 7.62, 0)} ${pin("3", -22.86, 0)} ${pin("4", 22.86, 180)})))`;
const libs = { symbol: (id: string) => (id === "T:TwoBox" ? resolveLibrarySymbol(lib, "T", "TwoBox") : undefined) };
const spec = (pins: Record<string, string>): DesignSpec => ({
  name: "crowded",
  board: { width: 40, height: 30 },
  parts: [{ ref: "U1", symbol: "T:TwoBox", value: "TwoBox", footprint: "T:T", pins }],
});

describe("labels on pins facing into a gap inside a symbol", () => {
  it("reports the inner pins whose labels meet across the gap", () => {
    const layout = layoutDesignSheet(spec({ "1": "CAM1_D0_N", "2": "TC_REFCLK", "3": "CAM1_D1_N", "4": "TC_REXT_LONG" }), libs);
    expect(layout.crowded).toEqual([{ ref: "U1", pins: ["1", "2"] }]);
  });

  it("reports nothing where short labels fit in the gap", () => {
    expect(layoutDesignSheet(spec({ "1": "A", "2": "B", "3": "CAM1_D1_N", "4": "TC_REXT_LONG" }), libs).crowded).toEqual([]);
  });
});
