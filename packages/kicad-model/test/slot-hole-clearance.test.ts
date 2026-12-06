/**
 * A slotted hole (an oval drill: a USB-C shell's tab) keeps the hole clearance from its slot, not from
 * a circle as wide as the slot is long: a track may pass along its side as close as across a round
 * hole of its width.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, checkClearance, copperItems, parseBoard, projectDesignRules } from "../src/index.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pad = (ref: string, x: number, y: number, n: number) =>
  `(footprint "T:Pad" (layer "F.Cu") (uuid "${uuid(n)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 0) (layer "F.SilkS") (uuid "${uuid(n + 1)}") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at 0 0) (size 0.4 0.4) (layers "F.Cu") (net "S") (uuid "${uuid(n + 2)}")))`;
// A 0.6 × 1.7 mm slot along x at (30, 30) in a 0.8 × 1.9 mm plated tab of GND (turned 90°, as a
// connector's footprint has it); two pads of S 0.75 mm beside its middle line, 10 mm apart. On one
// layer, with the slot's copper 0.25 mm and its hole 0.35 mm from a 0.2 mm track between them.
const text = (y: number) => `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (5 "F.SilkS" user))
  (footprint "T:Tab" (layer "F.Cu") (uuid "${uuid(1)}") (at 30 30 90) (property "Reference" "J1" (at 0 0 90) (layer "F.SilkS") (uuid "${uuid(2)}") (effects (font (size 1 1) (thickness 0.15))))
    (pad "SH" thru_hole oval (at 0 0 90) (size 0.8 1.9) (drill oval 0.6 1.7) (layers "*.Cu") (net "GND") (uuid "${uuid(3)}")))
  ${pad("TP1", 25, y, 10)} ${pad("TP2", 35, y, 20)}
  (gr_rect (start 20 20) (end 40 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const rules = projectDesignRules(JSON.stringify({
  board: { design_settings: { rules: { min_hole_clearance: 0.25, min_hole_to_hole: 0.25 } } },
  net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }] },
}));

describe("a slotted hole", () => {
  it("lets a track pass along its side at the hole clearance", () => {
    const board = parseBoard(text(30.75));
    const slot = board.footprints[0]!.pads[0]!;
    expect(slot.drillSize).toBeDefined();
    const r = autorouteConnection(board, rules, { from: { x: 25, y: 30.75 }, to: { x: 35, y: 30.75 }, net: "S" }, copperItems(board), false);
    expect(r).toBeDefined();
    expect(r!.vias).toEqual([]);
    // Straight along the slot: nothing takes it further out than the line between the pads.
    for (const p of r!.runs.flatMap((run) => run.points)) expect(Math.abs(p.y - 30.75)).toBeLessThan(0.11);
    const tracks = r!.runs.flatMap((run, i) => run.points.slice(1).map((p, k) => `(segment (start ${run.points[k]!.x} ${run.points[k]!.y}) (end ${p.x} ${p.y}) (width 0.2) (layer "${run.layer}") (net "S") (uuid "${uuid(50 + 10 * i + k)}"))`));
    expect(checkClearance(parseBoard(text(30.75).replace(/\)\s*$/, ` ${tracks.join(" ")})`)), rules)).toEqual([]);
  });
});
