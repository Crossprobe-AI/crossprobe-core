/**
 * Stitch to pours, with two poured nets: each net's fan-out (a via beside each pad, and its stub) is
 * made on the board as the nets before it left it, so it keeps clear of their vias and stubs.
 */
import { describe, expect, it } from "vitest";
import { checkClearance, parseBoard, projectDesignRules } from "@crossprobe/kicad-model";
import { Editor } from "../src/edit/ops";

const FILE = "board.kicad_pcb";
const uuid = (k: number) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
// Rows of 0402 capacitors, GND and +3V3, close together: the fan-outs of the two nets meet between them.
const caps: string[] = [];
let k = 10;
for (let row = 0; row < 4; row++)
  for (let col = 0; col < 8; col++) {
    const x = 22 + col * 1.6, y = 22 + row * 1.3;
    caps.push(`(footprint "T:C0402" (layer "F.Cu") (uuid "${uuid(k++)}") (at ${x} ${y} ${(row + col) % 2 ? 90 : 0})
      (property "Reference" "C${k}" (at 0 -1 0) (layer "F.SilkS") (effects (font (size 0.5 0.5) (thickness 0.1))))
      (pad "1" smd roundrect (at -0.48 0) (size 0.56 0.62) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (net "GND"))
      (pad "2" smd roundrect (at 0.48 0) (size 0.56 0.62) (layers "F.Cu" "F.Mask" "F.Paste") (roundrect_rratio 0.25) (net "+3V3")))`);
  }
const plane = (net: string, layer: string, n: number) =>
  `(zone (net "${net}") (layer "${layer}") (uuid "${uuid(n)}") (hatch edge 0.5) (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
    (polygon (pts (xy 20 20) (xy 40 20) (xy 40 30) (xy 20 30))) (filled_polygon (layer "${layer}") (pts (xy 20 20) (xy 40 20) (xy 40 30) (xy 20 30))))`;
const pcb = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  ${caps.join("\n  ")}
  ${plane("GND", "In1.Cu", 1)} ${plane("+3V3", "In2.Cu", 2)}
  (gr_rect (start 19 19) (end 41 31) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const pro = JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.15, track_width: 0.15, via_diameter: 0.45, via_drill: 0.2 }] } });

describe("stitch to pours, two nets", () => {
  it("each net's vias and stubs keep clear of the other's", () => {
    const changed = new Editor().apply({ [FILE]: pcb, "board.kicad_pro": pro }, [{ op: "stitchPours", file: FILE, fanout: true }]);
    const board = parseBoard(changed[FILE]!);
    expect(new Set(board.vias.map((v) => v.net))).toEqual(new Set(["GND", "+3V3"]));
    const bad = checkClearance(board, projectDesignRules(pro)).filter((c) => !c.items.some((i) => i.kind === "zone"));
    expect(bad).toEqual([]);
  });
});
