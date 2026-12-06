/**
 * Negotiated rip-up: for a connection Route all couldn't make, crossings() looks for the way it would
 * take if the routes made earlier in the run cost something to cross, and names those it crosses.
 * Here a wall (a rule area that keeps tracks out) has one gap, and another net's route runs through
 * it: that route is the one in the way. As a wall it leaves no way at all, and without it the way is free.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, copperItems, crossings, parseBoard, projectDesignRules } from "../src/index.js";

const wall = (y0: number, y1: number) =>
  `(zone (net 0) (net_name "") (layers "F.Cu") (name "wall") (hatch edge 0.5) (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour allowed) (footprints allowed)) (polygon (pts (xy 19.5 ${y0}) (xy 20.5 ${y0}) (xy 20.5 ${y1}) (xy 19.5 ${y1}))))`;
const pad = (ref: string, x: number, net: string) =>
  `(footprint "T:P" (layer "F.Cu") (at ${x} 15) (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (hide yes) (effects (font (size 1 1) (thickness 0.15)))) (pad "1" smd rect (at 0 0) (size 0.6 0.6) (layers "F.Cu") (net "${net}")))`;
// One copper layer: no way round the wall on the other side. The gap (y 14.6 to 15.4) takes one track.
const pcb = (route: string) => `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (25 "Edge.Cuts" user))
  ${pad("A1", 12, "A")} ${pad("A2", 28, "A")} ${pad("B1", 15, "B")} ${pad("B2", 25, "B")} ${wall(10, 14.6)} ${wall(15.4, 20)} ${route}
  (gr_rect (start 10 10) (end 30 20) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const routeB = `(segment (start 15 15) (end 25 15) (width 0.25) (layer "F.Cu") (net "B"))`;
const rules = projectDesignRules(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.6, via_drill: 0.3 }] } }));
const a = { from: { x: 12, y: 15 }, to: { x: 28, y: 15 }, net: "A" };

// Two layers, and rule areas keeping vias out everywhere but round (15, 15): a via there or nowhere.
const noVias = (x0: number, y0: number, x1: number, y1: number) =>
  `(zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (name "novia") (hatch edge 0.5) (keepout (tracks allowed) (vias not_allowed) (pads allowed) (copperpour allowed) (footprints allowed)) (polygon (pts (xy ${x0} ${y0}) (xy ${x1} ${y0}) (xy ${x1} ${y1}) (xy ${x0} ${y1}))))`;
const side = (ref: string, x: number, layer: string, net: string) =>
  `(footprint "T:P" (layer "${layer}") (at ${x} 15) (property "Reference" "${ref}" (at 0 -2 0) (layer "F.SilkS") (hide yes) (effects (font (size 1 1) (thickness 0.15)))) (pad "1" smd rect (at 0 0) (size 0.6 0.6) (layers "${layer}") (net "${net}")))`;
const oneViaSpot = `${noVias(10, 10, 14.65, 20)} ${noVias(15.35, 10, 30, 20)} ${noVias(14.65, 10, 15.35, 14.65)} ${noVias(14.65, 15.35, 15.35, 20)}`;

describe("negotiated rip-up", () => {
  it("names the route in the way, through the one gap", () => {
    const board = parseBoard(pcb(""));
    const b = copperItems(parseBoard(pcb(routeB))).filter((it) => it.item.kind === "track" && it.item.net === "B");
    expect(b).toHaveLength(1);
    const hard = copperItems(board);
    // B's route, made earlier in the run: it costs something to cross, and it is the one in the way.
    const way = crossings(board, rules, a, hard, b.map((it) => ({ it, idx: 7 })), new Map());
    expect(way && [...way.victims]).toEqual([7]);
    expect(way!.cells.length).toBeGreaterThan(0);
    // As a wall it leaves no way at all; and with nothing in the gap, the way is free.
    expect(crossings(board, rules, a, [...hard, ...b], [], new Map())).toBeUndefined();
    expect(crossings(board, rules, a, hard, [], new Map())?.victims.size).toBe(0);
  });

  it("names a route whose via the way's via comes too close to, though its track passes clear", () => {
    // Two layers; P on the front, Q on the back: the way needs a via, and rule areas keeping vias out
    // leave it one spot, (15, 15). X's via, made earlier in the run, is 0.75 mm from there: clear of
    // the track (0.125 + 0.2 + 0.3), not of a via (0.3 + 0.2 + 0.3).
    const two = (more: string) => `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
      ${side("P", 12, "F.Cu", "N")} ${side("Q", 18, "B.Cu", "N")}
      ${oneViaSpot} ${more}
      (gr_rect (start 10 10) (end 30 20) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
    const board = parseBoard(two(""));
    const x = copperItems(parseBoard(two(`(via (at 15 15.75) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "X"))`))).filter((it) => it.item.kind === "via");
    expect(x).toHaveLength(1);
    const n = { from: { x: 12, y: 15 }, to: { x: 18, y: 15 }, net: "N" };
    const way = crossings(board, rules, n, copperItems(board), x.map((it) => ({ it, idx: 3 })), new Map());
    expect(way && [...way.victims]).toEqual([3]);
  });

  it("takes no via in or against a pad, as the route can't", () => {
    // The one spot left for a via is against P's own pad: there is no way, as there is none for the route.
    const board = parseBoard(`(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
      ${side("P", 14.4, "F.Cu", "N")} ${side("Q", 18, "B.Cu", "N")}
      ${oneViaSpot}
      (gr_rect (start 10 10) (end 30 20) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`);
    const n = { from: { x: 14.4, y: 15 }, to: { x: 18, y: 15 }, net: "N" };
    expect(autorouteConnection(board, rules, n, copperItems(board))).toBeUndefined();
    expect(crossings(board, rules, n, copperItems(board), [], new Map())).toBeUndefined();
  });
});

