/** Kelvin connections in a design spec: a net tie at each sense pad of a shunt. */
import { describe, expect, it } from "vitest";
import { expandKelvin, expandRepeats, type DesignSpec } from "../src/index.js";

const shunt = (extra: Record<string, unknown> = {}) => ({ ref: "R1", symbol: "Device:R", value: "1m", footprint: "Resistor_SMD:R_2512_6332Metric", pins: { "1": "PH_A", "2": "GND" }, group: "Phase A", ...extra });
const spec = (parts: unknown[]): DesignSpec => ({ name: "k", board: { width: 50, height: 40 }, parts } as unknown as DesignSpec);

describe("Kelvin connections", () => {
  it("each sense pin gets a net tie beside its pad, joining its net to the sense net, and the key goes", () => {
    const r = expandKelvin(spec([shunt({ kelvin: { "1": "ISENSE_A_P", "2": "ISENSE_A_N" } }), { ref: "NT1", symbol: "Device:NetTie_2", value: "x", footprint: "NetTie:NetTie-2_SMD_Pad0.5mm", pins: { "1": "A", "2": "B" } }]));
    expect(r.problems).toEqual([]);
    expect(r.spec.parts[0]).not.toHaveProperty("kelvin");
    // NT1 is taken: the ties are NT2 and NT3.
    expect(r.ties).toEqual([
      { ref: "NT2", at: "R1:1", net: "PH_A", sense: "ISENSE_A_P" },
      { ref: "NT3", at: "R1:2", net: "GND", sense: "ISENSE_A_N" },
    ]);
    expect(r.spec.parts.find((p) => p.ref === "NT3")).toMatchObject({ symbol: "Device:NetTie_2", footprint: "NetTie:NetTie-2_SMD_Pad0.5mm", pins: { "1": "GND", "2": "ISENSE_A_N" }, place: { near: "R1:2" }, group: "Phase A" });
  });

  it("what can't be written out is said", () => {
    expect(expandKelvin(spec([shunt({ kelvin: { "3": "S" } })])).problems).toEqual([expect.stringMatching(/R1: "kelvin" names pin "3", which is not among its connected pins \(1, 2\)/)]);
    expect(expandKelvin(spec([shunt({ kelvin: { "2": "GND" } })])).problems).toEqual([expect.stringMatching(/sense net of pin 2 is the pin's own net GND/)]);
    expect(expandKelvin(spec([shunt({ kelvin: [] })])).problems).toEqual([expect.stringMatching(/maps a pin to the net of its sense line/)]);
  });

  it("written out before a repeat, each channel gets its own ties, on its own sense nets", () => {
    const k = expandKelvin({ ...spec([shunt({ kelvin: { "2": "SN_A" } })]), repeat: [{ group: "Phase A", count: 2, rename: { A: ["B"] } }] } as DesignSpec);
    const r = expandRepeats(k.spec);
    expect(r.problems).toEqual([]);
    const ties = r.spec.parts.filter((p) => p.symbol === "Device:NetTie_2");
    expect(ties.map((t) => [t.pins["2"], t.place?.near])).toEqual([
      ["SN_A", "R1:2"],
      ["SN_B", "R2:2"],
    ]);
  });
});
