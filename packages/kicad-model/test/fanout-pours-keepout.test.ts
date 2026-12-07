/**
 * A pour's fan-out keeps its tracks out of an area that keeps tracks out: a humidity sensor's
 * footprint (Sensirion's SHT4x) has one under its body, round its pads, and the short track from a
 * ground pad to its via must not cut across a corner of it.
 */
import { describe, expect, it } from "vitest";
import { fanoutPours, parseBoard, projectDesignRules, type Point } from "../src/index.js";

const pad = (n: string, x: number, y: number, net: number, name: string) =>
  `(pad "${n}" smd rect (at ${x} ${y}) (size 0.5 0.3) (layers "F.Cu" "F.Paste" "F.Mask") (net ${net} "${name}") (uuid "00000000-0000-0000-0000-0000000001${n.padStart(2, "0")}"))`;
// The SHT4x footprint's keep-out: the body, less a notch round each pad.
const KEEP = [[0.75, -0.55], [0.45, -0.55], [0.45, -0.25], [0.75, -0.25], [0.75, 0.25], [0.45, 0.25], [0.45, 0.55], [0.75, 0.55], [0.75, 0.75], [-0.75, 0.75], [-0.75, 0.55], [-0.45, 0.55], [-0.45, 0.25], [-0.75, 0.25], [-0.75, -0.25], [-0.45, -0.25], [-0.45, -0.55], [-0.75, -0.55], [-0.75, -0.75], [0.75, -0.75]];
// The sensor at (10, 10), and another net's pad to the right of its ground pad: the straight way to a via
// beside the pad is up, through the keep-out.
const BOARD = `(kicad_pcb (version 20240108) (generator "test")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "GND") (net 2 "SDA") (net 3 "SCL") (net 4 "+3V3") (net 5 "SIG")
  (footprint "Test:SHT4x" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000001") (at 10 10)
    (property "Reference" "U2" (at 0 -2) (layer "F.SilkS") (uuid "00000000-0000-0000-0000-000000000011"))
    ${pad("1", -0.7, -0.4, 2, "SDA")}
    ${pad("2", -0.7, 0.4, 3, "SCL")}
    ${pad("3", 0.7, 0.4, 4, "+3V3")}
    ${pad("4", 0.7, -0.4, 1, "GND")}
    (zone (net 0) (net_name "") (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000021") (hatch edge 0.5)
      (connect_pads (clearance 0)) (min_thickness 0.254)
      (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
      (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
      (polygon (pts ${KEEP.map(([x, y]) => `(xy ${10 + x} ${10 + y})`).join(" ")}))))
  (footprint "Test:R" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000002") (at 11.5 9.8)
    (property "Reference" "R9" (at 0 -2) (layer "F.SilkS") (uuid "00000000-0000-0000-0000-000000000012"))
    (pad "1" smd rect (at 0 0) (size 0.5 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (net 5 "SIG") (uuid "00000000-0000-0000-0000-000000000201")))
  (zone (net 1) (net_name "GND") (layer "In1.Cu") (uuid "00000000-0000-0000-0000-000000000301") (name "")
    (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2)
    (fill (thermal_gap 0.3) (thermal_bridge_width 0.3))
    (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20))))
  (gr_rect (start 0 0) (end 20 20) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000401")))
`;
const PRO = JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.15, track_width: 0.2, via_diameter: 0.45, via_drill: 0.25 }] } });

/** Whether a point is inside a polygon (even-odd). */
const insidePolygon = (poly: Point[], p: Point) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const u = poly[i]!, v = poly[j]!;
    if (u.y > p.y !== v.y > p.y && p.x < ((v.x - u.x) * (p.y - u.y)) / (v.y - u.y) + u.x) hit = !hit;
  }
  return hit;
};
/** How close a segment comes to a point. */
const gap = (p: Point, a: Point, b: Point) => {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
};

describe("fanoutPours and an area that keeps tracks out", () => {
  it("takes the ground pad's track to its via round the sensor's keep-out, not across it", () => {
    const board = parseBoard(BOARD);
    const keep = KEEP.map(([x, y]) => ({ x: 10 + x, y: 10 + y }));
    const routes = fanoutPours(board, projectDesignRules(PRO), "GND", true);
    expect(routes.length).toBe(1);
    for (const run of routes[0]!.runs)
      for (let k = 1; k < run.points.length; k++) {
        const a = run.points[k - 1]!, b = run.points[k]!;
        // Along the track, never inside it.
        for (let i = 0; i <= 50; i++) expect(insidePolygon(keep, { x: a.x + ((b.x - a.x) * i) / 50, y: a.y + ((b.y - a.y) * i) / 50 })).toBe(false);
        // Clear of every corner of the keep-out by half the track at least.
        for (const c of keep) expect(gap(c, a, b)).toBeGreaterThanOrEqual(0.1 - 1e-6);
      }
  });
});
