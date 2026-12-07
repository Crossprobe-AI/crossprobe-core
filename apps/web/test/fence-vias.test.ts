/**
 * A via fence: vias of the ground on both sides of a net's tracks, the offset from the centre line and
 * about the pitch apart, where the ground is poured on two layers, clear of other copper; one via
 * where two tracks' fences meet at a bend; none without a second pour.
 */
import { describe, expect, it } from "vitest";
import { checkClearance, parseBoard, projectDesignRules, type Board } from "@crossprobe/kicad-model";
import { Editor } from "../src/edit/ops";

const FILE = "board.kicad_pcb";
const uuid = (k: number) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const outline = "(pts (xy 10 10) (xy 50 10) (xy 50 40) (xy 10 40))";
const zone = (layer: string, k: number) =>
  `(zone (net "GND") (layer "${layer}") (uuid "${uuid(k)}") (hatch edge 0.5) (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon ${outline}))`;
const pad = (ref: string, x: number, y: number, net: string, k: number) =>
  `(footprint "T:Pad" (layer "F.Cu") (uuid "${uuid(k)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15)))) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "${net}")))`;
// An RF line on F.Cu: right along y = 20 from a pad at x 14 to x 40, then down to a pad at y 34.
const pcb = (zones: string) => `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  ${pad("J1", 14, 20, "RF", 1)} ${pad("U1", 40, 34, "RF", 2)} ${pad("P1", 25, 30, "GND", 3)}
  (segment (start 14 20) (end 40 20) (width 0.36) (layer "F.Cu") (net "RF") (uuid "${uuid(4)}"))
  (segment (start 40 20) (end 40 34) (width 0.36) (layer "F.Cu") (net "RF") (uuid "${uuid(5)}"))
  ${zones}
  (gr_rect (start 10 10) (end 50 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const pro = JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 }] } });

const fenced = (zones: string, opts: { pitch?: number; offset?: number } = {}): Board =>
  parseBoard(
    new Editor().apply({ [FILE]: pcb(zones), "board.kicad_pro": pro }, [
      { op: "refillZones", file: FILE },
      { op: "fenceVias", file: FILE, net: "RF", fenceNet: "GND", ...opts },
      { op: "refillZones", file: FILE },
    ])[FILE]!,
  );

describe("via fence", () => {
  it("lines both sides of the track at the offset, about the pitch apart, clear of other copper", () => {
    const board = fenced(zone("F.Cu", 10) + zone("B.Cu", 11), { pitch: 1.5, offset: 1 });
    expect(board.vias.length).toBeGreaterThan(20);
    expect(board.vias.every((v) => v.net === "GND")).toBe(true);
    // Along the straight run (away from the pads and the bend): a row 1 mm above and one 1 mm below.
    const run = board.vias.filter((v) => v.at.x > 17 && v.at.x < 37);
    const above = run.filter((v) => Math.abs(v.at.y - 19) < 1e-3).map((v) => v.at.x).sort((a, b) => a - b);
    const below = run.filter((v) => Math.abs(v.at.y - 21) < 1e-3).map((v) => v.at.x).sort((a, b) => a - b);
    expect(above.length).toBeGreaterThan(10);
    expect(below.length).toBe(above.length);
    for (let k = 1; k < above.length; k++) expect(above[k]! - above[k - 1]!).toBeCloseTo(26 / 17, 2);
    // Along the vertical run too.
    expect(board.vias.filter((v) => Math.abs(v.at.x - 41) < 1e-3 && v.at.y > 23 && v.at.y < 31).length).toBeGreaterThan(3);
    // At the bend the two fences meet without doubling up: no two vias closer than 0.6 of the pitch.
    const gaps = board.vias.flatMap((v, i) => board.vias.slice(i + 1).map((w) => Math.hypot(v.at.x - w.at.x, v.at.y - w.at.y)));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0.9);
    // Both turn the corner: the outside one ends 1 mm from it on each run.
    expect(board.vias.some((v) => Math.hypot(v.at.x - 40, v.at.y - 19) < 1e-3)).toBe(true);
    expect(board.vias.some((v) => Math.hypot(v.at.x - 41, v.at.y - 20) < 1e-3)).toBe(true);
    // None on the GND pad.
    expect(board.vias.some((v) => Math.abs(v.at.x - 25) < 0.5 + 0.3 && Math.abs(v.at.y - 30) < 0.5 + 0.3)).toBe(false);
    expect(checkClearance(board, projectDesignRules(pro))).toEqual([]);
  });

  it("by default stands the via's ring the clearance off the track's edge", () => {
    const board = fenced(zone("F.Cu", 10) + zone("B.Cu", 11));
    // 0.18 (half the track) + 0.2 (clearance) + 0.3 (half the via) = 0.68, rounded up to 0.7.
    const run = board.vias.filter((v) => v.at.x > 17 && v.at.x < 37);
    expect(run.length).toBeGreaterThan(20);
    expect(run.every((v) => Math.abs(Math.abs(v.at.y - 20) - 0.7) < 1e-3)).toBe(true);
    expect(checkClearance(board, projectDesignRules(pro))).toEqual([]);
  });

  it("is none where the ground is poured on one layer only", () => {
    expect(fenced(zone("B.Cu", 11)).vias).toEqual([]);
  });
});
