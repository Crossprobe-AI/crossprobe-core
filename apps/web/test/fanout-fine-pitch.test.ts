/**
 * Fan-out to the pours (Route all's first step) on a fine-pitch part: a ground pin beside the part's
 * own ground exposed pad is joined into that pad, and two pins of a plane's net side by side share
 * one via, placed off the straight way out of the signal pins next to them. A via straight out from
 * every such pin would take its neighbours' way out.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, checkClearance, copperItems, parseBoard, projectDesignRules } from "@crossprobe/kicad-model";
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
    // Pins 3 and 6 leave straight down: the via's ring keeps their track and its clearance free.
    for (const n of [3, 6]) expect(Math.abs(vias[0]!.at.x - pin(n).at.x)).toBeGreaterThanOrEqual(0.1 + 0.2 + 0.3 - 1e-6);
    expect(checkClearance(board, projectDesignRules(pro))).toEqual([]);
  });
});

// An HTSSOP's row near its end: 0.4 × 1.55 mm pins at 0.65 mm pitch pointing down, pin 3 the plane's
// net P between pins of a 0.4 mm class (W), the exposed pad (another net) behind the row, and a
// resistor's pad straight in front of it. No spot for the net's 0.6 mm via keeps both of P's
// neighbours' ways out; the smallest via the board's rules allow (0.5 mm, KiCad's default minimum)
// fits straight out of P, between them.
describe("fan-out between two pins of a wide net, with a part in front", () => {
  const wnets = ["W1", "W2", "P", "W4", "W5"];
  const row = wnets.map((n, k) => `(pad "${k + 1}" smd rect (at ${-2.6 + k * 0.65} 2.9) (size 0.4 1.55) (layers "F.Cu") (net "${n}"))`).join(" ");
  const hpcb = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (footprint "T:HTSSOP" (layer "F.Cu") (uuid "${uuid(11)}") (at 30 30) ${text("U1")} ${row} (pad "6" smd rect (at 0 0) (size 6.2 2.75) (layers "F.Cu") (net "G")))
  (footprint "T:R" (layer "F.Cu") (uuid "${uuid(12)}") (at 29.3 35.3) ${text("R1")} (pad "1" smd rect (at 0 0) (size 2.5 1) (layers "F.Cu") (net "N")))
  ${zone("P", 13, 0, box(22, 22, 38, 38))}
  (gr_rect (start 20 20) (end 40 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
  const hpro = JSON.stringify({
    board: { design_settings: { rules: { min_track_width: 0.15 } } },
    net_settings: {
      classes: [
        { name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 },
        { name: "Wide", clearance: 0.2, track_width: 0.4, via_diameter: 0.6, via_drill: 0.3 },
      ],
      netclass_patterns: [{ pattern: "W*", netclass: "Wide" }],
    },
  });
  const board = parseBoard(new Editor().apply({ [FILE]: hpcb, "board.kicad_pro": hpro }, [{ op: "stitchPours", file: FILE, fanout: true, every: ["P"] }])[FILE]!);
  const pin = (n: number) => board.footprints[0]!.pads.find((p) => p.number === String(n))!;

  it("keeps the way out of both neighbours and of every pin further along", () => {
    const vias = board.vias.filter((v) => v.net === "P");
    expect(vias).toHaveLength(1);
    expect(vias[0]!.size).toBeCloseTo(0.5, 6);
    // A neighbour's way out: its 0.4 mm track and 0.2 mm clearance, straight down; then the via's ring.
    const clear = (n: number) => Math.abs(vias[0]!.at.x - pin(n).at.x) >= 0.2 + 0.2 + vias[0]!.size / 2 - 1e-6 || vias[0]!.at.y < pin(n).at.y;
    expect([1, 2, 4, 5].every(clear)).toBe(true);
    expect(checkClearance(board, projectDesignRules(hpro))).toEqual([]);
  });
});

// A stepper driver's HTSSOP turned so its rows run along x (0.4 × 1.55 mm pins, long in y, 0.65 mm
// pitch), with thermal vias in its exposed pad (small pads, more of them than pins, which make every
// pin look big beside them). On its top row the motor supply VS sits between the sense output BRA and the
// motor output A2, both 0.4 mm tracks, and the sense resistor's pad stands in front of BRA, so close to
// VS's line that a track straight out of VS's middle can't pass it. VS's pin is about as far from the
// part's middle along x as along y: its way out is along its length (y), not the nearer axis.
const tNets = ["S1", "BRA", "VS", "A2", "GND", "S6"];
const tTop = tNets.map((n, k) => `(pad "${k + 1}" smd roundrect (at ${(k - 6.5) * 0.65} -2.875) (size 0.4 1.55) (layers "F.Cu") (roundrect_rratio 0.25) (net "${n}"))`).join(" ");
const tBottom = tNets.map((_, k) => `(pad "${k + 7}" smd roundrect (at ${(k - 6.5) * 0.65} 2.875) (size 0.4 1.55) (layers "F.Cu") (roundrect_rratio 0.25) (net "B${k}"))`).join(" ");
const tVias = [-1.5, -0.5, 0.5, 1.5].flatMap((i) => [-1.5, -0.5, 0.5, 1.5].map((j) => `(pad "13" thru_hole circle (at ${i * 1.2} ${j * 0.6}) (size 0.3 0.3) (drill 0.2) (layers "*.Cu") (net "GND")) (pad "13" smd rect (at ${i * 1.2} ${j * 0.6}) (size 0.3 0.3) (layers "B.Cu") (net "GND"))`)).join(" ");
const tTargets = ["S1", "A2", "S6"].map((n, k) => `(footprint "T:J" (layer "F.Cu") (uuid "${uuid(20 + k)}") (at ${30 + (tNets.indexOf(n) - 6.5) * 0.65} 20) ${text(`J${k + 1}`)} (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "${n}")))`).join(" ");
const tPcb = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (footprint "T:HTSSOP" (layer "F.Cu") (uuid "${uuid(1)}") (at 30 30) ${text("U1")} ${tTop} ${tBottom} (pad "13" smd rect (at 0 0) (size 5.4 2.85) (layers "F.Cu") (net "GND")) ${tVias})
  (footprint "T:R1206" (layer "F.Cu") (uuid "${uuid(2)}") (at 25.5 24.7125) ${text("R1")} (pad "1" smd roundrect (at 0 0) (size 2.65 1.225) (layers "F.Cu") (roundrect_rratio 0.2) (net "BRA")))
  ${tTargets}
  ${zone("VS", 3, 0, box(14, 14, 46, 46))}
  (gr_rect (start 12 12) (end 48 48) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const tPro = JSON.stringify({
  board: { design_settings: { rules: { min_track_width: 0.15 } } },
  net_settings: {
    classes: [
      { name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 },
      { name: "Motor", clearance: 0.2, track_width: 0.4, via_diameter: 0.6, via_drill: 0.3 },
    ],
    netclass_patterns: [{ netclass: "Motor", pattern: "A2" }, { netclass: "Motor", pattern: "BRA" }],
  },
});

describe.each([
  ["with the sense resistor in front of its neighbour", tPcb],
  ["with nothing in front", tPcb.replace(/\(footprint "T:R1206"[^\n]*\n/, "")],
])("fan-out of a supply pin on a part with thermal vias, %s", (_, pcb) => {
  const board = parseBoard(new Editor().apply({ [FILE]: pcb, "board.kicad_pro": tPro }, [{ op: "stitchPours", file: FILE, fanout: true }])[FILE]!);
  const rules = projectDesignRules(tPro);
  const pin = (net: string) => board.footprints[0]!.pads.find((p) => p.net === net)!;

  it("leaves the outputs on either side their ways out at their width, and keeps the board's rules", () => {
    const vias = board.vias.filter((v) => v.net === "VS");
    expect(vias).toHaveLength(1);
    // In neither neighbour's way out: its 0.4 mm track and the clearance either side, up to 1.5 mm
    // past its pin.
    const v = vias[0]!.at;
    for (const net of ["BRA", "A2"]) {
      const p = pin(net).at;
      const lane = { x0: p.x - 0.4, x1: p.x + 0.4, y0: p.y - 0.775 - 1.5, y1: p.y };
      expect(Math.hypot(Math.max(0, lane.x0 - v.x, v.x - lane.x1), Math.max(0, lane.y0 - v.y, v.y - lane.y1)), net).toBeGreaterThanOrEqual(0.3 - 1e-6);
    }
    for (const net of ["S1", "BRA", "A2", "S6"]) {
      const to = board.footprints.find((f) => f.reference !== "U1" && f.pads[0]!.net === net)?.pads[0]!.at;
      if (!to) continue; // BRA, with no resistor
      expect(autorouteConnection(board, rules, { from: pin(net).at, to, net }, copperItems(board)), net).toBeDefined();
    }
    expect(checkClearance(board, rules)).toEqual([]);
  });
});

// A supply pin between two 0.4 mm outputs at 0.65 mm pitch, with nothing in front: the net's 0.6 mm
// via has no spot beside the pin out of both outputs' ways, so the fan-out takes the smallest via the
// board's rules allow (0.5 mm) there, rather than one further out where the outputs turn off.
describe("fan-out between two pins of a wide net, with a smaller via", () => {
  const wnets = ["W1", "W2", "P", "W4", "W5"];
  const row = wnets.map((n, k) => `(pad "${k + 1}" smd rect (at ${-1.3 + k * 0.65} 2.9) (size 0.4 1.55) (layers "F.Cu") (net "${n}"))`).join(" ");
  const ends = wnets.filter((n) => n !== "P").map((n, k) => `(footprint "T:TP" (layer "F.Cu") (uuid "${uuid(30 + k)}") (at ${25 + 3 * k} 37) ${text(`TP${k + 1}`)} (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "${n}")))`).join(" ");
  const spcb = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (footprint "T:HTSSOP" (layer "F.Cu") (uuid "${uuid(21)}") (at 30 30) ${text("U1")} ${row} (pad "6" smd rect (at 0 0) (size 6.2 2.75) (layers "F.Cu") (net "G")))
  ${ends}
  ${zone("P", 22, 0, box(22, 22, 38, 38))}
  (gr_rect (start 20 20) (end 40 40) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
  const spro = JSON.stringify({
    board: { design_settings: { rules: { min_track_width: 0.15, min_via_diameter: 0.5, min_through_hole_diameter: 0.2, min_via_annular_width: 0.1 } } },
    net_settings: {
      classes: [
        { name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 },
        { name: "Wide", clearance: 0.2, track_width: 0.4, via_diameter: 0.6, via_drill: 0.3 },
      ],
      netclass_patterns: [{ pattern: "W*", netclass: "Wide" }],
    },
  });
  const board = parseBoard(new Editor().apply({ [FILE]: spcb, "board.kicad_pro": spro }, [{ op: "stitchPours", file: FILE, fanout: true, every: ["P"] }])[FILE]!);
  const rules = projectDesignRules(spro);
  const pin = (net: string) => board.footprints[0]!.pads.find((p) => p.net === net)!;

  it("puts a 0.5 mm via beside the pin, out of both outputs' ways", () => {
    const vias = board.vias.filter((v) => v.net === "P");
    expect(vias).toHaveLength(1);
    const v = vias[0]!;
    expect(v.size).toBeCloseTo(0.5, 6);
    expect(v.drill).toBeCloseTo(0.3, 6);
    // Within 1.5 mm of the pin's middle, not past the outputs' ways out.
    expect(Math.hypot(v.at.x - pin("P").at.x, v.at.y - pin("P").at.y)).toBeLessThanOrEqual(1.5 + 1e-6);
    for (const net of ["W2", "W4"]) {
      const p = pin(net).at;
      const lane = { x0: p.x - 0.4, x1: p.x + 0.4, y0: p.y, y1: p.y + 0.775 + 1.5 };
      expect(Math.hypot(Math.max(0, lane.x0 - v.at.x, v.at.x - lane.x1), Math.max(0, lane.y0 - v.at.y, v.at.y - lane.y1)), net).toBeGreaterThanOrEqual(0.25 - 1e-6);
    }
    expect(checkClearance(board, rules)).toEqual([]);
  });

  it("leaves the outputs beside it their way to the rest of their nets", () => {
    for (const net of ["W2", "W4"]) {
      const to = board.footprints.find((f) => f.reference !== "U1" && f.pads[0]!.net === net)!.pads[0]!.at;
      expect(autorouteConnection(board, rules, { from: pin(net).at, to, net }, copperItems(board)), net).toBeDefined();
    }
  });
});
