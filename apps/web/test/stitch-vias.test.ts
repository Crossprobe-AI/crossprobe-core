/**
 * Stitching vias: a net poured on both layers gets vias on a grid where the two pours overlap, clear
 * of other nets' copper and pads, within an area when one is given; a net poured on one layer gets
 * none.
 */
import { describe, expect, it } from "vitest";
import { checkClearance, parseBoard, projectDesignRules } from "@crossprobe/kicad-model";
import { Editor } from "../src/edit/ops";

const FILE = "board.kicad_pcb";
const uuid = (k: number) => `00000000-0000-4000-8000-${String(k).padStart(12, "0")}`;
const outline = "(pts (xy 20 10) (xy 40 10) (xy 40 30) (xy 20 30))";
const zone = (net: string, layer: string, k: number) =>
  `(zone (net "${net}") (layer "${layer}") (uuid "${uuid(k)}") (hatch edge 0.5) (connect_pads yes (clearance 0.2)) (min_thickness 0.2) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon ${outline}))`;
const pad = (ref: string, x: number, y: number, net: string, k: number) =>
  `(footprint "T:Pad" (layer "F.Cu") (uuid "${uuid(k)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 -3 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15)))) (pad "1" smd rect (at 0 0) (size 3 3) (layers "F.Cu") (net "${net}")))`;
const pcb = (zones: string) => `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  ${pad("P1", 30, 15, "SIG", 1)} ${pad("P2", 25, 25, "GND", 2)}
  (segment (start 20.5 20) (end 39.5 20) (width 0.25) (layer "B.Cu") (net "SIG") (uuid "${uuid(3)}"))
  ${zones}
  (gr_rect (start 20 10) (end 40 30) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const pro = JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 }] } });

const stitched = (zones: string, area?: { x0: number; y0: number; x1: number; y1: number }) => {
  const files = new Editor().apply({ [FILE]: pcb(zones), "board.kicad_pro": pro }, [
    { op: "refillZones", file: FILE },
    { op: "stitchVias", file: FILE, net: "GND", pitch: 2, ...(area ? { area } : {}) },
    { op: "refillZones", file: FILE },
  ]);
  return parseBoard(files[FILE]!);
};

describe("stitching vias", () => {
  it("join a net's pours on two layers, on a grid, clear of other copper", () => {
    const board = stitched(zone("GND", "F.Cu", 10) + zone("GND", "B.Cu", 11));
    expect(board.vias.length).toBeGreaterThan(20);
    expect(board.vias.every((v) => v.net === "GND")).toBe(true);
    // None on the SIG track or its pad, nor on the GND pad (no via in a pad).
    expect(board.vias.some((v) => Math.abs(v.at.y - 20) < 0.3 + 0.125 + 0.2)).toBe(false);
    expect(board.vias.some((v) => Math.abs(v.at.x - 30) < 1.5 + 0.3 && Math.abs(v.at.y - 15) < 1.5 + 0.3)).toBe(false);
    expect(board.vias.some((v) => Math.abs(v.at.x - 25) < 1.5 + 0.3 && Math.abs(v.at.y - 25) < 1.5 + 0.3)).toBe(false);
    expect(checkClearance(board, projectDesignRules(pro))).toEqual([]);
  });

  it("stay in the area given", () => {
    const board = stitched(zone("GND", "F.Cu", 10) + zone("GND", "B.Cu", 11), { x0: 32, y0: 22, x1: 38, y1: 28 });
    expect(board.vias.length).toBeGreaterThan(0);
    expect(board.vias.every((v) => v.at.x >= 32 && v.at.x <= 38 && v.at.y >= 22 && v.at.y <= 28)).toBe(true);
  });

  it("are none for a net poured on one layer", () => {
    expect(stitched(zone("GND", "F.Cu", 10)).vias).toEqual([]);
  });
});
