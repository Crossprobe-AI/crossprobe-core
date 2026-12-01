/**
 * The return path of a fast signal: on a two-layer board with a ground pour on the back, a back
 * track cuts a slot in the pour, and a fast signal running over the slot has no plane under it there.
 * The router keeps back tracks from under fast signals (planeGuard), and planeSlotCrossings finds
 * where one is anyway.
 */
import { describe, expect, it } from "vitest";
import { autorouteConnection, isFastNet, parseBoard, planeSlotCrossings, projectDesignRules, type Board, type Track } from "../src/index.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const pad = (ref: string, x: number, y: number, net: string, n: number) =>
  `(footprint "T:Pad" (layer "B.Cu") (uuid "${uuid(n)}") (at ${x} ${y}) (property "Reference" "${ref}" (at 0 0) (layer "B.SilkS") (uuid "${uuid(n + 1)}") (effects (font (size 1 1) (thickness 0.15)) (justify mirror)))
    (pad "1" smd rect (at 0 0) (size 0.6 0.6) (layers "B.Cu" "B.Mask") (net "${net}") (uuid "${uuid(n + 2)}")))`;
// A USB line along y = 20 on the front; two pads of SIG on the back, 0.5 mm off it, 20 mm apart; a
// GND pour over the whole back; a rule area keeping new tracks off the front, so SIG must take the back.
const text = `(kicad_pcb (version 20260206) (generator "test") (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user) (31 "B.SilkS" user) (39 "B.Mask" user))
  (segment (start 8 20) (end 42 20) (width 0.2) (layer "F.Cu") (net "/USB_DM") (uuid "${uuid(1)}"))
  ${pad("TP1", 15, 20.5, "SIG", 10)} ${pad("TP2", 35, 20.5, "SIG", 20)}
  (zone (net "GND") (layer "B.Cu") (uuid "${uuid(30)}") (hatch edge 0.5) (connect_pads (clearance 0.5)) (min_thickness 0.25)
    (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 5 10) (xy 45 10) (xy 45 30) (xy 5 30))))
  (zone (net "") (layer "F.Cu") (uuid "${uuid(31)}") (hatch edge 0.5) (keepout (tracks not_allowed) (vias allowed) (pads allowed) (copperpour allowed) (footprints allowed))
    (polygon (pts (xy 5 10) (xy 45 10) (xy 45 30) (xy 5 30))))
  (gr_rect (start 5 10) (end 45 30) (stroke (width 0.1) (type solid)) (fill no) (layer "Edge.Cuts")))`;
const rules = projectDesignRules(JSON.stringify({ net_settings: { classes: [{ name: "Default", clearance: 0.2, track_width: 0.2, via_diameter: 0.6, via_drill: 0.3 }] } }));

/** mm of the board's back tracks of `net` that cut the pour under the USB line (within its slot). */
const underUsb = (tracks: Array<{ start: { x: number; y: number }; end: { x: number; y: number } }>) => {
  let mm = 0;
  for (const t of tracks) {
    const L = Math.hypot(t.end.x - t.start.x, t.end.y - t.start.y), n = Math.max(1, Math.ceil(L / 0.05));
    for (let i = 0; i < n; i++) {
      const y = t.start.y + ((t.end.y - t.start.y) * (i + 0.5)) / n;
      if (Math.abs(y - 20) < 0.1 + 0.1 + 0.5) mm += L / n;
    }
  }
  return mm;
};

describe("the plane under fast signals", () => {
  it("knows fast nets by name and by pair", () => {
    const board = parseBoard(text);
    expect(isFastNet(board, "/USB_DM")).toBe(true);
    expect(isFastNet(board, "/ETH_TX_CLK")).toBe(true);
    expect(isFastNet(board, "SIG")).toBe(false);
    expect(isFastNet(board, "/SCL")).toBe(false);
    for (const fast of ["/USB_D+", "USB1_DP", "/USB_SS_TX_P", "/MCLK", "HDMI_CEC"]) expect([fast, isFastNet(board, fast)]).toEqual([fast, true]);
    // Slow nets named like fast ones: a boot button, debug clocks, a clock's enable.
    for (const slow of ["/USB_BOOT", "/SWCLK", "TCK", "/CLK_EN", "VBUS", "USB_VBUS"]) expect([slow, isFastNet(board, slow)]).toEqual([slow, false]);
  });

  it("routes a back track away from under a fast signal, not along it", () => {
    const board = parseBoard(text);
    const r = autorouteConnection(board, rules, { from: { x: 15, y: 20.5 }, to: { x: 35, y: 20.5 }, net: "SIG" });
    expect(r).toBeDefined();
    const back = r!.runs.filter((run) => run.layer === "B.Cu").flatMap((run) => run.points.slice(1).map((b, k) => ({ start: run.points[k]!, end: b })));
    // Only the ends, where its pads are, lie under it; a straight route would run 20 mm there.
    expect(underUsb(back)).toBeLessThan(3);
  });

  it("finds a back track that slots the pour under a fast signal", () => {
    const board = parseBoard(text);
    const tr = (n: number, x0: number, y0: number, x1: number, y1: number, net: string): Track => ({ uuid: uuid(n), kind: "segment", start: { x: x0, y: y0 }, end: { x: x1, y: y1 }, width: 0.2, layer: "B.Cu", net });
    const withTracks: Board = {
      ...board,
      tracks: [
        ...board.tracks,
        tr(40, 25, 15, 25, 25, "SIG"), // straight across under it
        tr(41, 12, 22, 20, 22, "SIG"), // 2 mm off: clear of it (the slot reaches 0.1 + 0.5 + 0.1)
        tr(42, 30, 15, 30, 25, "GND"), // the pour's own net cuts nothing
      ],
    };
    const found = planeSlotCrossings(withTracks);
    expect(found.map((f) => f.slot)).toEqual([uuid(40)]);
    expect(found[0]!.at.x).toBeCloseTo(25, 6);
    expect(found[0]!.at.y).toBeCloseTo(20, 6);
  });
});
