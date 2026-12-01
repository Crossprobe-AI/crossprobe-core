/**
 * A footprint's rule areas (an RF module's antenna keep-out) are written in board coordinates in a
 * .kicad_pcb, unlike its pads and drawings. Placing, moving, turning and flipping the footprint must
 * carry them along, and the board model must see them so the pour and the router stay out.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, serialize } from "@crossprobe/kicad-sexpr";
import { boardRoot, checkBoard, findBoardItem, flipFootprint, moveBoardItem, newProject, parseBoard, placeFootprint, projectDesignRules, rotateBoardItem, type Point } from "../src/index.js";

const FOOTPRINTS = process.env.KICAD_FOOTPRINTS!;
const MODULE = join(FOOTPRINTS ?? "", "RF_Module.pretty", "ESP32-C3-WROOM-02.kicad_mod");
const RESISTOR = join(FOOTPRINTS ?? "", "Resistor_SMD.pretty", "R_0603_1608Metric.kicad_mod");
const KICAD_CLI = process.env.KICAD_CLI;
// test-setup sets KICAD_CLI to a bare "kicad-cli" when it finds none: ask it, to know.
let kicad = !!KICAD_CLI;
try {
  if (KICAD_CLI) execFileSync(KICAD_CLI, ["version"], { stdio: "ignore" });
} catch {
  kicad = false;
}

/** The affine map taking three library points to where they are on the board. */
function affine(from: Point[], to: Point[]): (p: Point) => Point {
  const [a, b, c] = from as [Point, Point, Point];
  const [A, B, C] = to as [Point, Point, Point];
  const det = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
  // Columns: where the library's x and y unit steps go.
  const ux = { x: ((B.x - A.x) * (c.y - a.y) - (C.x - A.x) * (b.y - a.y)) / det, y: ((B.y - A.y) * (c.y - a.y) - (C.y - A.y) * (b.y - a.y)) / det };
  const uy = { x: ((C.x - A.x) * (b.x - a.x) - (B.x - A.x) * (c.x - a.x)) / det, y: ((C.y - A.y) * (b.x - a.x) - (B.y - A.y) * (c.x - a.x)) / det };
  return (p) => ({ x: A.x + ux.x * (p.x - a.x) + uy.x * (p.y - a.y), y: A.y + ux.y * (p.x - a.x) + uy.y * (p.y - a.y) });
}

describe.skipIf(!existsSync(MODULE))("a footprint's rule areas", () => {
  it("stay where the footprint puts them, through placing, moving, turning and flipping", () => {
    const mod = readFileSync(MODULE, "utf8");
    const lib = parseBoard(`(kicad_pcb (version 20260206)\n${mod}\n)`).footprints[0]!;
    const libZone = parseBoard(`(kicad_pcb (version 20260206)\n${mod}\n)`).zones[0]!;
    const { files } = newProject("zones");
    const doc = parse(files["zones.kicad_pcb"]!);
    const root = boardRoot(doc);
    const uuid = placeFootprint(root, mod, { at: { x: 120, y: 110 }, reference: "U1", value: "ESP32-C3-WROOM-02", libId: "RF_Module:ESP32-C3-WROOM-02" });
    const node = findBoardItem(root, uuid)!;

    // Pads are the reference: the keep-out's corners must map from the library exactly as three of them do.
    const check = (when: string) => {
      const board = parseBoard(serialize(doc));
      const fp = board.footprints.find((f) => f.uuid === uuid)!;
      const zone = board.zones.find((z) => z.footprint === uuid);
      expect(zone, when).toBeDefined();
      expect(zone!.keepout && zone!.noTracks && zone!.noCopperPour, when).toBe(true);
      const pick = ["1", "9", "10"];
      const map = affine(pick.map((n) => lib.pads.find((p) => p.number === n)!.at), pick.map((n) => fp.pads.find((p) => p.number === n)!.at));
      zone!.outline.forEach((q, i) => {
        const want = map(libZone.outline[i]!);
        expect(Math.hypot(q.x - want.x, q.y - want.y), `${when}, corner ${i}`).toBeLessThan(1e-4);
      });
      return { board, zone: zone! };
    };
    const placed = check("placed");
    // Placed at (120, 110), unturned: the library's corners moved by the anchor.
    expect(placed.zone.outline[0]).toEqual({ x: libZone.outline[0]!.x + 120, y: libZone.outline[0]!.y + 110 });
    moveBoardItem(node, 5, -3);
    check("moved");
    rotateBoardItem(node, 90);
    check("turned about its anchor");
    rotateBoardItem(node, 30, { x: 100, y: 100 });
    check("turned about another point");
    flipFootprint(node);
    const flipped = check("flipped");
    expect(flipped.zone.layers).toContain("B.Cu");

    if (!kicad) return;
    // KiCad agrees: the module matches its library copy (the keep-out is where the library puts it).
    const dir = mkdtempSync(join(tmpdir(), "crossprobe-fpzone-"));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), f.endsWith(".kicad_pcb") ? serialize(doc) : text);
    try {
      execFileSync(KICAD_CLI!, ["pcb", "drc", "--severity-all", "--format", "json", "-o", join(dir, "drc.json"), join(dir, "zones.kicad_pcb")], { stdio: "ignore" });
    } catch {
      // The report is still written.
    }
    const drc = JSON.parse(readFileSync(join(dir, "drc.json"), "utf8"));
    expect(drc.violations.filter((v: { type: string }) => v.type === "lib_footprint_mismatch")).toEqual([]);
  });

  it("keep other footprints and pads out, in our DRC as in KiCad's", () => {
    const { files } = newProject("keepout");
    const doc = parse(files["keepout.kicad_pcb"]!);
    const root = boardRoot(doc);
    placeFootprint(root, readFileSync(MODULE, "utf8"), { at: { x: 120, y: 110 }, reference: "U1", value: "ESP32-C3-WROOM-02", libId: "RF_Module:ESP32-C3-WROOM-02" });
    // The antenna keep-out runs 14 mm either side of the module and from 7.1 to 18.1 mm above its anchor:
    // R1 sits in it beside the antenna, R2 just below it.
    const r = readFileSync(RESISTOR, "utf8");
    placeFootprint(root, r, { at: { x: 131, y: 97 }, reference: "R1", value: "10k", libId: "Resistor_SMD:R_0603_1608Metric" });
    placeFootprint(root, r, { at: { x: 131, y: 105 }, reference: "R2", value: "10k", libId: "Resistor_SMD:R_0603_1608Metric" });
    const text = serialize(doc);
    const ours = checkBoard(parseBoard(text), projectDesignRules(files["keepout.kicad_pro"]!)).filter((v) => v.type === "items_not_allowed");
    // The footprint and both its pads, and nothing of U1's own (the area is its own) or of R2.
    expect(ours.map((v) => v.items[1]!.description).sort()).toEqual(["Footprint R1", "SMD pad 1 [<no net>] of R1", "SMD pad 2 [<no net>] of R1"]);

    if (!kicad) return;
    const dir = mkdtempSync(join(tmpdir(), "crossprobe-fpkeepout-"));
    for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, f), f.endsWith(".kicad_pcb") ? text : t);
    try {
      execFileSync(KICAD_CLI!, ["pcb", "drc", "--severity-all", "--format", "json", "-o", join(dir, "drc.json"), join(dir, "keepout.kicad_pcb")], { stdio: "ignore" });
    } catch {
      // The report is still written.
    }
    const drc = JSON.parse(readFileSync(join(dir, "drc.json"), "utf8"));
    const theirs = drc.violations.filter((v: { type: string }) => v.type === "items_not_allowed");
    expect(theirs.length).toBe(ours.length);
    for (const v of theirs) expect(v.items.map((i: { description: string }) => i.description).join(" ")).toContain("R1");
  });
});
