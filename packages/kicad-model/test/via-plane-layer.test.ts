/**
 * A via passes every copper layer, the inner plane layers a route may not run on included. A track
 * left on another net's plane layer (a plane net's own link between two pieces of its plane) must
 * clear it there as on the layers the route uses.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, checkClearance, copperItems, parseBoard, projectDesignRules } from "../src/index.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pad = (ref: string, layer: string, x: number, y: number, net: string, n: number) =>
  `(footprint "T:Pad" (layer "${layer}") (uuid "${uuid(n)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${uuid(n + 1)}") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at 0 0) (size 0.4 0.4) (layers "${layer}") (net "${net}") (uuid "${uuid(n + 2)}")))`;
const plane = (net: string, layer: string, n: number) =>
  `(zone (net "${net}") (layer "${layer}") (uuid "${uuid(n)}") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.2)
    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 5 10) (xy 45 10) (xy 45 30) (xy 5 30))))`;
// Four layers, In1 and In2 the planes of PA and PB; a PB track along y = 20 on In2; SIG from a front
// pad just above that line to a back pad just below it, so it changes sides right over the track.
const text = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (5 "F.SilkS" user))
  ${plane("PA", "In1.Cu", 1)} ${plane("PB", "In2.Cu", 2)}
  (segment (start 8 20) (end 42 20) (width 0.2) (layer "In2.Cu") (net "PB") (uuid "${uuid(3)}"))
  ${pad("TP1", "F.Cu", 25, 19.2, "SIG", 10)} ${pad("TP2", "B.Cu", 25, 20.8, "SIG", 20)}
  (gr_rect (start 5 10) (end 45 30) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const rules = projectDesignRules(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }] } }));

describe("a via through another net's plane layer", () => {
  it("clears the tracks on that layer", () => {
    const board = parseBoard(text);
    const r = autorouteConnection(board, rules, { from: { x: 25, y: 19.2 }, to: { x: 25, y: 20.8 }, net: "SIG" }, copperItems(board));
    expect(r).toBeDefined();
    expect(r!.runs.every((run) => run.layer === "F.Cu" || run.layer === "B.Cu")).toBe(true);
    expect(r!.vias).toHaveLength(1);
    // Its ring keeps the clearance from the PB track: 0.3 + 0.2 + 0.1 mm off its middle line.
    expect(Math.abs(r!.vias[0]!.y - 20)).toBeGreaterThanOrEqual(0.6 - 1e-6);
    const via = `(via (at ${r!.vias[0]!.x} ${r!.vias[0]!.y}) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "SIG") (uuid "${uuid(40)}"))`;
    const tracks = r!.runs.flatMap((run, i) => run.points.slice(1).map((p, k) => `(segment (start ${run.points[k]!.x} ${run.points[k]!.y}) (end ${p.x} ${p.y}) (width 0.2) (layer "${run.layer}") (net "SIG") (uuid "${uuid(50 + 10 * i + k)}"))`));
    const routed = parseBoard(text.replace(/\)\s*$/, ` ${via} ${tracks.join(" ")})`));
    expect(checkClearance(routed, rules).filter((c) => c.nets?.includes("PB") && c.nets?.includes("SIG"))).toEqual([]);
  });
});
