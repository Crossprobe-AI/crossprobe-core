/**
 * A zone keeps the board's hole clearance from another net's via hole, not only the copper
 * clearance from its ring: with a thin ring (a 0.45/0.2 mm via, 0.1 mm clearance, 0.25 mm hole
 * clearance, as under a BGA's fan-out) the hole clearance reaches further, and KiCad's DRC checks it.
 */
import { describe, expect, it } from "vitest";
import { fillZones, parseBoard, projectDesignRules } from "../src/index.js";

const rules = projectDesignRules(
  JSON.stringify({
    board: { design_settings: { rules: { min_hole_clearance: 0.25 } } },
    net_settings: { classes: [{ name: "Default", clearance: 0.1, track_width: 0.1, via_diameter: 0.45, via_drill: 0.2 }] },
  }),
);

describe("a zone round another net's via", () => {
  it("keeps the hole clearance from its hole", () => {
    const board = parseBoard(`(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
      (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
      (net 0 "") (net 1 "GND") (net 2 "S")
      (via (at 50 50) (size 0.45) (drill 0.2) (layers "F.Cu" "B.Cu") (net 2) (uuid "v"))
      (zone (net 1) (net_name "GND") (layer "In1.Cu") (uuid "z") (hatch edge 0.5) (connect_pads (clearance 0.1)) (min_thickness 0.1)
        (fill (thermal_gap 0.3) (thermal_bridge_width 0.3)) (polygon (pts (xy 45 45) (xy 55 45) (xy 55 55) (xy 45 55))))
      (gr_rect (start 44 44) (end 56 56) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`);
    const fills = fillZones(board, rules);
    // Clipper paths, 1e5 units per mm.
    const pts = fills.flatMap((f) => f.paths.flat()).map((p) => ({ x: p.X / 1e5, y: p.Y / 1e5 }));
    expect(pts.length).toBeGreaterThan(0);
    const nearest = Math.min(...pts.map((p) => Math.hypot(p.x - 50, p.y - 50)));
    // 0.1 mm hole radius + 0.25 mm, not 0.225 mm ring radius + 0.1 mm.
    expect(nearest).toBeGreaterThan(0.349);
  });
});
