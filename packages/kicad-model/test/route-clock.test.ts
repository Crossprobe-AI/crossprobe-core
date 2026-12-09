/**
 * Routing deadlines on a work clock (withWorkClock): time moves only with the router's work, so a
 * deadline stops routing at the same place on any machine, as a test of a time-limited build needs.
 */
import { describe, expect, it } from "vitest";
import { autorouteAll, parseBoard, projectDesignRules, routeClock, withWorkClock } from "../src/index.js";

// Five nets, each from a pad on the left to a pad on the right of a 40 x 30 mm board.
const pad = (n: string, x: number, y: number, net: number) =>
  `(pad "${n}" smd rect (at ${x} ${y}) (size 1 1) (layers "F.Cu") (net ${net} "N${net}") (uuid "00000000-0000-0000-0000-0000000${String(net).padStart(2, "0")}${n}00"))`;
const BOARD = `(kicad_pcb (version 20240108) (generator "test")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "") ${[1, 2, 3, 4, 5].map((k) => `(net ${k} "N${k}")`).join(" ")}
  ${[1, 2, 3, 4, 5]
    .map(
      (k) => `(footprint "Test:J${k}" (layer "F.Cu") (uuid "00000000-0000-0000-0000-00000000010${k}") (at 0 0)
    (property "Reference" "J${k}" (at 0 0) (layer "F.SilkS") (uuid "00000000-0000-0000-0000-00000000020${k}"))
    ${pad("1", 5, 3 + 5 * k, k)} ${pad("2", 35, 27 - 5 * k, k)})`,
    )
    .join("\n  ")}
  (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "00000000-0000-0000-0000-000000000401")))
`;
const rules = projectDesignRules(undefined);
const connections = [1, 2, 3, 4, 5].map((k) => ({ from: { x: 5, y: 3 + 5 * k }, to: { x: 35, y: 27 - 5 * k }, net: `N${k}` }));
const routed = (deadlineMs: number, cellsPerMs: number) =>
  withWorkClock(cellsPerMs, () => autorouteAll(parseBoard(BOARD), rules, connections, routeClock() + deadlineMs).map(Boolean));

describe("the routing clock", () => {
  it("is Date.now() outside withWorkClock, and inside it moves only with the router's work", () => {
    expect(Math.abs(routeClock() - Date.now())).toBeLessThan(50);
    withWorkClock(1, () => {
      const t = routeClock();
      // Waiting is not work.
      const until = Date.now() + 20;
      while (Date.now() < until);
      expect(routeClock()).toBe(t);
      autorouteAll(parseBoard(BOARD), rules, connections.slice(0, 1));
      expect(routeClock()).toBeGreaterThan(t);
    });
  });

  it("stops routing at the same place every time, whatever the machine: the deadline is measured in work", () => {
    // The work of routing all five, in cells (one a millisecond).
    const work = withWorkClock(1, () => {
      const t = routeClock();
      expect(autorouteAll(parseBoard(BOARD), rules, connections).every(Boolean)).toBe(true);
      return routeClock() - t;
    });
    // Half of it: some are routed, not all, and the same ones on every run.
    const half = routed(work / 2, 1);
    expect(half.filter(Boolean).length).toBeGreaterThan(0);
    expect(half.filter(Boolean).length).toBeLessThan(connections.length);
    for (let k = 0; k < 3; k++) expect(routed(work / 2, 1)).toEqual(half);
    // The same work at another rate is the same deadline.
    expect(routed(work / 2 / 1000, 1000)).toEqual(half);
  });
});
