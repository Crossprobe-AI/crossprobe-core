/**
 * KiCad 5 symbol libraries (.lib) read as the .kicad_sym KiCad saves them as: the pins exactly (what
 * a part connects by), the fields and footprint filters, aliases, and the drawing. Compared with
 * `kicad-cli sym upgrade` when KiCad is installed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { arg, findChild, findChildren, headOf, isList, parse, serialize, type List } from "@crossprobe/kicad-sexpr";
import { legacySymbolLibrary, legacySymbolNames, specSymbol } from "../src/index.js";

const KICAD_CLI = process.env.KICAD_CLI;

const LIB = `EESchema-LIBRARY Version 2.4
#encoding utf-8
#
# OPAMP_DUAL
#
${readBody()}`;

function readBody(): string {
  return [
    "DEF OPAMP_DUAL U 0 20 Y Y 3 L N",
    'F0 "U" 0 200 50 H V L CNN',
    'F1 "OPAMP_DUAL" 0 -200 50 H V L CNN',
    'F2 "Package_SO:SOIC-8" 0 0 50 H I C CNN',
    'F3 "" 0 0 50 H I C CNN',
    'F4 "Acme" 0 0 50 H I C CNN "Manufacturer"',
    "ALIAS OPAMP_DUAL2",
    "$FPLIST",
    " SOIC*",
    " DIP*",
    "$ENDFPLIST",
    "DRAW",
    "P 4 1 1 10 200 0 -200 200 -200 -200 200 0 f",
    "X ~ 1 300 0 100 L 50 50 1 1 O",
    "X - 2 -300 -100 100 R 50 50 1 1 I",
    "X + 3 -300 100 100 R 50 50 1 1 I",
    "P 4 2 1 10 200 0 -200 200 -200 -200 200 0 f",
    "X ~ 7 300 0 100 L 50 50 2 1 O",
    "X - 6 -300 -100 100 R 50 50 2 1 I I",
    "X + 5 -300 100 100 R 50 50 2 1 I C",
    "S -50 -50 50 50 3 0 0 N",
    "X V- 4 0 -200 150 U 50 50 3 1 W",
    "X V+ 8 0 200 150 D 50 50 3 1 W",
    "X NC 9 100 100 0 L 50 50 3 1 N N",
    "C 0 0 75 0 1 6 N",
    "A 0 0 100 0 900 0 1 6 N 100 0 0 100",
    "A 50 50 80 1800 -900 0 1 0 F -30 50 50 -30",
    "T 0 0 -150 50 0 0 1 Hello~World Normal 0 C C",
    "ENDDRAW",
    "ENDDEF",
    "#",
    "#End Library",
    "",
  ].join("\n");
}

/** What is compared: each symbol's properties, and each drawing's items with their numbers. */
function summary(text: string) {
  const lib = parse(text).children[0] as List;
  return findChildren(lib, "symbol").map((s) => ({
    name: String(arg(s, 0)),
    extends: findChild(s, "extends") ? String(arg(findChild(s, "extends")!, 0)) : undefined,
    properties: findChildren(s, "property").map((p) => [String(arg(p, 0)), String(arg(p, 1)), atOf(findChild(p, "at"))]),
    units: findChildren(s, "symbol")
      .map((u) => ({
        name: String(arg(u, 0)),
        items: u.children
          .filter((c): c is List => isList(c) && headOf(c) !== "symbol")
          .map((c) => (headOf(c) === "pin" ? pinOf(c) : shapeOf(c)))
          .sort(),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  }));
}
const atOf = (at: List | undefined) => (at ? at.children.slice(1).map((_, i) => String(arg(at, i))).join(" ") : "");
const pinOf = (p: List) =>
  `pin ${arg(p, 0)} ${arg(p, 1)} at ${atOf(findChild(p, "at"))} len ${arg(findChild(p, "length")!, 0)} ` +
  `${String(arg(findChild(p, "name")!, 0))}/${String(arg(findChild(p, "number")!, 0))}${findChild(p, "hide") ? " hidden" : ""}`;
const shapeOf = (s: List) =>
  `${headOf(s)} ${s.children
    .slice(1)
    .filter((c): c is List => isList(c) && ["start", "mid", "end", "center", "radius", "at", "pts", "fill"].includes(headOf(c)!))
    .map((c) => serialize(c).replace(/\s+/g, " ").replace(/ \)/g, ")"))
    .join(" ")}${headOf(s) === "text" ? ` ${String(arg(s, 0))}` : ""}`;

describe("a KiCad 5 symbol library", () => {
  const text = legacySymbolLibrary(LIB);

  it("names its parts and their aliases", () => {
    expect(legacySymbolNames(LIB)).toEqual(["OPAMP_DUAL", "OPAMP_DUAL2"]);
  });

  it("is read with its units, pins, fields and footprint filters", () => {
    const [part, alias] = summary(text);
    expect(part!.units.map((u) => u.name)).toEqual(["OPAMP_DUAL_0_1", "OPAMP_DUAL_1_1", "OPAMP_DUAL_2_1", "OPAMP_DUAL_3_0", "OPAMP_DUAL_3_1"]);
    expect(part!.units.find((u) => u.name === "OPAMP_DUAL_2_1")!.items).toContain("pin input inverted at -7.62 -2.54 0 len 2.54 -/6");
    expect(part!.units.find((u) => u.name === "OPAMP_DUAL_3_1")!.items).toContain("pin no_connect line at 2.54 2.54 180 len 0 NC/9 hidden");
    expect(part!.properties.map((p) => p[0])).toEqual(["Reference", "Value", "Footprint", "Datasheet", "Description", "Manufacturer", "ki_locked", "ki_fp_filters"]);
    expect(alias).toMatchObject({ name: "OPAMP_DUAL2", extends: "OPAMP_DUAL" });
    expect(alias!.properties.find((p) => p[0] === "Value")![1]).toBe("OPAMP_DUAL2");
  });

  it("gives a spec its part, or its alias", () => {
    expect(findChildren(specSymbol(LIB, "Old:OPAMP_DUAL"), "symbol").length).toBe(5);
    expect(specSymbol(LIB, "Old:OPAMP_DUAL2")).toBeTruthy();
  });

  it.skipIf(!KICAD_CLI || !existsSync(KICAD_CLI))("matches what KiCad saves it as", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-lib-"));
    writeFileSync(join(dir, "old.lib"), LIB);
    execFileSync(KICAD_CLI!, ["sym", "upgrade", "-o", join(dir, "new.kicad_sym"), join(dir, "old.lib")], { stdio: "ignore" });
    const kicad = summary(readFileSync(join(dir, "new.kicad_sym"), "utf8"));
    const ours = summary(text);
    expect(ours.map((s) => s.units)).toEqual(kicad.map((s) => s.units));
    expect(ours.map((s) => s.properties)).toEqual(kicad.map((s) => s.properties));
  });
});
