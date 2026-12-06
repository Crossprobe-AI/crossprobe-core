/** Requirements: file parsing and the rule checks, on a small generated project. */
import { describe, expect, it } from "vitest";
import { parseRequirements, serializeRequirements, validRequirement, checkRequirement, type Requirement } from "../src/requirements/requirements";
import type { ProjectView } from "../src/render/types";

const project = {
  components: [
    { reference: "U1", value: "AP9999", libId: "Regulator:AP9999", footprint: "Package_TO_SOT_SMD:SOT-23-5", description: "LDO", dnp: false },
    { reference: "J1", value: "USB_C", libId: "Connector:USB_C", footprint: "Connector_USB:USB_C_Receptacle", description: "", dnp: false },
    { reference: "R1", value: "10k", libId: "Device:R", footprint: "Resistor_SMD:R_0402_1005Metric", description: "", dnp: true },
    { reference: "D1", value: "Green", libId: "Device:LED", footprint: "LED_SMD:LED_0603_1608Metric", description: "Light emitting diode", dnp: false },
    { reference: "C1", value: "100n", libId: "Device:C", footprint: "Capacitor_SMD:C_0402_1005Metric", description: "Unpolarized capacitor", dnp: false },
  ],
  nets: [
    { name: "+5V", aliases: [], nodes: [{ reference: "J1", pin: "1" }, { reference: "U1", pin: "1" }] },
    { name: "/D+", aliases: [], nodes: [{ reference: "J1", pin: "2" }] },
  ],
  board: {
    copperLayers: ["F.Cu", "B.Cu"],
    outline: [{ points: [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 50 }, { x: 0, y: 50 }] }],
    footprints: [],
    tracks: [
      { net: "+5V", width: 0.5, layer: "F.Cu", start: { x: 5, y: 5 }, end: { x: 15, y: 5 } },
      { net: "+5V", width: 0.25, layer: "F.Cu", start: { x: 20, y: 5 }, end: { x: 30, y: 5 } },
    ],
  },
} as unknown as ProjectView;

const run = (r: object) => checkRequirement(project, { id: "r", title: "t", ...r } as Requirement);

describe("requirements", () => {
  it("drops malformed entries and duplicates, never throws", () => {
    const text = JSON.stringify({ version: 1, requirements: [{ id: "a", title: "A", kind: "net_present", net: "+5V" }, { id: "a", title: "dup", kind: "net_present", net: "x" }, { id: "b", title: "B", kind: "board_size" }, { id: "c", title: "C", kind: "nope" }, 7] });
    expect(parseRequirements(text).map((r) => r.id)).toEqual(["a"]);
    expect(parseRequirements("not json")).toEqual([]);
    expect(parseRequirements(undefined)).toEqual([]);
    expect(validRequirement({ id: "x", title: "y", kind: "min_track_width", net: "+5V", minWidthMm: -1 })).toBeUndefined();
  });
  it("round-trips through the file", () => {
    const r = validRequirement({ id: "a", title: "A", kind: "board_layers", maxLayers: 4 })!;
    expect(parseRequirements(serializeRequirements([r]))).toEqual([r]);
  });
  it("board size, either way round", () => {
    expect(run({ kind: "board_size", maxWidthMm: 50, maxHeightMm: 40 }).status).toBe("pass");
    expect(run({ kind: "board_size", maxWidthMm: 30, maxHeightMm: 60 }).status).toBe("fail");
    expect(checkRequirement({ ...project, board: undefined } as ProjectView, { id: "r", title: "t", kind: "board_size", maxWidthMm: 1 }).status).toBe("unknown");
  });
  it("layers, nets, connectors, parts", () => {
    expect(run({ kind: "board_layers", layers: 4 }).status).toBe("fail");
    expect(run({ kind: "board_layers", maxLayers: 2 }).status).toBe("pass");
    expect(run({ kind: "net_present", net: "+5V" }).status).toBe("pass");
    expect(run({ kind: "net_present", net: "+3V3" }).status).toBe("fail");
    expect(run({ kind: "connector_nets", reference: "j1", nets: ["+5V", "D+"] }).status).toBe("pass");
    expect(run({ kind: "connector_nets", reference: "J1", nets: ["D-"] }).status).toBe("fail");
    expect(run({ kind: "part_count", match: "regulator", min: 1, max: 1 }).status).toBe("pass");
    expect(run({ kind: "part_count", match: "^10k$", min: 1 }).status).toBe("fail"); // DNP parts don't count
    expect(run({ kind: "part_count", match: "(", min: 1 }).status).toBe("unknown");
  });
  it("part count: each field on its own, by reference prefix", () => {
    const refs = (r: object) => run({ kind: "part_count", min: 0, ...r }).references;
    expect(refs({ match: "LED_0603" })).toEqual(["D1"]); // the footprint
    expect(refs({ match: "^J1$" })).toEqual(["J1"]); // the reference
    expect(refs({ match: "^green$" })).toEqual(["D1"]); // the value, whole
    expect(refs({ match: "Device:C$" })).toEqual(["C1"]); // the symbol
    expect(refs({ match: "capacitor" })).toEqual(["C1"]); // the description
    expect(refs({ match: "0402" })).toEqual(["C1"]); // R1 is DNP
    expect(refs({ prefix: "D" })).toEqual(["D1"]); // not every part with a "d" somewhere
    expect(refs({ prefix: "c", match: "100n" })).toEqual(["C1"]);
    expect(run({ kind: "part_count", prefix: "D", max: 0 }).detail).toBe('1 part(s) match reference prefix "D", at most 0 allowed.');
    expect(validRequirement({ id: "x", title: "y", kind: "part_count", min: 1 })).toBeUndefined(); // needs match or prefix
    expect(validRequirement({ id: "x", title: "y", kind: "part_count", prefix: "D1", min: 1 })).toBeUndefined(); // letters only
  });
  it("part count: a reference prefix in linear time", () => {
    const long = { reference: "0".repeat(40000) + "\n", value: "", libId: "", footprint: "", description: "", dnp: false };
    const many = { ...project, components: [...project.components, long, { ...long, reference: "#PWR01" }, { ...long, reference: "U?" }] } as ProjectView;
    const start = performance.now();
    const hits = (prefix: string) => checkRequirement(many, { id: "r", title: "t", kind: "part_count", prefix, min: 0 }).references;
    expect(hits("U")).toEqual(["U1", "U?"]);
    expect(hits("#PWR")).toEqual(["#PWR01"]);
    expect(performance.now() - start).toBeLessThan(200); // a backtracking pattern took ~700 ms on the long reference
  });
  it("power budget and track width", () => {
    expect(run({ kind: "power_budget", net: "+5V", supplyMa: 500, loads: [{ reference: "U1", maxMa: 300 }] }).status).toBe("pass");
    expect(run({ kind: "power_budget", net: "+5V", supplyMa: 200, loads: [{ reference: "U1", maxMa: 300 }] }).status).toBe("fail");
    expect(run({ kind: "power_budget", net: "+5V", supplyMa: 500, loads: [{ reference: "R1", maxMa: 1 }] }).status).toBe("fail");
    expect(run({ kind: "min_track_width", net: "+5V", minWidthMm: 0.3 }).status).toBe("fail");
    expect(run({ kind: "min_track_width", net: "+5V", minWidthMm: 0.2 }).status).toBe("pass");
    expect(run({ kind: "min_track_width", net: "/D+", minWidthMm: 0.2 }).status).toBe("unknown");
    expect(run({ kind: "min_track_width", net: "+5V", minWidthMm: 0.3 }).detail).toMatch(/0\.25 mm, under 0\.3, from \(20, 5\) to \(30, 5\) on F\.Cu/);
  });
  it("min track width: a neck out of a fine-pitch pad does not count", () => {
    // A 0.35 mm neck from U1 pad 5, 0.8 mm long, then the net at 0.5 mm; a 0.35 mm stretch elsewhere does count.
    const pad = { number: "5", net: "+5V", at: { x: 10, y: 10 }, size: { x: 0.24, y: 0.8 } };
    const neck = { net: "+5V", width: 0.35, layer: "F.Cu", start: { x: 10, y: 10 }, end: { x: 10, y: 10.8 } };
    const on = { net: "+5V", width: 0.5, layer: "F.Cu", start: { x: 10, y: 10.8 }, end: { x: 10, y: 20 } };
    const board = { ...project.board!, footprints: [{ reference: "U1", pads: [pad] }], tracks: [neck, on] } as unknown as ProjectView["board"];
    const check = (b: ProjectView["board"]) => checkRequirement({ ...project, board: b } as ProjectView, { id: "r", title: "t", kind: "min_track_width", net: "+5V", minWidthMm: 0.5 });
    const ok = check(board);
    expect(ok.status).toBe("pass");
    expect(ok.detail).toMatch(/Thinnest track on \+5V is 0\.5 mm .*Narrower only where it leaves U1:5 \(0\.35 mm/);
    expect(check({ ...board!, tracks: [neck, on, { ...neck, start: { x: 10, y: 20 }, end: { x: 10, y: 25 } }] }).status).toBe("fail");
    // Not a neck when it never widens: a thin stub to nowhere.
    expect(check({ ...board!, tracks: [neck] }).status).toBe("fail");
  });
});

import { requirementFromForm } from "../src/requirements/requirements";
describe("requirement editor", () => {
  it("builds requirements from text inputs", () => {
    expect(requirementFromForm("power_budget", "a", "5V", { net: "+5V", supplyMa: "500", loads: "U1:300, J1:20" })).toMatchObject({ kind: "power_budget", supplyMa: 500, loads: [{ reference: "U1", maxMa: 300 }, { reference: "J1", maxMa: 20 }] });
    expect(requirementFromForm("connector_nets", "a", "t", { reference: "J1", nets: "D+, D-" })).toMatchObject({ nets: ["D+", "D-"] });
    expect(requirementFromForm("board_size", "a", "t", {})).toBeUndefined();
    expect(requirementFromForm("board_size", "a", "t", { maxWidthMm: "abc" })).toBeUndefined();
    expect(requirementFromForm("power_budget", "a", "t", { net: "+5V", supplyMa: "5", loads: "U1" })).toBeUndefined();
  });
});
