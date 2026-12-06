/**
 * How far a part may be from what its `place.near` names (place.within): a distance in mm, and only
 * with `near`.
 */
import { describe, expect, it } from "vitest";
import { checkDesignSpec, resolveLibrarySymbol, type DesignSpec } from "../src/index.js";

const font = "(effects (font (size 1.27 1.27)))";
const lib = `(kicad_symbol_lib (version 20241209) (generator "test") (symbol "R" (property "Reference" "R" (at 0 0 0) ${font}) (property "Value" "R" (at 0 0 0) ${font})
  (symbol "R_1_1" (pin passive line (at 0 2.54 270) (length 1.27) (name "~" ${font}) (number "1" ${font})) (pin passive line (at 0 -2.54 90) (length 1.27) (name "~" ${font}) (number "2" ${font})))))`;
const libs = { symbol: () => resolveLibrarySymbol(lib, "Test", "R"), footprint: () => `(pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")) (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu"))` };
const problems = (place: Record<string, unknown>) =>
  checkDesignSpec(
    {
      name: "t",
      board: { width: 20, height: 20 },
      parts: [
        { ref: "U1", symbol: "Test:R", value: "1k", footprint: "Test:R", pins: { "1": "A", "2": "B" } },
        { ref: "C1", symbol: "Test:R", value: "1u", footprint: "Test:R", pins: { "1": "A", "2": "B" }, place },
      ],
    } as unknown as DesignSpec,
    libs,
  ).filter((p) => p.includes("place.within"));

describe("place.within", () => {
  it("is a distance in mm that goes with near", () => {
    expect(problems({ near: "U1:1", within: 2 })).toEqual([]);
    expect(problems({ near: "U1", within: 0.5 })).toEqual([]);
    expect(problems({ within: 2 })).toEqual([expect.stringMatching(/^C1: "place.within" goes with "place.near"/)]);
    for (const within of [0, -1, "2mm", 80]) expect(problems({ near: "U1", within })).toEqual([expect.stringMatching(/is a distance in mm/)]);
  });
});
