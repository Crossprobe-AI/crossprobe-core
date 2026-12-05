/**
 * Fan-out to the pours (Route all's first step) on a fine-pitch part: a ground pin beside the part's
 * own ground exposed pad is joined into that pad, and two pins of a plane's net side by side share
 * one via, placed off the straight way out of the signal pins next to them. A via straight out from
 * every such pin would take its neighbours' way out.
 */
import { describe, expect, it } from "vitest";
import { checkClearance, parseBoard, projectDesignRules } from "@crossprobe/kicad-model";
import { Editor } from "../src/edit/ops";

const FILE = "board.kicad_pcb";
const uuid = (k: number) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const text = (ref: string) => `(property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))`;
// A QFN's bottom row: six 0.25 × 0.8 mm pins at 0.5 mm pitch, 1.5 mm below the part's middle, and its
// exposed pad (GND). Pin 2 is GND, pins 4 and 5 the plane's net P, the rest signals.
const nets = ["N1", "GND", "N3", "P", "P", "N6"];
const pins = nets.map((n, k) => `(pad "${k + 1}" smd rect (at ${(k - 2.5) * 0.5} 1.5) (size 0.25 0.8) (layers "F.Cu") (net "${n}"))`).join(" ");
const ep = `(pad "7" smd rect (at 0 0) (size 3 1.6) (layers "F.Cu") (net "GND"))`;
const box = (x0: number, y0: number, x1: number, y1: number) => `(pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1}))`;
const zone = (net: string, k: number, priority: number, pts: string) =>
  `(zone (net "${net}") (layer "B.Cu") (uuid "${uuid(k)}") (priority ${priority}) (hatch edge 0.5) (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon ${pts}))`;
const pcb = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (footprint "T:QFN" (layer "F.Cu") (uuid "${uuid(1)}") (at 30 30) ${text("U1")} ${pins} ${ep})
  ${zone("GND", 2, 0, box(22, 22, 38, 38))}
  ${zone("P", 3, 1, box(22, 31, 38, 38))}
  (gr_rect (start 20 20) (end 40 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const pro = JSON.stringify({
  board: { design_settings: { rules: { min_track_width: 0.15 } } },
  net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }] },
});

describe("fan-out to the pours, on a fine-pitch part", () => {
  const board = parseBoard(new Editor().apply({ [FILE]: pcb, "board.kicad_pro": pro }, [{ op: "stitchPours", file: FILE, fanout: true, every: ["P"] }])[FILE]!);
  const pin = (n: number) => board.footprints[0]!.pads.find((p) => p.number === String(n))!;

  it("joins a ground pin into the part's ground exposed pad, with no via", () => {
    const at = pin(2).at;
    const track = board.tracks.find((t) => t.net === "GND" && Math.hypot(t.start.x - at.x, t.start.y - at.y) < 1e-6);
    expect(track?.end.y).toBeLessThanOrEqual(30 + 0.8); // inside the exposed pad
    expect(board.vias.filter((v) => v.net === "GND")).toEqual([]);
  });

  it("gives two plane pins side by side one via, off their neighbours' way out", () => {
    const vias = board.vias.filter((v) => v.net === "P");
    expect(vias).toHaveLength(1);
    // Pins 3 and 6 leave straight down: the via's ring keeps their pin width plus track and clearance free.
    for (const n of [3, 6]) expect(Math.abs(vias[0]!.at.x - pin(n).at.x)).toBeGreaterThanOrEqual(0.125 + 0.2 + 0.1 + 0.3 - 1e-6);
    expect(checkClearance(board, projectDesignRules(pro))).toEqual([]);
  });
});
