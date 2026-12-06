/**
 * A route to an SMD pad ends on the pad's layer. A track of the same net that only passes under the
 * pad's spot on another layer doesn't reach the pad: a route that ended on it there would end beside
 * its middle line (a dangling end) and leave the pad unjoined, unless the track happens to be joined
 * to it some other way.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, copperItems, parseBoard, projectDesignRules } from "../src/index.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pad = (ref: string, layer: string, x: number, y: number, n: number) =>
  `(footprint "T:Pad" (layer "${layer}") (uuid "${uuid(n)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${uuid(n + 1)}") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at 0 0) (size 0.6 0.6) (layers "${layer}") (net "N") (uuid "${uuid(n + 2)}")))`;
// P on the front at (30, 30); Q on the back at (40, 30); a stray N track on the back runs under P,
// 0.075 mm beside its middle, and joins nothing.
const text = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (5 "F.SilkS" user))
  ${pad("P", "F.Cu", 30, 30, 10)} ${pad("Q", "B.Cu", 40, 30, 20)}
  (segment (start 30.075 25) (end 30.075 35) (width 0.2) (layer "B.Cu") (net "N") (uuid "${uuid(30)}"))
  (gr_rect (start 20 20) (end 50 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const rules = projectDesignRules(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }] } }));

describe("a route to an SMD pad", () => {
  it("ends on the pad's layer, not on a track of its net passing under it", () => {
    const board = parseBoard(text);
    const r = autorouteConnection(board, rules, { from: { x: 40, y: 30 }, to: { x: 30, y: 30 }, net: "N" }, copperItems(board));
    expect(r).toBeDefined();
    expect(r!.runs.at(-1)!.layer).toBe("F.Cu");
    expect(r!.runs.at(-1)!.points.at(-1)).toEqual({ x: 30, y: 30 });
    expect(r!.vias.length).toBeGreaterThan(0);
  });
});
