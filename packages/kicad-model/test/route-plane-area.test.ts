/**
 * An area of an inner layer poured for one net (a +24V plane under a motor driver, beside +3V3 on
 * the same layer) is that net's, as a whole plane layer is: another net's track there would cut the
 * plane up, and its vias would leave no room for the pins beside it. A route crossing to the other
 * side on that layer goes round the area; vias still pass through it.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, copperItems, parseBoard, projectDesignRules } from "../src/index.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pad = (ref: string, x: number, y: number, net: string, n: number) =>
  `(footprint "T:Pad" (layer "F.Cu") (uuid "${uuid(n)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${uuid(n + 1)}") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at 0 0) (size 0.6 0.6) (layers "F.Cu") (net "${net}") (uuid "${uuid(n + 2)}")))`;
const zone = (net: string, layer: string, x0: number, y0: number, x1: number, y1: number, n: number) =>
  `(zone (net "${net}") (layer "${layer}") (uuid "${uuid(n)}") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2)
    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1}))))`;
// A wall on both outer layers (a rule area keeping tracks out, vias allowed) leaves In2 the only way
// across x = 20; In1 is the GND plane. The +24V area on In2 covers y 12 to 28 of the board's 10 to 30.
const wall = (n: number) =>
  `(zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "${uuid(n)}") (name "wall") (hatch edge 0.5) (keepout (tracks not_allowed) (vias allowed) (pads allowed) (copperpour allowed) (footprints allowed)) (polygon (pts (xy 19.5 10) (xy 20.5 10) (xy 20.5 30) (xy 19.5 30))))`;
const text = (area: boolean) => `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (5 "F.SilkS" user))
  ${zone("GND", "In1.Cu", 5, 10, 45, 30, 1)} ${area ? zone("+24V", "In2.Cu", 15, 12, 25, 28, 2) : ""} ${wall(3)}
  ${pad("TP1", 8, 20, "SIG", 10)} ${pad("TP2", 32, 20, "SIG", 20)}
  (gr_rect (start 5 10) (end 45 30) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const rules = projectDesignRules(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }] } }));
const c = { from: { x: 8, y: 20 }, to: { x: 32, y: 20 }, net: "SIG" };
const inner = (r: ReturnType<typeof autorouteConnection>) => r!.runs.filter((run) => run.layer === "In2.Cu");
// Whether a run's track, of half-width 0.1, reaches into the area (x 15 to 25, y 12 to 28).
const intoArea = (run: { points: Array<{ x: number; y: number }> }) =>
  run.points.slice(1).some((b, k) => {
    const a = run.points[k]!;
    for (let t = 0; t <= 1; t += 0.01) {
      const x = a.x + t * (b.x - a.x), y = a.y + t * (b.y - a.y);
      if (x > 15 - 0.1 + 1e-6 && x < 25 + 0.1 - 1e-6 && y > 12 - 0.1 + 1e-6 && y < 28 + 0.1 - 1e-6) return true;
    }
    return false;
  });

describe("another net's plane area on an inner layer", () => {
  it("takes no track: the route goes round it", () => {
    // Without the area the route crosses on In2 the straight way, through where it would be.
    const free = parseBoard(text(false));
    expect(inner(autorouteConnection(free, rules, c, copperItems(free))).some(intoArea)).toBe(true);
    const board = parseBoard(text(true));
    const r = autorouteConnection(board, rules, c, copperItems(board));
    expect(r).toBeDefined();
    expect(inner(r).length).toBeGreaterThan(0);
    expect(inner(r).some(intoArea)).toBe(false);
  });

  it("is free for its own net's tracks", () => {
    const board = parseBoard(text(true).replace(/"SIG"/g, '"+24V"'));
    const r = autorouteConnection(board, rules, { ...c, net: "+24V" }, copperItems(board));
    expect(inner(r).some(intoArea)).toBe(true);
  });
});
