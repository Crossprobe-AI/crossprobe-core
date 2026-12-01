/**
 * Dogbone fan-out of a BGA (fanoutBga): a 10 × 10 grid of 0.4 mm balls at 0.8 mm, on four layers with
 * a ground plane on In1. The outer two rings escape on top, the rest get a via in the gap between four
 * balls (not in a pad), ground balls a via into the plane, and the copper clears everything with a
 * fine net class (0.1 mm tracks and clearance, 0.45/0.2 mm vias).
 */
import { describe, expect, it } from "vitest";
import { autorouteAll, bgaGrid, checkClearance, fanoutBga, findUnconnected, parseBoard, projectDesignRules, traceRouting, type FanoutEvent, type MultiLayerRoute } from "../src/index.js";

const rules = projectDesignRules(
  JSON.stringify({
    board: { design_settings: { rules: { min_clearance: 0.09, min_track_width: 0.09, min_via_diameter: 0.45, min_through_hole_diameter: 0.2, min_via_annular_width: 0.125, min_hole_to_hole: 0.5, min_hole_clearance: 0.2 } } },
    net_settings: {
      classes: [
        { name: "Default", clearance: 0.15, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 },
        { name: "BGA", clearance: 0.1, track_width: 0.1, via_diameter: 0.45, via_drill: 0.2 },
      ],
      netclass_patterns: [{ netclass: "BGA", pattern: "*" }],
    },
  }),
);

const N = 10, P = 0.8;
const rowName = "ABCDEFGHJK";
/** Ball (c, r)'s net: ground on a few, none on one, else its own signal. */
const netOf = (c: number, r: number) => ((c + r) % 7 === 3 && c > 0 && r > 0 ? "GND" : c === 4 && r === 4 ? "" : `S${rowName[r]}${c + 1}`);

function makeBoard(rotation = 0) {
  const nets = new Set<string>();
  const balls: string[] = [];
  for (let r = 0; r < N; r++)
    for (let c = 0; c < N; c++) {
      const net = netOf(c, r);
      if (net) nets.add(net);
      balls.push(`(pad "${rowName[r]}${c + 1}" smd circle (at ${((c - 4.5) * P).toFixed(3)} ${((r - 4.5) * P).toFixed(3)} ${rotation}) (size 0.4 0.4) (layers "F.Cu" "F.Paste" "F.Mask")${net ? ` (net "${net}")` : ""})`);
    }
  // Each signal also has a test point on the side of the board its quadrant faces, in the order of
  // the balls along that side (as a breakout board's headers take them).
  const sides: Record<string, Array<{ net: string; key: number }>> = { top: [], right: [], bottom: [], left: [] };
  for (let r = 0; r < N; r++)
    for (let c = 0; c < N; c++) {
      const net = netOf(c, r);
      if (!net || net === "GND") continue;
      const edges: Array<[string, number]> = [["left", c], ["right", N - 1 - c], ["top", r], ["bottom", N - 1 - r]];
      const [side, ring] = edges.reduce((m, e) => (e[1] < m[1] ? e : m));
      const along = side === "top" || side === "bottom" ? c : r;
      sides[side]!.push({ net, key: along * 100 - ring * (along < N / 2 ? -1 : 1) });
    }
  const tps = Object.entries(sides).flatMap(([side, list]) =>
    list
      .sort((p, q) => p.key - q.key)
      .map(({ net }, t, all) => {
        const u = 50 + (t - (all.length - 1) / 2) * 1.2;
        const at = side === "top" ? [u, 23] : side === "bottom" ? [u, 77] : side === "left" ? [23, u] : [77, u];
        return `(footprint "T:TP" (layer "F.Cu") (uuid "tp-${net}") (at ${at[0]} ${at[1]}) (property "Reference" "TP-${net}" (at 0 -1 0) (layer "F.SilkS") (hide yes) (effects (font (size 0.5 0.5) (thickness 0.1)))) (pad "1" smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu") (net "${net}")))`;
      }),
  );
  const gndTp = `(footprint "T:TP" (layer "F.Cu") (uuid "tpg") (at 25 25) (property "Reference" "TPG" (at 0 -1 0) (layer "F.SilkS") (hide yes) (effects (font (size 0.5 0.5) (thickness 0.1)))) (pad "1" thru_hole circle (at 0 0) (size 1 1) (drill 0.6) (layers "*.Cu") (net "GND")))`;
  const bga = `(footprint "T:BGA" (layer "F.Cu") (uuid "u1") (at 50 50 ${rotation}) (property "Reference" "U1" (at 0 -5 0) (layer "F.SilkS") (effects (font (size 0.5 0.5) (thickness 0.1)))) ${balls.join(" ")})`;
  const zone = `(zone (net "GND") (net_name "GND") (layer "In1.Cu") (uuid "z") (hatch edge 0.5) (connect_pads (clearance 0.2)) (min_thickness 0.1) (fill (thermal_gap 0.3) (thermal_bridge_width 0.3)) (polygon (pts (xy 20 20) (xy 80 20) (xy 80 80) (xy 20 80))))`;
  const netDecl = ["", ...nets].map((n, i) => `(net ${i} "${n}")`).join(" ");
  const text = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user)) ${netDecl} ${bga} ${tps.join(" ")} ${gndTp} ${zone} (gr_rect (start 20 20) (end 80 80) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
  return parseBoard(text);
}

/** The board with the fan-out's copper on it, as the editor puts it down. */
function withCopper(board: ReturnType<typeof makeBoard>, routes: Array<{ net: string; route: MultiLayerRoute }>, width = 0.1) {
  const tracks = routes.flatMap(({ net, route }) => route.runs.flatMap((run) => run.points.slice(1).map((q, i) => ({ start: run.points[i]!, end: q, width: run.width ?? width, layer: run.layer, net, uuid: `t${Math.random()}` }))));
  const vias = routes.flatMap(({ net, route }) => route.vias.map((at) => ({ at, size: 0.45, drill: 0.2, net, layers: ["F.Cu", "B.Cu"], uuid: `v${Math.random()}` })));
  return { ...board, tracks: [...board.tracks, ...tracks], vias: [...board.vias, ...vias] } as typeof board;
}

describe("BGA fan-out", () => {
  it("finds the ball grid, its rings and quadrants", () => {
    const g = bgaGrid(makeBoard().footprints.find((f) => f.reference === "U1")!)!;
    expect([g.cols, g.rows, g.pitch]).toEqual([10, 10, expect.closeTo(0.8, 6)]);
    const ball = (n: string) => g.balls.find((b) => b.pad.number === n)!;
    expect([ball("A1").ring, ball("B2").ring, ball("E5").ring]).toEqual([0, 1, 4]);
    expect([ball("A5").quadrant, ball("E1").quadrant, ball("K5").quadrant, ball("E10").quadrant]).toEqual(["top", "left", "bottom", "right"]);
    expect(bgaGrid(makeBoard().footprints.find((f) => f.reference === "TP-SA1")!)).toBeUndefined();
  });

  for (const rotation of [0, 90, 30])
    it(`escapes the outer rings, dogbones the inner ones and clears everything (rotated ${rotation}°)`, () => {
      const board = makeBoard(rotation);
      const events: FanoutEvent[] = [];
      const { fanouts, skipped } = traceRouting({ fanout: (e) => events.push(e) }, () => fanoutBga(board, rules));
      expect(skipped).toEqual([]);
      const g = bgaGrid(board.footprints.find((f) => f.reference === "U1")!)!;
      const live = g.balls.filter((b) => b.pad.net);
      // Every ball with a net goes somewhere: a signal of the outer two rings escapes on top; any other
      // gets a via (a ground ball's lands in the plane), and a signal then escapes on a layer below.
      for (const b of live) {
        const mine = events.filter((e) => e.pad === b.pad.number);
        const kinds = mine.map((e) => `${e.kind} ${e.layer}${e.plane ? ` ${e.plane}` : ""}`);
        if (b.pad.net === "GND") expect(kinds, b.pad.number).toEqual(["dogbone F.Cu", "via F.Cu In1.Cu"]);
        else if (b.ring <= 1) expect(kinds, b.pad.number).toEqual(["escape F.Cu"]);
        else expect(kinds, b.pad.number).toEqual(["dogbone F.Cu", "via F.Cu", expect.stringMatching(/^escape (In2|B)\.Cu$/)]);
      }
      expect(events.some((e) => e.pad === "E5")).toBe(false); // no net
      // A signal's via in the gap between four balls (0.566 mm from their centres), none in a pad
      // (a ground ball of the outer ring hemmed in by escapes has its via out past the ring).
      for (const f of fanouts)
        for (const v of f.route.vias) {
          const d = Math.min(...g.balls.map((b) => Math.hypot(b.pad.at.x - v.x, b.pad.at.y - v.y)));
          if (f.net === "GND") expect(d).toBeGreaterThan(0.8 / Math.SQRT2 - 1e-3);
          else expect(d).toBeCloseTo(0.8 / Math.SQRT2, 3);
        }
      const after = withCopper(board, fanouts);
      expect(checkClearance(after, rules)).toEqual([]);
    });

  it("fans out a breakout's balls with no other pad when asked (`alone`), but not pins left open", () => {
    // The BGA alone with its plane: no test points, so no signal has another pad.
    const full = makeBoard();
    const board = { ...full, footprints: full.footprints.filter((f) => !f.reference.startsWith("TP-")) } as typeof full;
    const u1 = board.footprints.find((f) => f.reference === "U1")!;
    u1.pads.find((p) => p.number === "A1")!.net = "unconnected-(U1-PadA1)";
    const signals = (r: ReturnType<typeof fanoutBga>) => new Set(r.fanouts.map((f) => f.net).filter((n) => n !== "GND"));
    expect(signals(fanoutBga(board, rules)).size).toBe(0);
    const alone = fanoutBga(board, rules, undefined, { alone: true });
    expect(alone.skipped).toEqual([]);
    const want = u1.pads.filter((p) => p.net && p.net !== "GND" && !p.net.startsWith("unconnected-(")).map((p) => p.net);
    expect([...signals(alone)].sort()).toEqual([...want].sort());
    expect(checkClearance(withCopper(board, alone.fanouts), rules)).toEqual([]);
  });

  it("lets Route all route the signals on from the vias", () => {
    const board = makeBoard();
    const { fanouts } = fanoutBga(board, rules);
    const after = withCopper(board, fanouts);
    const todo = findUnconnected(after).filter((u) => u.net !== "GND").map((u) => ({ from: u.a.at, to: u.b.at, net: u.net }));
    const routes = autorouteAll(after, rules, todo, Date.now() + 120_000);
    const missed = todo.filter((_, i) => !routes[i]).map((c) => c.net);
    expect(missed).toEqual([]);
    const routed = withCopper(after, routes.map((r, i) => ({ net: todo[i]!.net, route: r! })));
    expect(checkClearance(routed, rules)).toEqual([]);
  }, 180_000);
});
