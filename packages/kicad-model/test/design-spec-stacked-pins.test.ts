/**
 * A design spec with a stock symbol whose drawn pins carry several pads ("[2,13]", KiCad's stacked
 * pins, as many motor drivers and regulators have): any of the numbers, or the name, names the pin,
 * every pad of it is connected, and a part's unknown pins are reported once, with its pin list once.
 * Needs KiCad's symbol libraries.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDesignSpec, designBlockSpec, generateBlockSchematic, layoutDesignSheet, resolveLibrarySymbol, verifyBlock, type DesignSpec } from "../src/index.js";

const SYMBOLS = process.env.KICAD_SYMBOLS!;
const text = (lib: string) => readFileSync(join(SYMBOLS, `${lib}.kicad_sym`), "utf8");
const libs = {
  symbol: (id: string) => {
    const [lib, name] = id.split(":");
    try {
      return resolveLibrarySymbol(text(lib!), lib!, name!);
    } catch {
      return undefined;
    }
  },
  // TSSOP-28 with an exposed pad: pads 1 to 29.
  footprint: () => Array.from({ length: 29 }, (_, k) => `(pad "${k + 1}" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))`).join("\n"),
};

const spec: DesignSpec = {
  name: "stacked",
  board: { width: 40, height: 30 },
  parts: [
    {
      ref: "U1",
      symbol: "Driver_Motor:DRV8434PWP",
      value: "DRV8434PWP",
      footprint: "Package_SO:TSSOP-28-1EP",
      // [2,13] by its own number, [3,12] by one of its pads, [4,5] by the other, [6,7] by name.
      pins: { "[2,13]": "VM", "12": "GND", "14": "GND", "29": "GND", "5": "A1", AOUT2: "A2", "8": "B2", "10": "B1" },
      otherPins: "no_connect",
    },
    { ref: "J1", symbol: "Connector_Generic:Conn_01x06", value: "IO", footprint: "Package_SO:TSSOP-28-1EP", pins: { "1": "VM", "2": "GND", "3": "A1", "4": "A2", "5": "B1", "6": "B2" } },
  ],
};

describe.skipIf(!existsSync(SYMBOLS))("a design spec with stacked pins", () => {
  it("names a stacked pin by any of its numbers, and connects every pad of it", () => {
    expect(checkDesignSpec(spec, libs)).toEqual([]);
    const block = designBlockSpec(spec, libs, layoutDesignSheet(spec, libs));
    const sch = generateBlockSchematic(block, { resolve: (id) => libs.symbol(id)! });
    expect(verifyBlock(block, sch, text)).toEqual([]);
  });

  it("reports a part's unknown pins once, with its pin list once", () => {
    const wrong = { ...spec, parts: [{ ...spec.parts[0]!, pins: { ...spec.parts[0]!.pins, "30": "X", "31": "Y", NOPE: "Z" } }, spec.parts[1]!] };
    const problems = checkDesignSpec(wrong, libs).filter((p) => p.startsWith("U1 "));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^U1 \(Driver_Motor:DRV8434PWP\) has no pins "30", "31", "NOPE"\. Its pins: 1 VCP, .*\[2,13\] VM/);
    expect(problems[0]!.match(/Its pins/g)).toHaveLength(1);
  });

  it("finds a footprint pad missing for any pad of a stacked pin", () => {
    const short = { ...libs, footprint: () => Array.from({ length: 12 }, (_, k) => `(pad "${k + 1}" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))`).join("\n") };
    expect(checkDesignSpec(spec, short).find((p) => p.startsWith("U1: footprint"))).toMatch(/has no pad 13, 14, 29/);
  });
});
