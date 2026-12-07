/**
 * Working voltages: IPC-2221's spacing, the net classes a spec's voltages make, and the clearance a
 * custom rule sets over a rule area, which the router keeps as the checker does.
 */
import { describe, expect, it } from "vitest";
import { areaClearances, checkDesignSpec, copperItems, parseBoard, parseDru, projectDesignRules, routeConnection, specVoltageClasses, trackConflicts, voltageClearance, type DesignLibraries, type DesignSpec } from "../src/index.js";

describe("IPC-2221 spacing", () => {
  it("bare outer copper and inner layers, by the volts between the conductors", () => {
    expect([5, 30, 31, 48, 100, 150, 151, 230, 300, 400, 500].map((v) => voltageClearance(v))).toEqual([0.1, 0.1, 0.6, 0.6, 0.6, 0.6, 1.25, 1.25, 1.25, 2.5, 2.5]);
    expect([12, 48, 120, 400].map((v) => voltageClearance(v, "inner"))).toEqual([0.05, 0.1, 0.2, 0.25]);
    // Beyond the table, by the volt.
    expect(voltageClearance(600)).toBe(3);
  });
});

describe("board.voltages", () => {
  it("a class per voltage, with the width a current or trackWidths gives and the rules of the net's own class", () => {
    const b = {
      voltages: { VBUS: 48, "PH_*": 48, HV_IN: 230 },
      currents: { VBUS: 4 },
      trackWidths: [{ nets: ["PH_A"], width: 0.25 }],
      netClasses: [{ nets: ["HV_IN"], viaDiameter: 1, viaDrill: 0.5, clearance: 2 }],
    };
    expect(specVoltageClasses(b, ["VBUS", "PH_A", "PH_B", "GND", "HV_IN"], 0.2)).toEqual([
      { nets: ["VBUS"], trackWidth: 2.05, clearance: 0.6, volts: 48 },
      { nets: ["PH_A"], trackWidth: 0.25, clearance: 0.6, volts: 48 },
      { nets: ["PH_B"], clearance: 0.6, volts: 48 },
      // The class's own clearance is more than 1.25 mm: it stays.
      { nets: ["HV_IN"], viaDiameter: 1, viaDrill: 0.5, clearance: 2, volts: 230 },
    ]);
    expect(specVoltageClasses({}, ["VBUS"])).toEqual([]);
  });

  it("a voltage is more than 0 and at most 500 V", () => {
    const libs: DesignLibraries = { symbol: () => undefined, footprint: () => undefined };
    const spec = (voltages: unknown) => ({ name: "v", board: { width: 20, height: 20, voltages }, parts: [] }) as unknown as DesignSpec;
    expect(checkDesignSpec(spec({ VBUS: 0 }), libs)).toContainEqual(expect.stringMatching(/"board.voltages": "VBUS" needs a working voltage in volts/));
    expect(checkDesignSpec(spec([48]), libs)).toContainEqual(expect.stringMatching(/"board.voltages" maps net names to volts/));
  });
});

// Three pads at 1 mm pitch, 0.2 mm apart: SIG between two 48 V pads, which ask for 0.6 mm.
const BOARD = `(kicad_pcb (version 20240108) (generator "test")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") (net 1 "HV") (net 2 "SIG")
  (footprint "Test:J1" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000001") (at 4 5)
    (property "Reference" "J1" (at 0 -3) (layer "F.SilkS") (uuid "00000000-0000-0000-0000-000000000011"))
    (pad "1" thru_hole rect (at 0 -1) (size 0.8 0.8) (drill 0.4) (layers "*.Cu" "*.Mask") (net 1 "HV") (uuid "00000000-0000-0000-0000-000000000101"))
    (pad "2" thru_hole circle (at 0 0) (size 0.8 0.8) (drill 0.4) (layers "*.Cu" "*.Mask") (net 2 "SIG") (uuid "00000000-0000-0000-0000-000000000102"))
    (pad "3" thru_hole circle (at 0 1) (size 0.8 0.8) (drill 0.4) (layers "*.Cu" "*.Mask") (net 1 "HV") (uuid "00000000-0000-0000-0000-000000000103")))
  (footprint "Test:J2" (layer "F.Cu") (uuid "00000000-0000-0000-0000-000000000002") (at 16 5)
    (property "Reference" "J2" (at 0 -3) (layer "F.SilkS") (uuid "00000000-0000-0000-0000-000000000012"))
    (pad "1" thru_hole circle (at 0 0) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask") (net 2 "SIG") (uuid "00000000-0000-0000-0000-000000000201")))
  (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "00000000-0000-0000-0000-000000000301") (name "J1 own spacing")
    (hatch edge 0.5) (connect_pads (clearance 0)) (min_thickness 0.25)
    (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour allowed) (footprints allowed))
    (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
    (polygon (pts (xy 3 3.5) (xy 5 3.5) (xy 5 6.5) (xy 3 6.5))))
  (gr_rect (start 0 0) (end 20 10) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000401")))
`;
const PRO = JSON.stringify({
  net_settings: {
    classes: [
      { name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 },
      { name: "HV_48V", clearance: 0.6, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 },
    ],
    netclass_patterns: [{ netclass: "HV_48V", pattern: "HV" }],
  },
});
const DRU = `(version 1)
(rule "J1 own spacing"
  (condition "A.intersectsArea('J1 own spacing') && B.intersectsArea('J1 own spacing')")
  (constraint clearance (min 0.2mm)))
(rule "Other" (condition "A.NetName == 'SIG'") (constraint clearance (min 0.3mm)))
`;

describe("a part's own spacing over a rule area", () => {
  const board = parseBoard(BOARD);
  const areas = areaClearances(parseDru(DRU), board.zones);

  it("the rule's area and clearance, from the custom rules of that form only", () => {
    expect(areas).toEqual([{ name: "J1 own spacing", box: { x0: 3, y0: 3.5, x1: 5, y1: 6.5 }, clearance: 0.2 }]);
  });

  it("the router leaves the pin between the 48 V pins only with the rule, and the result keeps it", () => {
    const rules = projectDesignRules(PRO);
    const req = { from: { x: 4, y: 5 }, to: { x: 16, y: 5 }, net: "SIG", layer: "F.Cu", width: 0.25 };
    expect(routeConnection(board, rules, req, copperItems(board))).toBeUndefined();
    const withArea = { ...rules, areas };
    const path = routeConnection(board, withArea, req, copperItems(board));
    expect(path).toBeDefined();
    const solid = copperItems(board).filter((it) => it.item.kind !== "zone");
    for (let k = 1; k < path!.length; k++) expect(trackConflicts(solid, withArea, { a: path![k - 1]!, b: path![k]!, width: 0.25, layer: "F.Cu", net: "SIG" })).toEqual([]);
    // Without the area, the same track is too close to the 48 V pads.
    expect(path!.some((_, k) => k > 0 && trackConflicts(solid, rules, { a: path![k - 1]!, b: path![k]!, width: 0.25, layer: "F.Cu", net: "SIG" }).length > 0)).toBe(true);
  });
});
