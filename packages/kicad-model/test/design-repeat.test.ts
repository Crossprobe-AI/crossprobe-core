/** Repeated channels in a design spec (expandRepeats). */
import { describe, expect, it } from "vitest";
import { expandRepeats, type DesignSpec } from "../src/index.js";

const bridge = (): DesignSpec => ({
  name: "bridge",
  board: { width: 80, height: 50, currents: { PH_A: 10 }, planes: [{ net: "PH_A", layer: "F.Cu", area: { around: ["Q1", "Q2"], margin: 0.5 } }], stitch: [{ net: "PH_A", area: { around: "Q1" } }], trackWidths: [{ nets: ["GH_A", "GL_A"], width: 0.4 }] },
  parts: [
    { ref: "Q1", symbol: "Device:Q_NMOS", value: "BSC", footprint: "F:Q", group: "Phase A", pins: { G: "GH_A", D: "VBUS", S: "PH_A" }, place: { x: 10, y: 20 } },
    { ref: "Q2", symbol: "Device:Q_NMOS", value: "BSC", footprint: "F:Q", group: "Phase A", pins: { G: "GL_A", D: "PH_A", S: "GND" }, place: { x: 10, y: 30, rotate: 180 } },
    { ref: "R1", symbol: "Device:R", value: "10", footprint: "F:R", group: "Phase A", pins: { "1": "GH_A", "2": "DRV_GH_A" }, place: { near: "Q1:G" } },
    { ref: "R2", symbol: "Device:R", value: "10", footprint: "F:R", group: "Phase A", pins: { "1": "GL_A", "2": "DRV_GL_A" }, place: { near: "Q2" } },
    { ref: "U1", symbol: "D:DRV", value: "DRV", footprint: "F:U", pins: { "1": "DRV_GH_A", "2": "DRV_GL_A", "3": "DRV_GH_B", "4": "DRV_GL_B", "5": "DRV_GH_C", "6": "DRV_GL_C" } },
    { ref: "J1", symbol: "C:3", value: "Motor", footprint: "F:J", pins: { "1": "PH_A", "2": "PH_B", "3": "PH_C" }, place: { edge: "right", along: 25 } },
  ],
  repeat: [{ group: "Phase A", count: 3, pitch: { x: 18 }, rename: { A: ["B", "C"] } }],
});

describe("a repeated group", () => {
  it("is copied with the next free references, its nets renamed and its positions moved by the pitch", () => {
    const { spec, problems } = expandRepeats(bridge());
    expect(problems).toEqual([]);
    expect(spec).not.toHaveProperty("repeat");
    expect(spec.parts.map((p) => p.ref)).toEqual(["Q1", "Q2", "R1", "R2", "U1", "J1", "Q3", "Q4", "R3", "R4", "Q5", "Q6", "R5", "R6"]);
    const part = (ref: string) => spec.parts.find((p) => p.ref === ref)!;
    expect(part("Q3")).toMatchObject({ group: "Phase B", pins: { G: "GH_B", D: "VBUS", S: "PH_B" }, place: { x: 28, y: 20 } });
    expect(part("Q6")).toMatchObject({ group: "Phase C", pins: { G: "GL_C", D: "PH_C", S: "GND" }, place: { x: 46, y: 30, rotate: 180 } });
    // "near" follows its copy; a part outside the group is left as it is.
    expect(part("R3").place).toEqual({ near: "Q3:G" });
    expect(part("R6")).toMatchObject({ pins: { "1": "GL_C", "2": "DRV_GL_C" }, place: { near: "Q6" } });
    expect(part("J1").place).toEqual({ edge: "right", along: 25 });
    // The board's entries for the group's nets are copied too.
    expect(spec.board.currents).toEqual({ PH_A: 10, PH_B: 10, PH_C: 10 });
    expect(spec.board.trackWidths).toEqual([{ nets: ["GH_A", "GL_A", "GH_B", "GL_B", "GH_C", "GL_C"], width: 0.4 }]);
    expect(spec.board.planes!.map((p) => [p.net, (p.area as { around: string[] }).around])).toEqual([["PH_A", ["Q1", "Q2"]], ["PH_B", ["Q3", "Q4"]], ["PH_C", ["Q5", "Q6"]]]);
    expect(spec.board.stitch!.map((st) => [st.net, (st.area as { around: string }).around])).toEqual([["PH_A", "Q1"], ["PH_B", "Q3"], ["PH_C", "Q5"]]);
    // The spec given is left as it was.
    expect(bridge().parts).toHaveLength(6);
  });

  it("says what stops it", () => {
    const with_ = (repeat: unknown, f?: (s: DesignSpec) => void) => {
      const s = bridge();
      (s as { repeat?: unknown }).repeat = repeat;
      f?.(s);
      return expandRepeats(s).problems;
    };
    expect(with_([{ group: "Phase Z", count: 3, rename: { A: ["B", "C"] } }])).toEqual(['"repeat[0]": "group" names the parts\' group to copy; no part is in group "Phase Z"']);
    expect(with_([{ group: "Phase A", count: 1, rename: { A: [] } }])).toEqual([expect.stringMatching(/"count" is how many channels there are, the group included: 2 to 16/)]);
    expect(with_([{ group: "Phase A", count: 3, rename: { A: ["B"] } }])).toEqual(['"repeat[0]": "rename" needs 2 name(s) for each of "A", one for each copy']);
    // A net only the group uses, that no rename changes, would join every channel.
    expect(with_([{ group: "Phase A", count: 3, rename: { A: ["B", "C"] } }], (s) => (s.parts[2]!.pins["1"] = "GATE"))).toEqual([expect.stringMatching(/GATE is used only in group "Phase A" but no "rename" changes it, .* or list it in "shared"$/)]);
    expect(with_([{ group: "Phase A", count: 3, rename: { A: ["B", "C"] }, shared: ["GATE"] }], (s) => (s.parts[2]!.pins["1"] = "GATE"))).toEqual([]);
    // A channel typed out already.
    expect(with_([{ group: "Phase A", count: 3, rename: { A: ["B", "C"] } }], (s) => s.parts.push({ ref: "R9", symbol: "Device:R", value: "1", footprint: "F:R", pins: { "1": "GH_B", "2": "GND" } }))).toEqual([expect.stringMatching(/GH_B is already used outside the group/)]);
  });
});
