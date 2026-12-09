/**
 * A plane's net with a current (a 4 A supply poured on an inner layer, its class 2.05 mm wide): each
 * pad still gets its via into the plane, by a stub no wider than the pad, and a bulk capacitor's pad
 * gets the vias the current needs side by side. A pad with a pin beside it gets one.
 */
import { describe, expect, it } from "vitest";
import { fanoutPours, parseBoard, projectDesignRules, viasForCurrent } from "../src/index.js";

let id = 0;
const uuid = () => `00000000-0000-0000-0000-${String(++id).padStart(12, "0")}`;
const pad = (n: string, x: number, y: number, w: number, h: number, net: number, name: string) =>
  `(pad "${n}" smd rect (at ${x} ${y}) (size ${w} ${h}) (layers "F.Cu" "F.Paste" "F.Mask") (net ${net} "${name}") (uuid "${uuid()}"))`;
const part = (ref: string, x: number, y: number, pads: string[]) =>
  `(footprint "Test:${ref}" (layer "F.Cu") (uuid "${uuid()}") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -2) (layer "F.SilkS") (uuid "${uuid()}"))
    ${pads.join("\n    ")})`;
// C1: a 1206 bulk capacitor (pads 1.6 × 1.15 mm, 3 mm apart). C2: an 0402 (pads 0.6 × 0.5 mm, 1 mm
// apart, so each has a pin beside it).
const BOARD = `(kicad_pcb (version 20240108) (generator "test")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "GND") (net 2 "+24V")
  ${part("C1", 10, 10, [pad("1", -1.5, 0, 1.15, 1.6, 2, "+24V"), pad("2", 1.5, 0, 1.15, 1.6, 1, "GND")])}
  ${part("C2", 10, 16, [pad("1", -0.5, 0, 0.6, 0.5, 2, "+24V"), pad("2", 0.5, 0, 0.6, 0.5, 1, "GND")])}
  (zone (net 2) (net_name "+24V") (layer "In2.Cu") (uuid "${uuid()}") (name "")
    (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2)
    (fill (thermal_gap 0.3) (thermal_bridge_width 0.3))
    (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20))))
  (gr_rect (start 0 0) (end 20 20) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "${uuid()}")))
`;
const PRO = JSON.stringify({
  board: { design_settings: { rules: { min_hole_clearance: 0.25, min_clearance: 0.15 } } },
  net_settings: {
    classes: [
      { name: "Default", clearance: 0.15, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 },
      { name: "Width_2p05", clearance: 0.15, track_width: 2.05, via_diameter: 0.6, via_drill: 0.3 },
    ],
    netclass_patterns: [{ netclass: "Width_2p05", pattern: "+24V" }],
  },
});

describe("fanoutPours for a plane's net with a current", () => {
  it("needs about 1.5 A a 0.3 mm via, so 4 A takes 3", () => {
    expect(viasForCurrent(1, 0.3)).toBe(1);
    expect(viasForCurrent(4, 0.3)).toBe(3);
    expect(viasForCurrent(4, 0.6)).toBe(2);
  });

  it("gives each pad its via by a stub no wider than the pad, and the bulk capacitor's pad the vias the current needs", () => {
    const board = parseBoard(BOARD);
    const routes = fanoutPours(board, projectDesignRules(PRO), "+24V", true, viasForCurrent(4, 0.3));
    const at = (x: number, y: number) => routes.filter((r) => r.runs.some((run) => Math.hypot(run.points[0]!.x - x, run.points[0]!.y - y) < 1e-6));
    const c1 = at(8.5, 10), c2 = at(9.5, 16);
    // Three vias at C1's pad, side by side; one at C2's.
    expect(c1.flatMap((r) => r.vias)).toHaveLength(3);
    expect(c2.flatMap((r) => r.vias)).toHaveLength(1);
    // Each stub as wide as its pad allows: 1.15 mm at C1, 0.5 mm at C2, not the class's 2.05 mm.
    expect(c1.every((r) => r.runs.every((run) => run.width === 1.15))).toBe(true);
    expect(c2.every((r) => r.runs.every((run) => run.width === 0.5))).toBe(true);
    // The vias keep the hole clearance from each other.
    const vias = c1.flatMap((r) => r.vias);
    for (let i = 0; i < vias.length; i++) for (let j = i + 1; j < vias.length; j++) expect(Math.hypot(vias[i]!.x - vias[j]!.x, vias[i]!.y - vias[j]!.y)).toBeGreaterThanOrEqual(0.3 + 0.25 - 1e-6);
  });

  it("gives one via a pad when no current asks for more", () => {
    const routes = fanoutPours(parseBoard(BOARD), projectDesignRules(PRO), "+24V", true);
    expect(routes.flatMap((r) => r.vias)).toHaveLength(2);
  });
});
