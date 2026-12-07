/**
 * A design spec's stackup (board.stackup) and its net classes' impedances: the widths they come to on
 * the stackup, and the build-up a board's stackup is.
 */
import { describe, expect, it } from "vitest";
import { boardRoot, checkDesignSpec, impedanceStackup, knownStackup, microstripZ0, microstripZdiff, newProject, parseBoard, setCopperLayerCount, setStackup, specImpedanceClasses, specStackup, STACKUPS, type DesignLibraries, type DesignSpec } from "../src/index.js";
import { parse, serialize } from "@crossprobe/kicad-sexpr";

describe("board.stackup and netClasses[].impedance", () => {
  it("a 50 ohm track on each JLCPCB 4-layer build-up, and on 1.6 mm FR4", () => {
    const width = (b: Parameters<typeof specImpedanceClasses>[0]) => specImpedanceClasses({ ...b, netClasses: [{ nets: ["RF"], impedance: 50 }] });
    const thick = width({ layers: 4, stackup: "JLC04161H-7628" });
    const thin = width({ layers: 4, stackup: "JLC04161H-3313" });
    // As JLCPCB's calculator has them, to a few hundredths of a mm.
    expect(thick.results[0]!.trackWidth).toBeCloseTo(0.36, 1);
    expect(thin.results[0]!.trackWidth).toBeCloseTo(0.17, 1);
    expect(thin.classes).toEqual([{ nets: ["RF"], trackWidth: thin.results[0]!.trackWidth }]);
    expect(microstripZ0(thin.results[0]!.trackWidth!, 0.0994, 4.1)).toBeCloseTo(50, 0);
    // Without one: JLC04161H-7628 on 4 layers, 1.6 mm FR4 on 2 (where 50 ohm is almost 3 mm wide).
    expect(width({ layers: 4 }).stackup).toBe("JLC04161H-7628");
    expect(width({}).stackup).toBe("1.6 mm FR4");
    expect(width({}).results[0]!.trackWidth).toBeGreaterThan(2.5);
  });

  it("a pair's width for its gap, the clearance when it gives none", () => {
    const r = specImpedanceClasses({ layers: 4, stackup: "JLC04161H-3313", rules: { clearance: 0.15 }, netClasses: [{ nets: ["USB_DP", "USB_DM"], diffImpedance: 90 }, { nets: ["ETH_*"], diffImpedance: 100, diffPairGap: 0.2 }] });
    expect(r.classes[0]).toMatchObject({ diffPairGap: 0.15 });
    expect(r.classes[1]).toMatchObject({ diffPairGap: 0.2 });
    expect(r.classes.every((c) => c.diffImpedance === undefined)).toBe(true);
    expect(microstripZdiff(r.results[0]!.diffPairWidth!, 0.15, 0.0994, 4.1)).toBeCloseTo(90, 0);
    expect(microstripZdiff(r.results[1]!.diffPairWidth!, 0.2, 0.0994, 4.1)).toBeCloseTo(100, 0);
  });

  it("the stackup the spec names, else its copper weights", () => {
    expect(specStackup({ layers: 4, stackup: "JLC04161H-3313" })).toBe(STACKUPS["JLC04161H-3313"]);
    expect(specStackup({ layers: 2, copper: { outer: 2 } })?.copper).toEqual([0.07, 0.07]);
    expect(impedanceStackup({ layers: 2, copper: { outer: 2 } }).name).toMatch(/copper weights/);
  });

  it("what the spec check says", () => {
    const libs: DesignLibraries = { symbol: () => undefined, footprint: () => undefined };
    const spec = (board: Record<string, unknown>) => ({ name: "z", board: { width: 20, height: 20, ...board }, parts: [] }) as unknown as DesignSpec;
    const says = (board: Record<string, unknown>) => checkDesignSpec(spec(board), libs).join("\n");
    expect(says({ layers: 4, stackup: "JLC9" })).toMatch(/"board.stackup" is one of "JLC04161H-7628", "JLC04161H-3313"/);
    expect(says({ stackup: "JLC04161H-7628" })).toMatch(/has 4 copper layers; the board has 2/);
    expect(says({ layers: 4, stackup: "JLC04161H-7628", copper: { outer: 2 } })).toMatch(/leave out "board.copper"/);
    expect(says({ netClasses: [{ nets: ["RF"], impedance: 50, trackWidth: 0.3 }] })).toMatch(/"impedance" sets the track width/);
    expect(says({ netClasses: [{ nets: ["RF"], impedance: 500 }] })).toMatch(/"impedance" is in ohms, 20 to 150/);
    expect(says({ netClasses: [{ nets: ["D_P", "D_N"], diffImpedance: 90, diffPairWidth: 0.2 }] })).toMatch(/"diffImpedance" sets the pair's width/);
    // A class with only an impedance sets enough.
    expect(says({ layers: 4, netClasses: [{ nets: ["RF"], impedance: 50 }] })).not.toMatch(/sets none of/);
    // Out of reach: 20 ohm needs a track wider than 10 mm on 1.6 mm FR4.
    expect(says({ netClasses: [{ nets: ["RF"], impedance: 20 }] })).toMatch(/20 ohm is out of reach on 1.6 mm FR4/);
  });

  it("what the spec check says about a via fence", () => {
    const libs: DesignLibraries = { symbol: () => undefined, footprint: () => undefined };
    const spec = (board: Record<string, unknown>) => ({ name: "z", board: { width: 20, height: 20, ...board }, parts: [{ ref: "R1", symbol: "Device:R", value: "1k", pins: { "1": "RF", "2": "GND" } }] }) as unknown as DesignSpec;
    const says = (board: Record<string, unknown>) => checkDesignSpec(spec(board), libs).join("\n");
    // A class with only a fence sets enough.
    expect(says({ netClasses: [{ nets: ["RF"], viaFence: {} }] })).not.toMatch(/sets none of|viaFence/);
    expect(says({ netClasses: [{ nets: ["RF"], viaFence: { pitch: 0.1 } }] })).toMatch(/"viaFence.pitch" is the distance between the vias, mm, 0.5 to 10/);
    expect(says({ netClasses: [{ nets: ["RF"], viaFence: { offset: 0 } }] })).toMatch(/"viaFence.offset" is the distance from the track's centre line/);
    expect(says({ netClasses: [{ nets: ["RF"], viaFence: true }] })).toMatch(/"viaFence" is an object/);
    expect(says({ netClasses: [{ nets: ["RF"], viaFence: { net: "AGND" } }] })).toMatch(/"viaFence" names AGND, which no pin is on/);
    expect(says({ pour: null, netClasses: [{ nets: ["RF"], viaFence: {} }] })).toMatch(/"board.pour" is null: name the fence's net/);
  });

  it("names the build-up a board's stackup is", () => {
    const { files } = newProject("s");
    const doc = parse(files["s.kicad_pcb"]!);
    setCopperLayerCount(boardRoot(doc), 4);
    expect(knownStackup(parseBoard(serialize(doc)))).toBeUndefined();
    setStackup(boardRoot(doc), STACKUPS["JLC04161H-3313"]!);
    expect(knownStackup(parseBoard(serialize(doc)))).toBe("JLC04161H-3313");
    setStackup(boardRoot(doc), STACKUPS["JLC04161H-7628"]!);
    expect(knownStackup(parseBoard(serialize(doc)))).toBe("JLC04161H-7628");
  });
});
