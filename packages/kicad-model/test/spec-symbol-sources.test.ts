/**
 * A symbol carried in a spec may come from a schematic that uses it (its lib_symbols copy), its pins'
 * types can be put right in the spec (libraries.pinTypes), and a symbol drawn with every pin one
 * driving type is recognised.
 */
import { describe, expect, it } from "vitest";
import { arg, findChild, headOf, walk, type List } from "@crossprobe/kicad-sexpr";
import { checkDesignSpec, specSymbol, uniformPinType, type DesignSpec } from "../src/index.js";

const font = "(effects (font (size 1.27 1.27)))";
const pins = (n: number, type: string) => Array.from({ length: n }, (_, k) => `(pin ${type} line (at -5.08 ${k * 2.54} 0) (length 2.54) (name "P${k + 1}" ${font}) (number "${k + 1}" ${font}))`).join(" ");
const symbol = (name: string, n: number, type: string) =>
  `(symbol "${name}" (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${font}) (property "Value" "DRV" (at 0 0 0) ${font}) (symbol "${name.replace(/^.*:/, "")}_1_1" ${pins(n, type)}))`;
const schematic = `(kicad_sch (version 20231120) (generator "eeschema") (uuid "00000000-0000-0000-0000-000000000001") (paper "A4")
  (lib_symbols ${symbol("Custom:DRV", 8, "input")} ${symbol("Device:R", 2, "passive")})
  (symbol (lib_id "Custom:DRV") (at 50 50 0) (unit 1) (uuid "00000000-0000-0000-0000-000000000002")))`;
const typesOf = (def: List) => {
  const out: Record<string, string> = {};
  walk(def, (n) => {
    if (headOf(n) === "pin") out[String(arg(findChild(n, "number"), 0))] = String(arg(n, 0));
  });
  return out;
};

describe("a carried symbol", () => {
  it("is taken from a schematic's own copy, by its name with or without the library", () => {
    for (const id of ["Flat:DRV", "Flat:Custom:DRV"]) {
      const def = specSymbol(schematic, id);
      expect(Object.keys(typesOf(def))).toHaveLength(8);
    }
    expect(() => specSymbol(schematic, "Flat:NOPE")).toThrow(/no symbol named "NOPE" \(it has: DRV, R\)/);
    expect(() => specSymbol("EESchema-LIBRARY Version 2.4", "Flat:DRV")).toThrow(/KiCad 5 library.*\.kicad_sch that uses the part/);
  });

  it("takes pin types from the spec, by number or name, and says which are wrong", () => {
    const def = specSymbol(schematic, "Flat:DRV", { "1": "power_in", P2: "output" });
    expect(typesOf(def)).toMatchObject({ "1": "power_in", "2": "output", "3": "input" });
    expect(() => specSymbol(schematic, "Flat:DRV", { "1": "supply" })).toThrow(/pin types 1: "supply" are not KiCad's/);
    expect(() => specSymbol(schematic, "Flat:DRV", { "99": "output" })).toThrow(/has no pin 99/);
  });

  it("drawn with every pin an input is recognised, and not once its types are given", () => {
    expect(uniformPinType(specSymbol(schematic, "Flat:DRV"))).toEqual({ type: "input", pins: 8 });
    expect(uniformPinType(specSymbol(schematic, "Flat:DRV", { "1": "power_in" }))).toBeUndefined();
    expect(uniformPinType(specSymbol(schematic, "Flat:R"))).toBeUndefined();
  });

  it("checks pinTypes in a spec", () => {
    const spec = (pinTypes: unknown) =>
      ({ name: "t", board: { width: 20, height: 20 }, parts: [{ ref: "U1", symbol: "Flat:DRV", value: "DRV", footprint: "", pins: {} }], libraries: { symbols: { "Flat:DRV": schematic }, pinTypes } }) as unknown as DesignSpec;
    const problems = (pinTypes: unknown) => checkDesignSpec(spec(pinTypes), { symbol: () => undefined, footprint: () => undefined }).filter((p) => p.includes("pinTypes") || p.includes("pin type") || p.includes("no pin"));
    expect(problems({ "Flat:DRV": { "1": "power_in" } })).toEqual([]);
    expect(problems({ "Flat:OTHER": { "1": "power_in" } })).toEqual([expect.stringMatching(/names Flat:OTHER, which "libraries.symbols" does not carry/)]);
    expect(problems({ "Flat:DRV": { "1": "supply" } })).toEqual([expect.stringMatching(/libraries.symbols\["Flat:DRV"\]: pin types 1: "supply"/)]);
  });
});
