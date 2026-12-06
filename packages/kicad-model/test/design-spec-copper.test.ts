/** Copper weights (board.copper), pours on outer layers (board.planes) and a zone's pad connection. */
import { describe, expect, it } from "vitest";
import { addZone, currentTrackWidth, parseBoard, setStackup, specStackup, specTrackWidths } from "../src/index.js";
import { parse, serialize } from "@crossprobe/kicad-sexpr";

const empty = (layers: string[]) =>
  `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4") (layers ${layers.map((l, i) => `(${i === layers.length - 1 ? 2 : i * 2 + (i ? 2 : 0)} "${l}" signal)`).join(" ")} (25 "Edge.Cuts" user)) (setup (pad_to_mask_clearance 0)) (net 0 "") (net 1 "PH_A"))`;

describe("copper weights", () => {
  it("make tracks for a current as much narrower as the copper is thicker", () => {
    expect(currentTrackWidth(4)).toBe(2.05);
    expect(currentTrackWidth(4, 2)).toBe(1.05);
    expect(specTrackWidths({ currents: { "+24V": 4 }, copper: { outer: 2 } })).toEqual([{ nets: ["+24V"], width: 1.05 }]);
  });

  it("give the board's stackup, 1.6 mm thick", () => {
    expect(specStackup({})).toBeUndefined();
    const two = specStackup({ copper: { outer: 2 } })!;
    expect(two.copper).toEqual([0.07, 0.07]);
    const four = specStackup({ layers: 4, copper: { outer: 1 } })!;
    expect(four.copper).toEqual([0.035, 0.0175, 0.0175, 0.035]);
    for (const s of [two, four]) expect(s.copper.reduce((a, b) => a + b, 0) + s.dielectrics.reduce((a, d) => a + d.thickness, 0)).toBeCloseTo(1.6, 3);
    const doc = parse(empty(["F.Cu", "B.Cu"]));
    const root = doc.children[0] as Parameters<typeof setStackup>[0];
    expect(setStackup(root, two)).toBeUndefined();
    expect(parseBoard(serialize(doc)).copperThickness).toEqual({ "F.Cu": 0.07, "B.Cu": 0.07 });
  });
});

describe("a zone's pad connection", () => {
  it("is written as KiCad's connect_pads keyword", () => {
    const doc = parse(empty(["F.Cu", "B.Cu"]));
    const root = doc.children[0] as Parameters<typeof addZone>[0];
    const outline = [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 5 }];
    addZone(root, { net: "PH_A", layers: ["F.Cu"], outline, connect: "solid" });
    addZone(root, { net: "PH_A", layers: ["B.Cu"], outline });
    const text = serialize(doc);
    expect(text).toMatch(/\(connect_pads yes\s*\(clearance 0.5\)\s*\)/);
    expect(parseBoard(text).zones.map((z) => z.connect)).toEqual(["solid", "thermal"]);
  });
});
