/**
 * The placer keeps parts apart by their courtyards, not by the box round each: a module whose
 * antenna end is wider than its body (a T-shaped courtyard) leaves room beside its pins, under the
 * antenna, for the capacitor that serves them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { courtyardBoxes, footprintPoint, keepOutBoxes, parseBoard, placeParts, type PlaceItem } from "../src/index.js";

const footprint = (crtyd: string) => parseBoard(`(kicad_pcb (version 20260206) (footprint "T:M" (layer "F.Cu") ${crtyd}))`).footprints[0]!;
const line = (a: number[], b: number[]) => `(fp_line (start ${a[0]} ${a[1]}) (end ${b[0]} ${b[1]}) (stroke (width 0.05) (type solid)) (layer "F.CrtYd"))`;
// ESP32-C3-WROOM-02's courtyard: the antenna end 28.5 mm wide, the body below it 19.5 mm.
const tee = [[-14.25, -18.35], [14.25, -18.35], [14.25, -6.85], [9.75, -6.85], [9.75, 7.15], [-9.75, 7.15], [-9.75, -6.85], [-14.25, -6.85]];
const teeLines = tee.map((p, k) => line(p, tee[(k + 1) % tee.length]!)).join(" ");

describe("courtyardBoxes", () => {
  it("cuts a straight-sided courtyard into rectangles, and leaves a rectangle, a circle or several outlines as their box", () => {
    expect(courtyardBoxes(footprint(teeLines))).toEqual([
      { x: -14.25, y: -18.35, w: 4.5, h: 11.5 },
      { x: -9.75, y: -18.35, w: 19.5, h: 25.5 },
      { x: 9.75, y: -18.35, w: 4.5, h: 11.5 },
    ]);
    // Two connectors' courtyards, as on a Compute Module: the module above them is in neither, so
    // the box round both stands for it.
    const two = `(fp_rect (start -2.35 -32.9) (end 1.43 -10.1) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd")) (fp_rect (start 31.57 -32.9) (end 35.35 -10.1) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))`;
    expect(courtyardBoxes(footprint(two))).toBeUndefined();
    expect(courtyardBoxes(footprint(`(fp_rect (start -1 -1) (end 1 1) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))`))).toBeUndefined();
    expect(courtyardBoxes(footprint(`(fp_circle (center 0 0) (end 1 0) (stroke (width 0.05) (type solid)) (fill no) (layer "F.CrtYd"))`))).toBeUndefined();
    expect(courtyardBoxes(footprint(""))).toBeUndefined();
  });
});

describe("placing beside a module with a T-shaped courtyard", () => {
  // Pin 1 (3V3) high on the body's left side, just below the antenna end.
  const module = (courtyard?: PlaceItem["courtyard"]): PlaceItem => ({
    reference: "U1",
    extent: { x: -14.25, y: -18.35, w: 28.5, h: 25.5 },
    courtyard,
    pads: [{ x: -8.75, y: -5.5, net: "3V3", number: "1" }, { x: 8.75, y: 5.5, net: "GND", number: "2" }],
    at: { x: 20, y: 24 },
    rotate: 0,
  });
  const cap: PlaceItem = { reference: "C1", extent: { x: -1.5, y: -0.75, w: 3, h: 1.5 }, pads: [{ x: -0.8, y: 0, net: "3V3" }, { x: 0.8, y: 0, net: "GND" }], near: "U1:1" };
  const fromPin = (it: PlaceItem) => {
    const { placed } = placeParts([it, cap], { x: 0, y: 0, w: 40, h: 40 }, { gap: 0.5 });
    const c = placed.C1!;
    const pin = { x: 20 - 8.75, y: 24 - 5.5 };
    return Math.min(...cap.pads.filter((p) => p.net === "3V3").map((p) => { const q = footprintPoint(p, c.at, c.rotate); return Math.hypot(q.x - pin.x, q.y - pin.y); }));
  };

  it("puts the capacitor right beside the pin, under the antenna end", () => {
    // By the box round the whole module, the capacitor can come no closer than its edge, 5.5 mm out.
    expect(fromPin(module())).toBeGreaterThan(5);
    expect(fromPin(module(courtyardBoxes(footprint(teeLines))))).toBeLessThan(3);
  });
});

describe("placing beside a module whose keep-out reaches past its courtyard", () => {
  // Raspberry Pi Pico W: the antenna end's keep-out runs 21 mm either side and 10 mm below the module,
  // far past its courtyard. Pin 20 sits at the bottom left corner, beside that band.
  const pico = (keepOut?: PlaceItem["keepOut"]): PlaceItem => ({
    reference: "U1",
    extent: { x: -11.54, y: -27.3, w: 23.08, h: 53.85 },
    courtyard: [{ x: -11.54, y: -25.75, w: 7.04, h: 52.3 }, { x: -4.5, y: -27.3, w: 9, h: 53.85 }, { x: 4.5, y: -25.75, w: 7.04, h: 52.3 }],
    pads: [{ x: -8.89, y: 24.13, net: "GP15", number: "20" }],
    at: { x: 40, y: 32 },
    rotate: 0,
    keepOut,
  });
  const cap: PlaceItem = { reference: "C1", extent: { x: -1.5, y: -0.75, w: 3, h: 1.5 }, pads: [{ x: -0.8, y: 0, net: "GP15" }, { x: 0.8, y: 0, net: "GND" }], near: "U1:20" };
  const band = { x: 40 - 21, y: 32 + 25, w: 42, h: 10 };
  const capIn = (keepOut?: PlaceItem["keepOut"]) => {
    const { placed } = placeParts([pico(keepOut), cap], { x: 0, y: 0, w: 80, h: 80 }, { gap: 0.5 });
    const c = placed.C1!.at;
    return c.x + 1.5 > band.x && c.x - 1.5 < band.x + band.w && c.y + 1.5 > band.y && c.y - 1.5 < band.y + band.h;
  };

  const keepOut = [{ x: -21, y: 25, w: 42, h: 10 }, { x: -7.1, y: 17, w: 14.2, h: 8 }];

  it("keeps the capacitor out of the module's keep-out", () => {
    // Nothing but the courtyard: the capacitor goes right under the pin, into the band.
    expect(capIn()).toBe(true);
    expect(capIn(keepOut)).toBe(false);
  });

  const lib = join(process.env.KICAD_FOOTPRINTS ?? "", "Module.pretty", "RaspberryPi_Pico_W_SMD.kicad_mod");
  it.skipIf(!existsSync(lib))("reads those keep-outs from the library footprint", () => {
    const boxes = keepOutBoxes(parseBoard(`(kicad_pcb (version 20260206)\n${readFileSync(lib, "utf8")}\n)`).zones)!;
    expect(boxes.map((b) => ({ x: b.x, y: b.y, w: +b.w.toFixed(4), h: +b.h.toFixed(4) }))).toEqual(keepOut);
  });
});
