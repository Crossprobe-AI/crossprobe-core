/**
 * A track lying along another track of its net: which of its ends that one joins. KiCad counts a
 * track touching both ends for the end nearer one of its own ends, so a stub wholly inside a longer
 * track dangles, while two tracks overlapping partway join. Each case's expectation is what
 * kicad-cli's DRC says of the same board (KiCad 10): track_dangling, or nothing.
 */
import { describe, expect, it } from "vitest";
import { parseBoard, planCleanup } from "../src/index.js";

const pad = (ref: string, x: number, y: number) => `
  (footprint "P" (layer "F.Cu") (at ${x} ${y})
    (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "A")))`;
const seg = (id: string, x0: number, y0: number, x1: number, y1: number) => `
  (segment (start ${x0} ${y0}) (end ${x1} ${y1}) (width 0.25) (layer "F.Cu") (net 1) (uuid "${id}"))`;
/** Pads J1 at (5, 10) and J2 at (35, 10), with these tracks. */
const board = (items: string) =>
  parseBoard(`(kicad_pcb (version 20241229) (generator "test")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (net 0 "") (net 1 "A")${pad("J1", 5, 10)}${pad("J2", 35, 10)}${items})`);
const dangling = (items: string) => planCleanup(board(items), { vias: false, merge: false, inPads: false, dangling: true, danglingVias: false }).remove;

describe("a track along another of its net", () => {
  const main = seg("main", 5, 10, 35, 10);

  it("wholly inside it, from its end: dangles, and goes", () => {
    expect(dangling(main + seg("stub", 35, 10, 25, 10))).toEqual(["stub"]);
  });

  it("wholly inside it, an end joined by another track (a T to a third pad): stays", () => {
    expect(dangling(main + seg("inner", 20, 10, 33, 10) + seg("tee", 20, 10, 20, 15) + pad("J3", 20, 15))).toEqual([]);
  });

  it("overlapping it partway, each from its own pad: both stay", () => {
    expect(dangling(seg("a", 5, 10, 25, 10) + seg("b", 20, 10, 35, 10))).toEqual([]);
  });
});
