/**
 * A pour's fan-out keeps the board's hole clearance from other nets' vias, not only their copper
 * clearance: two supply balls of a row joined straight past another net's via beside the row.
 */
import { describe, expect, it } from "vitest";
import { fanoutPours, parseBoard, projectDesignRules } from "../src/index.js";

const pad = (n: string, x: number, net: number, name: string) =>
  `(pad "${n}" smd circle (at ${x} 0) (size 0.35 0.35) (layers "F.Cu" "F.Mask") (net ${net} "${name}") (uuid "00000000-0000-0000-0000-0000000001${n.padStart(2, "0")}"))`;

// Balls at 0.8 mm pitch; P1 and P2 on +3V3, the rest on SIG. The GND via sits 0.45 mm below the gap
// between P1 and P2: a 0.2 mm track between them is 0.125 mm from its copper (the class asks 0.1)
// but 0.225 mm from its hole (the board asks 0.25).
const BOARD = `(kicad_pcb (version 20240108) (generator "test")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "+3V3") (net 2 "GND") (net 3 "SIG")
  (footprint "Test:U1" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000001") (at 10 10)
    (property "Reference" "U1" (at 0 -3) (layer "F.SilkS") (uuid "00000000-0000-0000-0000-000000000011"))
    ${pad("1", -0.8, 3, "SIG")}
    ${pad("2", 0, 1, "+3V3")}
    ${pad("3", 0.8, 1, "+3V3")}
    ${pad("4", 1.6, 3, "SIG")})
  (via (at 10.4 10.45) (size 0.45) (drill 0.25) (layers "F.Cu" "B.Cu") (net 2) (uuid "00000000-0000-0000-0000-000000000501"))
  (zone (net 1) (net_name "+3V3") (layer "In1.Cu") (uuid "00000000-0000-0000-0000-000000000301") (name "")
    (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2)
    (fill (thermal_gap 0.3) (thermal_bridge_width 0.3))
    (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20))))
  (gr_rect (start 0 0) (end 20 20) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000401")))
`;
const PRO = JSON.stringify({
  board: { design_settings: { rules: { min_hole_clearance: 0.25, min_clearance: 0.1 } } },
  net_settings: { classes: [{ name: "Default", clearance: 0.1, track_width: 0.2, via_diameter: 0.45, via_drill: 0.25 }] },
});

describe("fanoutPours", () => {
  it("keeps its tracks the hole clearance from other nets' vias", () => {
    const board = parseBoard(BOARD);
    const rules = projectDesignRules(PRO);
    expect(rules.holeClearance).toBe(0.25);
    const routes = fanoutPours(board, rules, "+3V3", true);
    expect(routes.length).toBeGreaterThan(0);
    const hole = { x: 10.4, y: 10.45, r: 0.125 };
    for (const r of routes)
      for (const run of r.runs) {
        const w = run.width ?? 0.2;
        for (let k = 1; k < run.points.length; k++) {
          const a = run.points[k - 1]!, b = run.points[k]!;
          const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy;
          const t = len2 ? Math.max(0, Math.min(1, ((hole.x - a.x) * dx + (hole.y - a.y) * dy) / len2)) : 0;
          const gap = Math.hypot(a.x + t * dx - hole.x, a.y + t * dy - hole.y) - hole.r - w / 2;
          expect(gap).toBeGreaterThanOrEqual(0.25 - 1e-6);
        }
      }
  });
});
