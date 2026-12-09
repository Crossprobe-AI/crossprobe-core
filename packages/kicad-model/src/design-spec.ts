/**
 * A design spec: a whole small board described the way an engineer (or an
 * assistant) states it, with no coordinates. It lists the parts (KiCad
 * library symbol, value, footprint), the net each pin goes to, and the board
 * (size, layers, where a connector must sit). Everything else is worked out
 * here, deterministically:
 *
 * - `checkDesignSpec` finds what cannot be built (unknown symbol or pin, a
 *   footprint with other pad numbers than the symbol's pins, a net with one pin);
 * - `layoutDesignSheet` gives every symbol a place on the sheet, grouped under
 *   headings, and picks the paper that holds them;
 * - `designBlockSpec` turns that into a block spec, so the schematic comes
 *   from the same generator as the design blocks (design-block.ts);
 * - `placeParts` puts the footprints inside the board outline, each part next
 *   to what it connects to.
 *
 * The caller (the app's design builder) strings these together with Update
 * PCB, the pour and the autorouter, and reports what the checks say. A spec
 * is the reviewable source of a generated design: change it and build again.
 */
import type { List } from "@crossprobe/kicad-sexpr";
import { arg, findChild, findChildren, headOf, isList, list, parse, serialize, setArg, str, sym, walk } from "@crossprobe/kicad-sexpr";
import type { BlockPart, BlockSpec } from "./design-block.js";
import { libPins, padsOfPin, pinsFor, type LibPinGeom } from "./design-block.js";
import { PIN_TYPES, symbolUnits } from "./symbol-edit.js";
import type { Point } from "./geometry.js";
import type { Footprint, Zone } from "./board.js";
import { STACKUPS, type StackupSpec } from "./board-edit.js";
import { pairWidthFor, stackupMicrostrip, traceWidthFor } from "./impedance.js";
import { chainOutlines } from "./outline-chain.js";
import { resolveLibrarySymbol } from "./library.js";
import { stackedPinNumbers } from "./connectivity.js";
import { expandRepeats, type DesignRepeat } from "./design-repeat.js";
import { expandKelvin } from "./design-kelvin.js";
import { PAPER_SIZES } from "./page-settings.js";
import { rectangleOutline, type RectCutout } from "./zone-fill.js";
import type { DesignIsolate } from "./design-isolate.js";
import { isLegacySymbolLibrary, legacySymbolLibrary } from "./legacy-symbols.js";

export interface DesignPart {
  /** Reference designator, e.g. "U1". */
  ref: string;
  /** "Library:Symbol", from KiCad's symbol libraries. */
  symbol: string;
  value: string;
  /** "Library:Footprint", from KiCad's footprint libraries. */
  footprint: string;
  /**
   * Pin number (or pin name) → net name. A multi-unit symbol's pins are listed together, whatever
   * unit they are in: every unit is placed on the sheet, each with its own pins.
   */
  pins: Record<string, string>;
  /** Pins not listed: `no_connect` flags them as unused; the default leaves them open, so ERC reports them. */
  otherPins?: "no_connect" | "ignore";
  dnp?: boolean;
  /** Further fields, e.g. { "MPN": "AP2112K-3.3TRG1", "Datasheet": "https://…" }. */
  fields?: Record<string, string>;
  /** Functional group ("Power", "MCU"): its parts sit together on the sheet, under this heading, and on the board. */
  group?: string;
  /** Why this part and value: the source or the reasoning. Kept in the spec and shown in the report. */
  why?: string;
  /**
   * Where the footprint goes. `x`, `y`: its anchor in mm from the board's top-left corner (fixed).
   * `edge`: against that board edge (connectors). `rotate`: degrees, counter-clockwise, as in KiCad.
   * `align` (with `edge`): where along the edge, "start" (left or top), "center" or "end" (right or bottom).
   * `along` (with `edge`, instead of `align`): where along the edge the part's middle goes, mm from the
   * board's top-left corner (its x on the top or bottom edge, its y on the left or right): connectors
   * on opposite edges level with each other.
   * `overhang` (with `edge`): how far the part's body may hang over that edge, mm (a module whose antenna end is to be off the board).
   * The body is the footprint's fab outline, not its courtyard, which for a module can include the keep-out past its antenna.
   * It hangs less where that much would bring its pads closer to the edge than the board's copper edge clearance.
   * `near`: the reference of a part to sit beside, whatever the nets say; or "U1:1", one of that
   * part's pins, to sit as close to that pad as the courtyards allow (a decoupling capacitor at the
   * supply pin of a large module).
   * Without it the part is placed next to what it connects to.
   * `within` (with `near`): the most it may be from what `near` names, mm: the gap between that pin's
   * pad and the nearest of the part's pads (copper edge to edge), or between the two parts' outlines. A build that
   * cannot keep to it says so and stops, before routing.
   * `side`: "back" puts the part on the bottom of the board, flipped as KiCad flips it (turned by
   * `rotate` first, then mirrored left/right in place); `x` and `y` are still seen from the front.
   * A part on one side may sit over a surface-mount part on the other; a through-hole part takes both.
   */
  place?: { x?: number; y?: number; rotate?: number; edge?: "left" | "right" | "top" | "bottom"; align?: "start" | "center" | "end"; along?: number; overhang?: number; near?: string; within?: number; side?: "front" | "back" };
  /**
   * Vias in the pads that tracks can't leave between their neighbours (a fine-pitch BGA's inner
   * balls), reached from the layers below. Balls of one net side by side share one via, joined on
   * top. Each via is as large as its pad allows within the board's minimums (a net class with small
   * vias brings those down). The board house fills and caps them (via-in-pad), which costs extra.
   */
  viaInPad?: boolean;
  /**
   * Fan a BGA out before routing (dogbone fan-out, fanoutBga): the outer two rings of balls leave on
   * top, the others get a short track to a via between four balls and leave on the layers below,
   * ground and power balls a via into their plane. The vias are the nets' class's, so a 0.8 mm pitch
   * wants a net class with a 0.45/0.2 mm via and a clearance under 0.15 mm for all the BGA's nets.
   */
  fanout?: boolean;
  /**
   * Kelvin connections (a current shunt's sense lines): pin → the net of the line that measures at
   * its pad, e.g. {"1": "ISENSE_A_P", "2": "ISENSE_A_N"} on a shunt between PH_A and GND. Each pin gets a
   * net tie beside its pad (Device:NetTie_2), the only place where its net and the sense net meet; the
   * amplifier's inputs go on the sense nets. Written out by expandKelvin before the spec is checked.
   */
  kelvin?: Record<string, string>;
}

export interface DesignBoard {
  /** Outline size in mm: a rectangle, less the cut-outs. */
  width: number;
  height: number;
  /** Radius of the outline's four corners, mm. */
  cornerRadius?: number;
  /**
   * Rectangles removed from the outline, in mm from the board's top-left corner: one that reaches an
   * edge is a notch (under a module's antenna, round a connector's body), one inside is a hole or a
   * slot. `radius` rounds its corners. Nothing is placed, routed or poured there.
   */
  cutouts?: RectCutout[];
  /** Copper layers, 2 (default) or 4. */
  layers?: 2 | 4;
  /** Net of the ground pour (back layer on 2 layers, first inner layer on 4). Default "GND" when the design has that net; `null` for no pour. */
  pour?: string | null;
  /**
   * Power planes and pours, besides the ground pour (which takes In1.Cu on 4 layers, B.Cu on 2):
   * each a net on one layer, over the whole board or an area of it. Every SMD pin of a plane's net gets
   * a via into it (a BGA's supply balls one each, between the balls); what the plane doesn't reach is
   * routed. Several nets may share a layer, each in its area (a split plane: +3V3 over the board with a
   * +1V1 island under an FPGA's core balls): an area is poured over a whole-layer plane, a net's areas
   * on one layer merge into one pour (overlapping rectangles make an L or a corridor), and a net listed
   * later is poured over one listed earlier. A plane takes its layer from the escapes of a fanned-out
   * BGA's inner balls: on 4 layers, a whole-layer plane on In2.Cu leaves them the bottom layer only.
   * On an outer layer (either board) a plane is a pour over an area, for current: a phase node over
   * its FETs' pads, a supply over its input capacitors. Its pads join it whole and get no via.
   */
  planes?: DesignPlane[];
  /**
   * Stitching vias: for each net, vias on a grid `pitch` mm apart (default 2) over `area` (default the
   * whole board), wherever the net's pours (the ground pour, its planes) cover the via on two copper
   * layers or more, so the layers carry the current or the return together. Placed after routing,
   * where they keep every clearance.
   */
  stitch?: DesignStitch[];
  /**
   * The board's own rules, for every net no class says otherwise for (KiCad's Default net class):
   * clearance, track width, via diameter and drill, mm, e.g. a board house's finer process for a
   * 0.4 mm pitch part ({ "clearance": 0.1, "trackWidth": 0.15 }). The board's minimums come down to
   * them. What it leaves out stays at KiCad's defaults (0.2 mm clearance and tracks, 0.6/0.3 mm vias).
   */
  rules?: DesignRulesSpec;
  /** Wider tracks for nets, e.g. [{ "nets": ["+5V", "+3V3"], "width": 0.5 }]. Net names may use * and ?. */
  trackWidths?: Array<{ nets: string[]; width: number }>;
  /**
   * The current each net carries, amperes, e.g. { "+24V": 4, "MOTOR_A": 2 }: its tracks are made as
   * wide as IPC-2221 asks for that current on an outer layer ("copper.outer", default 1 oz) with a 10 °C rise
   * (currentTrackWidth), or as wide as "trackWidths" gives, whichever is wider. They neck down only
   * for the stretch out of a fine-pitch pad.
   */
  currents?: Record<string, number>;
  /**
   * Copper weight in oz per square foot (1 oz is 35 µm): "outer" for F.Cu and B.Cu (default 1),
   * "inner" for a 4-layer board's In1.Cu and In2.Cu (default 0.5). Written into the board's stackup;
   * currents take tracks as wide as IPC-2221 asks for on the outer weight (2 oz halves them).
   */
  copper?: { outer?: number; inner?: number };
  /**
   * The fab's build-up, by the name its impedance calculator gives it (see STACKUPS: "JLC04161H-7628",
   * JLCPCB's default 4-layer 1.6 mm build, or "JLC04161H-3313", with thin prepreg under the outer
   * layers): written into the board's stackup, and what a net class's "impedance" is worked out on.
   * It sets the copper weights too. Order the board with the same build-up.
   */
  stackup?: string;
  /**
   * The working voltage of nets that carry more than logic levels, volts (DC or AC peak), e.g.
   * { "VBUS": 48, "PH_*": 48 }; names may use * and ?. Each such net keeps from every other net the
   * spacing IPC-2221 asks for bare copper on an outer layer at that voltage (voltageClearance: 0.6 mm
   * from 31 V to 150 V), through a net class of its own (which keeps its width and its class's other
   * rules). A part whose own pads are closer than that (a gate driver's QFN, with 48 V and logic pins
   * side by side) keeps its own spacing between the items over it: a rule area over it and a custom rule.
   */
  voltages?: Record<string, number>;
  /**
   * Net classes, for nets that need other rules than the board's: finer tracks, clearance and vias
   * to reach a fine-pitch BGA's inner balls, or a differential pair's width and gap. Each becomes a
   * KiCad net class; what it leaves out comes from the default class. Net names may use * and ?.
   */
  netClasses?: DesignNetClass[];
  /**
   * Nets kept to about the same length (an HDMI link's lanes, each pair's P and N). Each entry becomes
   * a KiCad skew rule in the project's .kicad_dru, which KiCad's DRC checks; the builder adds
   * meanders to the shorter nets after routing. `nets` may use * and ?. `maxSkew`: how much shorter
   * than the longest a net may be, mm (KiCad's measure: tracks and each via's depth). `pairs`: compare
   * only each differential pair's two nets with each other (KiCad's within_diff_pairs), not all the
   * nets. A net may be in one group only: KiCad holds a net to the last skew rule it matches.
   */
  lengthMatch?: DesignLengthMatch[];
  /**
   * Areas to keep clear, in mm from the board's top-left corner: under a module, around an antenna.
   * `keepOut` lists what stays out: "parts", "tracks", "vias", "pour". `side` limits tracks and pour to
   * the front or back copper (default both); parts and vias are kept out whatever the side.
   */
  keepouts?: DesignKeepout[];
  /**
   * What goes on the silkscreen besides the parts' own markings: the board's name and version, a
   * date or a URL, labels by connectors, a logo. Parts are kept off each item (tracks may run under
   * it: the solder mask covers them).
   */
  silkscreen?: DesignSilkscreen[];
}

/**
 * An item on the silkscreen (board.silkscreen): a line of `text`, or a `logo`. `x`, `y`: where it
 * goes, mm from the board's top-left corner, seen from the front (the text's middle, the logo's
 * anchor). `rotate`: degrees counter-clockwise. `side`: "back" puts it on the bottom, mirrored so
 * that it reads from below.
 */
export interface DesignSilkscreen {
  /** One line of text, in KiCad's stroke font. */
  text?: string;
  /** Letter height, mm (default 1.5; at least 0.8, which most board houses print legibly). */
  size?: number;
  /**
   * A footprint that is drawn on the silkscreen only, as "Library:Name": KiCad's Symbol library has
   * logos (OSHW-Logo2_9.8x8mm_SilkScreen, CE-Logo_8.5x6mm_SilkScreen), or carry one in "libraries".
   */
  logo?: string;
  x: number;
  y: number;
  rotate?: number;
  side?: "front" | "back";
}

/** Stitching vias for a net between its pours (board.stitch). */
export interface DesignStitch {
  net: string;
  /** Where; default the whole board. As a plane's area: a rectangle, or round parts. */
  area?: DesignPlane["area"];
  /** Distance between the vias, mm, 1 to 20 (default 2). */
  pitch?: number;
}

/** A power plane (board.planes). */
export interface DesignPlane {
  net: string;
  /**
   * A copper layer. An inner one ("In1.Cu" or "In2.Cu" on 4 layers; In1.Cu holds the ground pour
   * unless "pour" is null) may be poured over the whole board. An outer one ("F.Cu", "B.Cu") needs an
   * area: copper for current round a power stage (a phase node over its FETs' pads, a supply over its
   * input capacitors), poured over the ground pour there.
   */
  layer: string;
  /**
   * Where it is poured; default the whole board. A rectangle in mm from the board's top-left corner,
   * or round parts: the box of their courtyards (one part's reference, or several) grown by `margin`
   * mm (default 1), wherever they are placed.
   */
  area?: { x: number; y: number; width: number; height: number } | { around: string | string[]; margin?: number };
  /**
   * How the net's pads join it: "solid" (whole pads, for current) or "thermal" (spokes, easier to
   * solder by hand). Default solid on an outer layer, thermal on an inner one.
   */
  connect?: "solid" | "thermal";
}

/** Nets matched in length (board.lengthMatch), in mm. */
export interface DesignLengthMatch {
  /** The rule's name in KiCad (default "Length match 1", "Length match 2", … in order). */
  name?: string;
  nets: string[];
  maxSkew: number;
  pairs?: boolean;
}

/** A group's placement wishes (spec.groups). */
export interface DesignGroup {
  awayFrom?: string[];
  distance?: number;
  /** On a tongue of board in a corner of this edge, cut free by a slot with one bridge (isolateGroups). */
  isolate?: DesignIsolate;
}

/** The default distance between groups kept apart (spec.groups[].awayFrom), mm. */
export const GROUP_DISTANCE = 10;

/**
 * The groups each group keeps away from (spec.groups[].awayFrom), both ways round, with the distance:
 * the larger where both ask.
 */
export function groupSeparations(spec: Pick<DesignSpec, "groups">): Map<string, Array<{ group: string; distance: number }>> {
  const out = new Map<string, Map<string, number>>();
  const add = (a: string, b: string, d: number) => {
    const m = out.get(a) ?? out.set(a, new Map()).get(a)!;
    m.set(b, Math.max(m.get(b) ?? 0, d));
  };
  for (const [g, w] of Object.entries(spec.groups ?? {}))
    for (const h of w?.awayFrom ?? []) {
      if (h === g) continue;
      add(g, h, w.distance ?? GROUP_DISTANCE);
      add(h, g, w.distance ?? GROUP_DISTANCE);
    }
  return new Map([...out].map(([g, m]) => [g, [...m].map(([group, distance]) => ({ group, distance }))]));
}

/** A net class in a design spec (board.netClasses), in mm. */
/** The board's default rules in a design spec (board.rules), mm. */
export interface DesignRulesSpec {
  clearance?: number;
  trackWidth?: number;
  viaDiameter?: number;
  viaDrill?: number;
}

export interface DesignNetClass {
  /** Its name in KiCad (default "Class_1", "Class_2", … in order). */
  name?: string;
  nets: string[];
  trackWidth?: number;
  clearance?: number;
  viaDiameter?: number;
  viaDrill?: number;
  /** A differential pair's track width and the gap between its two tracks (nets named …_P and …_N, or …+ and …-; USB's …DP and …DM route as a pair too, at least the clearance apart). */
  diffPairWidth?: number;
  diffPairGap?: number;
  /**
   * The impedance the class's tracks should have on their own, ohms (50 for an RF line): its track
   * width is worked out for an outer layer over the plane below it, on "board.stackup" (else
   * JLC04161H-7628 on 4 layers, 1.6 mm FR4 on 2). Instead of "trackWidth".
   */
  impedance?: number;
  /**
   * A differential pair's impedance, ohms (90 for USB, 100 for Ethernet or LVDS): the pair's width
   * for its "diffPairGap" (else the class's clearance, else the board's), as "impedance" is. Instead
   * of "diffPairWidth".
   */
  diffImpedance?: number;
  /**
   * A via fence along the class's tracks (an RF line): vias of `net` (default the ground pour's) on
   * both sides of each track, `offset` mm from its centre line (default: the via's ring just past the
   * gap the pour leaves round the track) and about `pitch` mm apart (default 1.5), placed after routing wherever
   * that net is poured on two copper layers or more there (the ground pour and a plane over the line,
   * "board.planes"), so each via joins them.
   */
  viaFence?: DesignViaFence;
}

/** A via fence along a net class's tracks (board.netClasses[].viaFence). */
export interface DesignViaFence {
  net?: string;
  pitch?: number;
  offset?: number;
}

export interface DesignKeepout {
  x: number;
  y: number;
  width: number;
  height: number;
  keepOut: Array<"parts" | "tracks" | "vias" | "pour">;
  side?: "front" | "back" | "both";
  /** What it is for; becomes the rule area's name. */
  name?: string;
}

export interface DesignSpec {
  /** Project name; becomes the file names. */
  name: string;
  title?: string;
  /** What the board is for and the requirements it was drawn up from, in a few sentences. */
  description?: string;
  board: DesignBoard;
  parts: DesignPart[];
  /**
   * Rails that are fed from off the board or through a passive part (a connector pin, a fuse, a diode):
   * each gets a PWR_FLAG, which tells ERC the rail has a source. A rail driven by a regulator's output needs none.
   */
  powerFlags?: string[];
  /**
   * What the parts' groups ("group" on a part) ask of the placement, by group name: "awayFrom" keeps its
   * parts at least "distance" mm (default 10) from the named groups' parts, edge to edge of their bodies
   * (a switching regulator and its inductor from an RF front end or a GNSS receiver). Either way round.
   */
  groups?: Record<string, DesignGroup>;
  /**
   * Signal chains, each a list of references in signal order (an RF line: connector, matching parts,
   * switch, filter, transceiver). Each part is placed beside the one before it, turned so the pads
   * of the net they share face each other, in a line from the first part (from its edge inwards, when
   * it is on one); a shunt part (a capacitor to ground) with its signal pad on the line. If only the
   * last part is fixed or on an edge, the chain runs from it instead.
   */
  chains?: string[][];
  /** Requirements to check the result against (the project's requirements file; see docs/requirements.md). */
  requirements?: unknown[];
  /**
   * Parts that are in no library Crossprobe has: their KiCad files, carried in the spec. They are
   * used like library parts, and written into the project as its own libraries.
   */
  libraries?: DesignSpecLibraries;
  /**
   * Groups copied as many times as the board has identical channels (expandRepeats): each copy with
   * the next free references, its nets renamed by the channel, its fixed positions moved by a pitch,
   * and its other parts placed where the group's went, moved by the pitch, where there is room.
   */
  repeat?: DesignRepeat[];
}

export interface DesignSpecLibraries {
  /**
   * "Nickname:Name" → the symbol: a .kicad_sym file's text (a whole library that holds the symbol), one
   * `(symbol "Name" …)`, or a .kicad_sch file whose own copy of the symbol is taken (its `lib_symbols`).
   */
  symbols?: Record<string, string>;
  /**
   * "Nickname:Name" of a carried symbol → its pins' electrical types where the file has them wrong (a
   * symbol drawn with every pin an input): pin number or name → input, output, bidirectional,
   * tri_state, passive, free, unspecified, power_in, power_out, open_collector, open_emitter or no_connect.
   */
  pinTypes?: Record<string, Record<string, string>>;
  /** "Nickname:Name" → the footprint: a .kicad_mod file's text. */
  footprints?: Record<string, string>;
  /** Per nickname, where the files come from and under which licence: credited on the schematic and in the report. */
  credits?: Record<string, { publisher?: string; license?: string; source?: string }>;
}

/** Sizes a spec's own parts may have, in characters: one file, and all of them together. */
export const SPEC_LIBRARY_LIMITS = { file: 500_000, total: 3_000_000 };

const LIB_ID = /^[\w.+-]+:[^\\/:]+$/;

/**
 * The symbols a schematic carries (its `lib_symbols`, each named "Library:Name" there), as a symbol
 * library's text with their names alone: the form a library file has.
 */
export function schematicSymbolLibrary(text: string): string {
  const doc = parse(text, { recover: true });
  const sch = doc.children.find((c): c is List => isList(c) && headOf(c) === "kicad_sch");
  const libSymbols = sch && findChild(sch, "lib_symbols");
  const symbols = libSymbols ? findChildren(libSymbols, "symbol") : [];
  return `(kicad_symbol_lib (version 20241209) (generator "crossprobe")\n${symbols
    .map((s) => {
      const own = parse(serialize(s)).children[0] as List;
      const name = String(arg(own, 0) ?? "");
      setArg(own, 0, str(name.includes(":") ? name.slice(name.indexOf(":") + 1) : name));
      return serialize(own);
    })
    .join("\n")}\n)`;
}

/** A symbol carried in a spec, in embeddable form, with `pinTypes` applied; throws with what is wrong with the text. */
export function specSymbol(text: string, libId: string, pinTypes?: Record<string, string>): List {
  const lib = libId.slice(0, libId.indexOf(":")), name = libId.slice(libId.indexOf(":") + 1);
  // A KiCad 5 library (.lib) is read as the .kicad_sym KiCad would save it as.
  const t = isLegacySymbolLibrary(text) ? legacySymbolLibrary(text) : text.trimStart();
  if (!t.startsWith("(kicad_symbol_lib") && !t.startsWith("(symbol") && !t.startsWith("(kicad_sch")) throw new Error("this is not a KiCad symbol: it should start with (kicad_symbol_lib or (symbol, or be a .kicad_sch that uses the part, or a KiCad 5 library (EESchema-LIBRARY)");
  const library = t.startsWith("(symbol") ? `(kicad_symbol_lib\n${t}\n)` : t.startsWith("(kicad_sch") ? schematicSymbolLibrary(t) : t;
  let def: List;
  try {
    def = resolveLibrarySymbol(library, lib, name.includes(":") ? name.slice(name.indexOf(":") + 1) : name);
  } catch {
    const names = [...library.matchAll(/^\s*\(symbol\s+"([^"]+)"/gm)].map((m) => m[1]!).filter((n) => !/_\d+_\d+$/.test(n));
    throw new Error(`the text holds no symbol named "${name}"${names.length ? ` (it has: ${names.slice(0, 12).join(", ")})` : ""}. The part after the colon must be the symbol's name`);
  }
  if (pinTypes && Object.keys(pinTypes).length) {
    const unknown = new Set(Object.keys(pinTypes));
    walk(def, (n) => {
      if (headOf(n) !== "pin") return;
      const number = String(arg(findChild(n, "number"), 0) ?? ""), pinName = String(arg(findChild(n, "name"), 0) ?? "");
      const key = [number, ...(stackedPinNumbers(number) ?? []), pinName].find((k) => Object.hasOwn(pinTypes, k));
      if (key === undefined) return;
      unknown.delete(key);
      if ((PIN_TYPES as string[]).includes(pinTypes[key]!)) setArg(n, 0, sym(pinTypes[key]!));
    });
    const bad = Object.entries(pinTypes).filter(([, v]) => !(PIN_TYPES as string[]).includes(v));
    if (bad.length) throw new Error(`pin types ${bad.map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ")} are not KiCad's (${PIN_TYPES.join(", ")})`);
    if (unknown.size) throw new Error(`the symbol has no pin ${[...unknown].join(", ")} to give a type`);
  }
  return def;
}

/**
 * A carried symbol whose pins all have one driving type (every pin an input, say): ERC then finds
 * nothing driving the nets its outputs drive. The type and the pin count, or undefined.
 */
export function uniformPinType(def: List): { type: string; pins: number } | undefined {
  const types: string[] = [];
  walk(def, (n) => {
    if (headOf(n) === "pin") types.push(String(arg(n, 0) ?? ""));
  });
  if (types.length < 6 || !types.every((t) => t === types[0])) return undefined;
  return ["input", "output", "bidirectional", "power_in"].includes(types[0]!) ? { type: types[0]!, pins: types.length } : undefined;
}

/** What is wrong with a footprint carried in a spec, or undefined. */
export function specFootprintProblem(text: string): string | undefined {
  const t = text.trimStart();
  if (t.startsWith("(module")) return "this is a KiCad 5 footprint (module …); a KiCad 6 or later .kicad_mod is needed";
  if (!t.startsWith("(footprint")) return "this is not a KiCad footprint: a .kicad_mod file starts with (footprint";
  // A part's pins are checked against its footprint's pads; a logo has none.
  return undefined;
}

/** Whether a footprint has pads, or drawings on a copper layer (a copper logo). */
function hasCopper(text: string): boolean {
  const fp = parse(text, { recover: true }).children.find((c): c is List => isList(c) && (headOf(c) === "footprint" || headOf(c) === "module"));
  return !!fp?.children.some((c) => isList(c) && (headOf(c) === "pad" || (/^fp_|^zone$/.test(headOf(c) ?? "") && /\.Cu$/.test(String(arg(findChild(c, "layer"), 0) ?? "")))));
}

/** Libraries with a spec's own parts in front: an id the spec carries is answered from the spec. */
export function withSpecLibraries(spec: DesignSpec, base: DesignLibraries): DesignLibraries {
  const own = spec?.libraries;
  if (!own || typeof own !== "object") return base;
  const symbols = new Map<string, List | undefined>();
  return {
    symbol: (id) => {
      const text = own.symbols?.[id];
      if (typeof text !== "string") return base.symbol(id);
      if (!symbols.has(id)) {
        try {
          symbols.set(id, specSymbol(text, id, own.pinTypes?.[id]));
        } catch {
          symbols.set(id, undefined);
        }
      }
      return symbols.get(id);
    },
    footprint: (id) => {
      const text = own.footprints?.[id];
      return typeof text === "string" ? (specFootprintProblem(text) ? undefined : text) : base.footprint(id);
    },
  };
}

/** Whether a spec carries this "Nickname:Name" itself. */
export const inSpecLibraries = (spec: DesignSpec, libId: string | undefined): boolean => !!libId && (typeof spec?.libraries?.symbols?.[libId] === "string" || typeof spec?.libraries?.footprints?.[libId] === "string");

function specLibraryProblems(spec: DesignSpec): string[] {
  const own = spec.libraries;
  if (own === undefined) return [];
  if (!own || typeof own !== "object") return [`"libraries" must be an object with "symbols" and "footprints"`];
  const problems: string[] = [];
  let total = 0;
  for (const kind of ["symbols", "footprints"] as const) {
    const map = own[kind];
    if (map === undefined) continue;
    if (!map || typeof map !== "object") {
      problems.push(`"libraries.${kind}" must map "Nickname:Name" to the file's text`);
      continue;
    }
    for (const [id, text] of Object.entries(map)) {
      const at = `libraries.${kind}[${JSON.stringify(id)}]`;
      if (!LIB_ID.test(id)) problems.push(`${at}: the key must be "Nickname:Name" (letters, digits, _ . + - in the nickname)`);
      else if (typeof text !== "string" || !text.trim()) problems.push(`${at}: give the file's text`);
      else if (text.length > SPEC_LIBRARY_LIMITS.file) problems.push(`${at}: ${Math.round(text.length / 1000)} kB is more than a part may be (${SPEC_LIBRARY_LIMITS.file / 1000} kB). Footprints with embedded pictures are the usual cause: use one without`);
      else {
        total += text.length;
        if (kind === "symbols") {
          try {
            specSymbol(text, id, own.pinTypes?.[id]);
          } catch (e) {
            problems.push(`${at}: ${(e as Error).message}`);
          }
        } else {
          const p = specFootprintProblem(text);
          if (p) problems.push(`${at}: ${p}`);
        }
      }
    }
  }
  if (own.pinTypes !== undefined) {
    if (!own.pinTypes || typeof own.pinTypes !== "object") problems.push(`"libraries.pinTypes" maps a carried symbol's "Nickname:Name" to its pins' types ({"5": "power_in"})`);
    else
      for (const [id, types] of Object.entries(own.pinTypes)) {
        if (typeof own.symbols?.[id] !== "string") problems.push(`"libraries.pinTypes" names ${id}, which "libraries.symbols" does not carry: pin types are for carried symbols`);
        else if (!types || typeof types !== "object" || Object.values(types).some((v) => typeof v !== "string")) problems.push(`"libraries.pinTypes[${JSON.stringify(id)}]" maps pin numbers or names to types ({"5": "power_in"})`);
      }
  }
  if (total > SPEC_LIBRARY_LIMITS.total) problems.push(`"libraries" holds ${Math.round(total / 1000)} kB, more than the ${SPEC_LIBRARY_LIMITS.total / 1000} kB a spec may carry`);
  const used = new Set(spec.parts?.flatMap((p) => [p?.symbol, p?.footprint]) ?? []);
  const unused = [...Object.keys(own.symbols ?? {}), ...Object.keys(own.footprints ?? {})].filter((id) => !used.has(id));
  if (unused.length) problems.push(`"libraries" carries ${unused.join(", ")}, which no part uses: leave them out, or use them`);
  return problems;
}

export interface DesignLibraries {
  /** A library symbol by "Library:Name", in embeddable form (resolveLibrarySymbol's result); undefined if there is none. */
  symbol: (libId: string) => List | undefined;
  /** A footprint's .kicad_mod text by "Library:Name"; undefined if there is none. */
  footprint: (libId: string) => string | undefined;
}

export const DESIGN_LIMITS = { parts: 150, boardMm: 250, silkscreen: 20, silkText: 100 };

const POWER_LIB = "power";
const GRID = 2.54;
const STUB = 2.54;
/** Width of a character of 1.27 mm schematic text, generously. */
const CHAR = 1.15;

const snapUp = (v: number) => Math.ceil(v / GRID - 1e-9) * GRID;
const round = (n: number) => Math.round(n * 1e4) / 1e4;

/** Resolves symbols once per spec; a missing library or symbol is `undefined`. */
function symbolResolver(libs: Pick<DesignLibraries, "symbol">) {
  const defs = new Map<string, List | undefined>();
  return (libId: string): List | undefined => {
    if (!defs.has(libId)) {
      let def: List | undefined;
      try {
        def = libId.indexOf(":") > 0 ? libs.symbol(libId) : undefined;
      } catch {
        def = undefined;
      }
      defs.set(libId, def);
    }
    return defs.get(libId);
  };
}

/**
 * A part as the units it is drawn in. A single-unit symbol is one, with the spec's pins as given. A
 * multi-unit symbol is every unit, an unused one too (KiCad's ERC wants them all on the sheet), each
 * with the pins it draws, by number; a pin common to all units is wired in the first. `key` is
 * where the unit is in the sheet layout: the reference, then "U1:2", "U1:3" for the other units.
 */
function partUnits(part: Pick<DesignPart, "ref" | "pins">, def: List): Array<{ unit: number; key: string; pins: Record<string, string> }> {
  const n = symbolUnits(def).count;
  if (n === 1) return [{ unit: 1, key: part.ref, pins: part.pins }];
  const all = libPins(def, "all");
  const out = Array.from({ length: n }, (_, i) => ({ unit: i + 1, key: i ? `${part.ref}:${i + 1}` : part.ref, pins: {} as Record<string, string> }));
  for (const [key, net] of Object.entries(part.pins)) for (const p of pinsFor(all, key)) out[Math.max(p.unit, 1) - 1]!.pins[p.number] = net;
  return out;
}

/** The symbol ids a spec may need, for callers that fetch symbols one by one: its parts', a power symbol per net name, and PWR_FLAG. Not all of them exist. */
export function designSymbolIds(spec: DesignSpec): string[] {
  const ids = new Set<string>([`${POWER_LIB}:PWR_FLAG`]);
  for (const part of spec.parts ?? []) {
    if (typeof part?.symbol === "string") ids.add(part.symbol);
    for (const net of Object.values(part?.pins ?? {})) if (typeof net === "string") ids.add(`${POWER_LIB}:${net}`);
  }
  for (const net of spec.powerFlags ?? []) ids.add(`${POWER_LIB}:${net}`);
  return [...ids];
}

/** The nets of a spec that get a power symbol: those named like a symbol of KiCad's power library (GND, +3V3, VBUS, …). */
export function designPowerNets(spec: DesignSpec, libs: Pick<DesignLibraries, "symbol">): Record<string, string> {
  const resolve = symbolResolver(libs);
  const out: Record<string, string> = {};
  for (const part of spec.parts) for (const net of Object.values(part.pins)) if (!(net in out) && resolve(`${POWER_LIB}:${net}`)) out[net] = `${POWER_LIB}:${net}`;
  for (const net of spec.powerFlags ?? []) if (!(net in out) && resolve(`${POWER_LIB}:${net}`)) out[net] = `${POWER_LIB}:${net}`;
  return out;
}

/** The most current a net may be given in "board.currents", amperes (beyond it a track is no way to carry it). */
export const MAX_CURRENT = 50;

/**
 * The width a track needs for a current, mm: IPC-2221's chart for an outer layer of `oz` (default 1,
 * 35 µm) copper and a 10 °C rise (I = 0.048 · ΔT^0.44 · A^0.725, A in square mils), rounded up to
 * 0.05 mm. On 1 oz, 1 A takes 0.35 mm, 2 A 0.8 mm, 4 A 2.05 mm.
 */
export function currentTrackWidth(amps: number, oz = 1): number {
  const area = (amps / (0.048 * Math.pow(10, 0.44))) ** (1 / 0.725);
  const mm = (area / (1.378 * oz)) * 0.0254;
  return Math.max(1, Math.ceil(mm / 0.05 - 1e-9)) * 5 / 100;
}

/**
 * How many vias a current needs where it goes into a plane: IPC-2221's chart as for an outer
 * track (10 °C rise), the barrel taken as a track as wide as the hole's circumference with 20 µm of
 * plating (IPC-6012 class 2's least average). A 0.3 mm hole carries about 1.5 A, so 4 A takes 3.
 */
export function viasForCurrent(amps: number, drill: number): number {
  const sqMils = ((Math.PI * drill) / 0.0254) * (0.02 / 0.0254);
  const each = 0.048 * Math.pow(10, 0.44) * Math.pow(sqMils, 0.725);
  return Math.max(1, Math.ceil(amps / each - 1e-9));
}

/** The copper weights a spec may ask for, oz. */
export const COPPER_WEIGHTS = { least: 0.5, most: 4 };

/** The highest working voltage "board.voltages" takes (IPC-2221's table goes to 500 V, then by the volt). */
export const MAX_VOLTAGE = 500;

/**
 * IPC-2221B table 6-1, minimum spacing between conductors, mm, by the voltage between them (up to the
 * row's volts): B1 internal layers, B2 external layers, uncoated, sea level to 3050 m.
 */
export const IPC2221_SPACING: ReadonlyArray<{ volts: number; inner: number; outer: number }> = [
  { volts: 15, inner: 0.05, outer: 0.1 },
  { volts: 30, inner: 0.05, outer: 0.1 },
  { volts: 50, inner: 0.1, outer: 0.6 },
  { volts: 100, inner: 0.1, outer: 0.6 },
  { volts: 150, inner: 0.2, outer: 0.6 },
  { volts: 170, inner: 0.2, outer: 1.25 },
  { volts: 250, inner: 0.2, outer: 1.25 },
  { volts: 300, inner: 0.2, outer: 1.25 },
  { volts: 500, inner: 0.25, outer: 2.5 },
];

/** The spacing IPC-2221 asks for between conductors `volts` apart, mm (bare outer copper unless `layer` is "inner"). */
export function voltageClearance(volts: number, layer: "outer" | "inner" = "outer"): number {
  const row = IPC2221_SPACING.find((r) => volts <= r.volts);
  if (row) return row[layer];
  // Above 500 V the table adds a fixed spacing per volt: 0.005 mm/V for B2, 0.0025 mm/V for B1.
  const top = IPC2221_SPACING[IPC2221_SPACING.length - 1]!;
  return Math.round((top[layer] + (volts - 500) * (layer === "outer" ? 0.005 : 0.0025)) * 1000) / 1000;
}

/**
 * The net classes "board.voltages" makes: for each net of `nets` (the spec's) with a voltage, its
 * width (from its current or "trackWidths", as specTrackWidths) and its first "netClasses" entry's
 * rules, with the clearance raised to voltageClearance; nets with the same rules share a class. They
 * come before the spec's other classes, as KiCad takes a net's first matching class.
 */
export function specVoltageClasses(b: Pick<DesignBoard, "voltages" | "trackWidths" | "currents" | "copper" | "netClasses">, nets: string[], least = 0): Array<DesignNetClass & { volts: number; clearance: number }> {
  if (!b.voltages) return [];
  const wild = (p: string) => new RegExp(`^/?${p.replace(/^\//, "").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  const widths = specTrackWidths(b, least);
  const out = new Map<string, DesignNetClass & { volts: number; clearance: number }>();
  for (const net of [...new Set(nets)]) {
    const volts = Math.max(0, ...Object.entries(b.voltages).filter(([p, v]) => typeof v === "number" && wild(p).test(net)).map(([, v]) => v));
    if (!(volts > 0)) continue;
    const width = widths.find((t) => t.nets.some((p) => wild(p).test(net)))?.width;
    const cls = (b.netClasses ?? []).find((c) => c.nets.some((p) => wild(p).test(net)));
    const clearance = Math.max(voltageClearance(volts), cls?.clearance ?? 0);
    const { nets: _, name: __, ...rules } = cls ?? ({ nets: [] } as DesignNetClass);
    const entry = { ...rules, ...(width !== undefined ? { trackWidth: Math.max(width, rules.trackWidth ?? 0) } : {}), clearance, volts };
    const key = JSON.stringify(entry);
    const had = out.get(key);
    if (had) had.nets.push(net);
    else out.set(key, { nets: [net], ...entry });
  }
  return [...out.values()];
}
/**
 * The stackup a net class's impedance is worked out on: the spec's (specStackup), else JLCPCB's
 * default 4-layer build on 4 layers, or 1.6 mm of FR4 on 2; and its name, for the report.
 */
export function impedanceStackup(b: Pick<DesignBoard, "copper" | "layers" | "stackup">): { name: string; stackup: StackupSpec } {
  const given = specStackup(b);
  if (given) return { name: b.stackup && STACKUPS[b.stackup] ? b.stackup : "1.6 mm FR4 with the spec's copper weights", stackup: given };
  if ((b.layers ?? 2) === 4) return { name: "JLC04161H-7628", stackup: STACKUPS["JLC04161H-7628"]! };
  return { name: "1.6 mm FR4", stackup: { copper: [OZ_MM, OZ_MM], dielectrics: [{ type: "core", thickness: 1.53, material: "FR4", epsilonR: 4.5 }] } };
}

/** A net class's impedance as built: the target, the width (and a pair's gap) that give it. */
export interface ImpedanceResult {
  nets: string[];
  impedance?: number;
  trackWidth?: number;
  diffImpedance?: number;
  diffPairWidth?: number;
  diffPairGap?: number;
}

/**
 * The spec's net classes with the widths their "impedance" and "diffImpedance" ask for on the board's
 * stackup (impedanceStackup) written in, what each came to, and the targets out of reach (widths
 * from 0.02 to 10 mm). Outer-layer microstrip over a plane: tracks of these nets on inner layers
 * have other impedances.
 */
export function specImpedanceClasses(b: Pick<DesignBoard, "copper" | "layers" | "stackup" | "netClasses" | "rules">): { classes: DesignNetClass[]; results: ImpedanceResult[]; stackup: string; problems: string[] } {
  const { name, stackup } = impedanceStackup(b);
  const m = stackupMicrostrip(stackup)!;
  const results: ImpedanceResult[] = [];
  const problems: string[] = [];
  const classes = (b.netClasses ?? []).map((c, i) => {
    if (c.impedance === undefined && c.diffImpedance === undefined) return c;
    const out: DesignNetClass = { ...c };
    const r: ImpedanceResult = { nets: c.nets };
    if (c.impedance !== undefined) {
      const w = traceWidthFor(c.impedance, m.h, m.er, m.t);
      if (w === undefined) problems.push(`"board.netClasses[${i}]": ${c.impedance} ohm is out of reach on ${name} (a track from 0.02 to 10 mm wide)`);
      else (out.trackWidth = w), Object.assign(r, { impedance: c.impedance, trackWidth: w });
    }
    if (c.diffImpedance !== undefined) {
      const gap = c.diffPairGap ?? c.clearance ?? b.rules?.clearance ?? 0.2;
      const w = pairWidthFor(c.diffImpedance, gap, m.h, m.er, m.t);
      if (w === undefined) problems.push(`"board.netClasses[${i}]": a ${c.diffImpedance} ohm pair ${gap} mm apart is out of reach on ${name}; give "diffPairGap" (a wider gap raises it)`);
      else (out.diffPairWidth = w), (out.diffPairGap = gap), Object.assign(r, { diffImpedance: c.diffImpedance, diffPairWidth: w, diffPairGap: gap });
    }
    delete out.impedance;
    delete out.diffImpedance;
    results.push(r);
    return out;
  });
  return { classes, results, stackup: name, problems };
}

/** One ounce of copper per square foot, mm thick. */
export const OZ_MM = 0.035;

/**
 * The stackup a spec's copper weights ask for, or undefined when it gives none: 1.6 mm of FR4, the
 * dielectrics of a common 4-layer build (7628 prepreg either side of the core) on 4 layers.
 */
export function specStackup(b: Pick<DesignBoard, "copper" | "layers" | "stackup">): StackupSpec | undefined {
  if (b.stackup && STACKUPS[b.stackup]) return STACKUPS[b.stackup];
  if (!b.copper) return undefined;
  const outer = (b.copper.outer ?? 1) * OZ_MM;
  if ((b.layers ?? 2) === 2) return { copper: [outer, outer], dielectrics: [{ type: "core", thickness: Math.round((1.6 - 2 * outer) * 1e4) / 1e4, material: "FR4", epsilonR: 4.5 }] };
  const inner = (b.copper.inner ?? 0.5) * OZ_MM;
  const prepreg = 0.2104;
  return {
    copper: [outer, inner, inner, outer],
    dielectrics: [
      { type: "prepreg", thickness: prepreg, material: "7628", epsilonR: 4.4 },
      { type: "core", thickness: Math.round((1.6 - 2 * outer - 2 * inner - 2 * prepreg) * 1e4) / 1e4, material: "FR4", epsilonR: 4.6 },
      { type: "prepreg", thickness: prepreg, material: "7628", epsilonR: 4.4 },
    ],
  };
}

/**
 * The spec's track widths with its currents in them: a width for each net with a current, as wide as
 * the current asks or as the widest "trackWidths" entry naming the net, first, so that its class takes
 * priority (KiCad ranks classes by their order); then "trackWidths" as given. A current that the
 * board's default width `least` already carries adds nothing (a class would only make it thinner).
 */
export function specTrackWidths(b: Pick<DesignBoard, "trackWidths" | "currents" | "copper">, least = 0): Array<{ nets: string[]; width: number }> {
  const given = b.trackWidths ?? [];
  const wild = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  const derived = Object.entries(b.currents ?? {})
    .filter(([, amps]) => typeof amps === "number" && amps > 0)
    .map(([net, amps]) => ({ nets: [net], width: Math.max(currentTrackWidth(amps, b.copper?.outer ?? 1), ...given.filter((t) => t.nets.some((p) => wild(p).test(net) || wild(p).test(net.replace(/^\//, "")))).map((t) => t.width)) }))
    .filter((t) => t.width > least + 1e-9);
  return [...derived, ...given];
}

/** A net name without the leading "/" (the root sheet's path) with which KiCad, and the read tools, print local nets. */
const bareNet = (n: string) => (typeof n === "string" && n.length > 1 && n.startsWith("/") ? n.slice(1) : n);

/**
 * The spec with the board's net names written as the parts' pins write them: a leading "/" (how
 * KiCad and the read tools print a local net, e.g. "/AZ_A1") is dropped from the names in "pour",
 * "planes", "stitch", "trackWidths", "currents", "voltages", "netClasses" and "lengthMatch". Both
 * spellings then name the same net. Anything not well formed is left for checkDesignSpec to report.
 */
export function bareBoardNets(spec: DesignSpec): DesignSpec {
  const b = spec?.board;
  if (!b || typeof b !== "object") return spec;
  const keys = (m: unknown) => (m && typeof m === "object" && !Array.isArray(m) ? Object.fromEntries(Object.entries(m).map(([k, v]) => [bareNet(k), v])) : m);
  const list = (nets: unknown) => (Array.isArray(nets) ? nets.map(bareNet) : nets);
  const board: DesignBoard = {
    ...b,
    ...(typeof b.pour === "string" ? { pour: bareNet(b.pour) } : {}),
    ...(Array.isArray(b.planes) ? { planes: b.planes.map((p) => (p && typeof p === "object" ? { ...p, net: bareNet(p.net) } : p)) } : {}),
    ...(Array.isArray(b.stitch) ? { stitch: b.stitch.map((s) => (s && typeof s === "object" ? { ...s, net: bareNet(s.net) } : s)) } : {}),
    ...(Array.isArray(b.trackWidths) ? { trackWidths: b.trackWidths.map((t) => (t && typeof t === "object" ? { ...t, nets: list(t.nets) as string[] } : t)) } : {}),
    ...(b.currents !== undefined ? { currents: keys(b.currents) as Record<string, number> } : {}),
    ...(b.voltages !== undefined ? { voltages: keys(b.voltages) as Record<string, number> } : {}),
    ...(Array.isArray(b.netClasses)
      ? {
          netClasses: b.netClasses.map((c) =>
            c && typeof c === "object" ? { ...c, nets: list(c.nets) as string[], ...(c.viaFence && typeof c.viaFence === "object" && typeof c.viaFence.net === "string" ? { viaFence: { ...c.viaFence, net: bareNet(c.viaFence.net) } } : {}) } : c,
          ),
        }
      : {}),
    ...(Array.isArray(b.lengthMatch) ? { lengthMatch: b.lengthMatch.map((g) => (g && typeof g === "object" ? { ...g, nets: list(g.nets) as string[] } : g)) } : {}),
  };
  return { ...spec, board };
}

/**
 * Net names in the board's settings that match none of the parts' nets ("*" and "?" as wildcards),
 * each with where it is written ("board.currents", …). A name that matches nothing is ignored by the
 * build, so the build report lists them. Expects the names bare (bareBoardNets).
 */
export function unmatchedBoardNets(spec: DesignSpec): Array<{ where: string; name: string }> {
  const b = spec?.board;
  if (!b || !Array.isArray(spec.parts)) return [];
  const nets = new Set(spec.parts.flatMap((p) => Object.values(p?.pins ?? {})).filter((n): n is string => typeof n === "string"));
  const wild = (p: string) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`);
  const matches = (name: string) => (/[*?]/.test(name) ? [...nets].some((n) => wild(name).test(n)) : nets.has(name));
  const named: Array<{ where: string; name: string }> = [
    ...(typeof b.pour === "string" ? [{ where: "board.pour", name: b.pour }] : []),
    ...(b.planes ?? []).map((p) => ({ where: "board.planes", name: p?.net })),
    ...(b.stitch ?? []).map((s) => ({ where: "board.stitch", name: s?.net })),
    ...(b.trackWidths ?? []).flatMap((t) => (Array.isArray(t?.nets) ? t.nets : []).map((name) => ({ where: "board.trackWidths", name }))),
    ...Object.keys(b.currents && typeof b.currents === "object" ? b.currents : {}).map((name) => ({ where: "board.currents", name })),
    ...Object.keys(b.voltages && typeof b.voltages === "object" ? b.voltages : {}).map((name) => ({ where: "board.voltages", name })),
    ...(b.netClasses ?? []).flatMap((c) => (Array.isArray(c?.nets) ? c.nets : []).map((name) => ({ where: "board.netClasses", name }))),
    ...(b.lengthMatch ?? []).flatMap((g) => (Array.isArray(g?.nets) ? g.nets : []).map((name) => ({ where: "board.lengthMatch", name }))),
  ].filter((x): x is { where: string; name: string } => typeof x.name === "string" && !!x.name);
  const seen = new Set<string>();
  return named.filter((x) => !matches(x.name) && !seen.has(`${x.where}\0${x.name}`) && seen.add(`${x.where}\0${x.name}`));
}

/**
 * What stops a spec from being built, in words the author can act on. An
 * empty list means it can be built; whether it is a good design is for ERC,
 * DRC and the review to say.
 */
export function checkDesignSpec(spec: DesignSpec, libs: DesignLibraries): string[] {
  const problems: string[] = [];
  if (!spec || typeof spec !== "object") return ["The spec must be an object"];
  // Repeated channels are checked as written out.
  // Kelvin ties first, so that a repeated group copies them with its shunts.
  const kelvin = expandKelvin(spec);
  if (kelvin.problems.length) return kelvin.problems;
  spec = kelvin.spec;
  const repeated = expandRepeats(spec);
  if (repeated.problems.length) return repeated.problems;
  spec = repeated.spec;
  problems.push(...specLibraryProblems(spec));
  libs = withSpecLibraries(spec, libs);
  if (typeof spec.name !== "string" || !spec.name.trim()) problems.push(`"name" is required`);
  const b = spec.board;
  if (!b || !(b.width > 0) || !(b.height > 0)) problems.push(`"board" needs a width and height in mm`);
  else {
    if (b.width > DESIGN_LIMITS.boardMm || b.height > DESIGN_LIMITS.boardMm) problems.push(`The board is larger than ${DESIGN_LIMITS.boardMm} mm`);
    if (b.layers !== undefined && b.layers !== 2 && b.layers !== 4) problems.push(`"board.layers" must be 2 or 4`);
    if (b.cornerRadius !== undefined && !(typeof b.cornerRadius === "number" && b.cornerRadius >= 0 && b.cornerRadius <= Math.min(b.width, b.height) / 2)) problems.push(`"board.cornerRadius" is a radius in mm, at most half the board's shorter side`);
    let cutoutsOk = b.cutouts === undefined || Array.isArray(b.cutouts);
    if (!cutoutsOk) problems.push(`"board.cutouts" is a list of rectangles: x, y, width, height in mm, and an optional radius`);
    (cutoutsOk ? (b.cutouts ?? []) : []).forEach((c, i) => {
      const at = `"board.cutouts[${i}]"`;
      const before = problems.length;
      if (!c || ![c.x, c.y, c.width, c.height].every((v) => typeof v === "number" && Number.isFinite(v)) || !(c.width > 0) || !(c.height > 0)) problems.push(`${at} needs x, y, width and height in mm`);
      else if (c.x >= b.width || c.y >= b.height || c.x + c.width <= 0 || c.y + c.height <= 0) problems.push(`${at} is outside the board`);
      else if (c.radius !== undefined && !(typeof c.radius === "number" && c.radius >= 0 && c.radius <= Math.min(c.width, c.height) / 2)) problems.push(`${at}: "radius" is at most half the cut-out's shorter side`);
      if (problems.length > before) cutoutsOk = false;
    });
    if (cutoutsOk && typeof b.cornerRadius !== "object" && (b.cutouts?.length || b.cornerRadius)) {
      const shape = rectangleOutline(0, 0, b.width, b.height, { cornerRadius: typeof b.cornerRadius === "number" ? b.cornerRadius : 0, cutouts: b.cutouts });
      if (shape.outer.length !== 1) problems.push(shape.outer.length ? `The cut-outs split the board into ${shape.outer.length} pieces: it must stay in one` : `The cut-outs leave nothing of the board`);
    }
    (b.keepouts ?? []).forEach((k, i) => {
      const at = `"board.keepouts[${i}]"`;
      if (!k || ![k.x, k.y, k.width, k.height].every((v) => typeof v === "number" && Number.isFinite(v)) || !(k.width > 0) || !(k.height > 0)) return void problems.push(`${at} needs x, y, width and height in mm`);
      if (k.x < 0 || k.y < 0 || k.x + k.width > b.width || k.y + k.height > b.height) problems.push(`${at} reaches outside the board`);
      if (!Array.isArray(k.keepOut) || !k.keepOut.length || k.keepOut.some((w) => !["parts", "tracks", "vias", "pour"].includes(w))) problems.push(`${at}: "keepOut" lists what stays out: parts, tracks, vias, pour`);
      if (k.side !== undefined && !["front", "back", "both"].includes(k.side)) problems.push(`${at}: "side" is front, back or both`);
    });
    const inner = (b.layers ?? 2) === 4 ? ["In1.Cu", "In2.Cu"] : [];
    const whole = new Map<string, string>();
    // An area: a rectangle on the board, or round parts.
    const checkArea = (at: string, a: Record<string, unknown>) => {
      if (typeof a.around === "string" || Array.isArray(a.around)) {
        const refs = ([] as unknown[]).concat(a.around);
        if (!refs.length || refs.some((r) => typeof r !== "string")) problems.push(`${at}: "area.around" is a part's reference, or a list of them`);
        for (const r of refs) if (typeof r === "string" && !spec.parts.some((p) => p.ref === r)) problems.push(`${at}: "area.around" names ${r}, which is not a part`);
        if (a.margin !== undefined && !(typeof a.margin === "number" && a.margin >= 0 && a.margin <= 20)) problems.push(`${at}: "area.margin" is a distance in mm (0 to 20)`);
      } else if ([a.x, a.y, a.width, a.height].every((v) => typeof v === "number" && Number.isFinite(v)) && (a.width as number) > 0 && (a.height as number) > 0) {
        if ((a.x as number) < 0 || (a.y as number) < 0 || (a.x as number) + (a.width as number) > b.width || (a.y as number) + (a.height as number) > b.height) problems.push(`${at}: "area" reaches outside the board`);
      } else problems.push(`${at}: "area" is x, y, width and height in mm, or { "around": a part's reference, or a list of them }`);
    };
    (b.planes ?? []).forEach((pl, i) => {
      const at = `"board.planes[${i}]"`;
      if (!pl || typeof pl.net !== "string" || !pl.net) return void problems.push(`${at} needs "net" and "layer"`);
      const outer = ["F.Cu", "B.Cu"];
      if (!inner.includes(pl.layer) && !outer.includes(pl.layer)) return void problems.push(`${at}: "layer" is ${[...outer, ...inner].join(", ")}${inner.length ? "" : ' (inner layers need "layers": 4)'}`);
      if (pl.connect !== undefined && pl.connect !== "solid" && pl.connect !== "thermal") problems.push(`${at}: "connect" is "solid" or "thermal"`);
      const a = pl.area as Record<string, unknown> | undefined;
      if (a === undefined && outer.includes(pl.layer)) problems.push(`${at}: a pour on ${pl.layer} needs an "area" (a rectangle, or "around" the parts it serves): over the whole board it would leave no room to route`);
      else if (a === undefined) {
        const groundHere = pl.layer === "In1.Cu" && b.pour !== null;
        if (whole.has(pl.layer) || groundHere) problems.push(`${at}: ${pl.layer} already has ${whole.get(pl.layer) ?? "the ground pour"} over the whole board; give this plane an "area" (a split plane) or another layer`);
        whole.set(pl.layer, pl.net);
      } else checkArea(at, a);
    });
    (b.stitch ?? []).forEach((st, i) => {
      const at = `"board.stitch[${i}]"`;
      if (!st || typeof st.net !== "string" || !st.net) return void problems.push(`${at} needs "net"`);
      if (st.pitch !== undefined && !(typeof st.pitch === "number" && st.pitch >= 1 && st.pitch <= 20)) problems.push(`${at}: "pitch" is the distance between the vias in mm, 1 to 20`);
      if (st.area !== undefined) checkArea(at, st.area as Record<string, unknown>);
    });
    if (b.silkscreen !== undefined && !Array.isArray(b.silkscreen)) problems.push(`"board.silkscreen" is a list of texts and logos`);
    else if ((b.silkscreen?.length ?? 0) > DESIGN_LIMITS.silkscreen) problems.push(`"board.silkscreen": at most ${DESIGN_LIMITS.silkscreen} items`);
    else
      (b.silkscreen ?? []).forEach((t, i) => {
        const at = `"board.silkscreen[${i}]"`;
        if (!t || typeof t !== "object") return void problems.push(`${at} is a text or a logo, with x and y`);
        if ((t.text === undefined) === (t.logo === undefined)) problems.push(`${at} needs either "text" or "logo"`);
        if (t.text !== undefined && (typeof t.text !== "string" || !t.text.trim() || /[\r\n]/.test(t.text) || t.text.length > DESIGN_LIMITS.silkText)) problems.push(`${at}: "text" is one line, up to ${DESIGN_LIMITS.silkText} characters`);
        if (t.size !== undefined && (t.logo !== undefined || typeof t.size !== "number" || !(t.size >= 0.8 && t.size <= 10))) problems.push(`${at}: "size" is a text's letter height in mm, 0.8 to 10`);
        const logo = typeof t.logo === "string" ? libs.footprint(t.logo) : undefined;
        if (t.logo !== undefined && !logo) problems.push(`${at}: "logo" is a footprint as "Library:Name" (KiCad's Symbol library has logos), and ${JSON.stringify(t.logo)} is not one`);
        // A logo is drawn, not connected: copper (a copper logo's, or pads) would sit on the board without a net.
        else if (logo && hasCopper(logo)) problems.push(`${at}: "logo" ${t.logo} has copper; use a silkscreen-only footprint (…_SilkScreen)`);
        if (![t.x, t.y].every((v) => typeof v === "number" && Number.isFinite(v))) problems.push(`${at} needs x and y in mm`);
        else if (t.x < 0 || t.y < 0 || t.x > b.width || t.y > b.height) problems.push(`${at} is outside the board`);
        if (t.rotate !== undefined && !(typeof t.rotate === "number" && Number.isFinite(t.rotate))) problems.push(`${at}: "rotate" is in degrees`);
        if (t.side !== undefined && t.side !== "front" && t.side !== "back") problems.push(`${at}: "side" is front or back`);
      });
    for (const t of b.trackWidths ?? []) if (!Array.isArray(t?.nets) || !(t.width > 0)) problems.push(`"board.trackWidths" entries need "nets" and a "width" in mm`);
    if (b.rules !== undefined) {
      const r = b.rules;
      if (!r || typeof r !== "object" || Array.isArray(r)) problems.push(`"board.rules" is an object of clearance, trackWidth, viaDiameter and viaDrill, in mm`);
      else {
        const keys = ["clearance", "trackWidth", "viaDiameter", "viaDrill"] as const;
        for (const k of Object.keys(r)) if (!(keys as readonly string[]).includes(k)) problems.push(`"board.rules" has no "${k}" (it takes ${keys.join(", ")})`);
        for (const k of keys) if (r[k] !== undefined && (typeof r[k] !== "number" || !(r[k]! > 0) || r[k]! > 5)) problems.push(`"board.rules.${k}" is a size in mm, more than 0`);
        if (!((r.viaDrill ?? 0.3) < (r.viaDiameter ?? 0.6))) problems.push(`"board.rules": "viaDrill" must be smaller than "viaDiameter"`);
      }
    }
    if (b.copper !== undefined) {
      const c = b.copper as Record<string, unknown> | null;
      const weight = (v: unknown) => typeof v === "number" && v >= COPPER_WEIGHTS.least && v <= COPPER_WEIGHTS.most;
      if (!c || typeof c !== "object" || Array.isArray(c)) problems.push(`"board.copper" is {"outer": oz, "inner": oz}, e.g. {"outer": 2}`);
      else {
        for (const k of Object.keys(c)) if (k !== "outer" && k !== "inner") problems.push(`"board.copper.${k}": the weights are "outer" and "inner"`);
        for (const k of ["outer", "inner"]) if (c[k] !== undefined && !weight(c[k])) problems.push(`"board.copper.${k}" is a copper weight in oz, ${COPPER_WEIGHTS.least} to ${COPPER_WEIGHTS.most}`);
        if (c.inner !== undefined && (b.layers ?? 2) !== 4) problems.push(`"board.copper.inner": a 2-layer board has no inner layers`);
      }
    }
    if (b.currents !== undefined) {
      if (!b.currents || typeof b.currents !== "object" || Array.isArray(b.currents)) problems.push(`"board.currents" maps net names to amperes, e.g. {"+24V": 4}`);
      else
        for (const [net, amps] of Object.entries(b.currents))
          if (typeof amps !== "number" || !(amps > 0) || amps > MAX_CURRENT) problems.push(`"board.currents": ${JSON.stringify(net)} needs a current in amperes, more than 0 and at most ${MAX_CURRENT}`);
    }
    if (b.voltages !== undefined) {
      if (!b.voltages || typeof b.voltages !== "object" || Array.isArray(b.voltages)) problems.push(`"board.voltages" maps net names to volts, e.g. {"VBUS": 48, "PH_*": 48}`);
      else
        for (const [net, volts] of Object.entries(b.voltages))
          if (typeof volts !== "number" || !(volts > 0) || volts > MAX_VOLTAGE) problems.push(`"board.voltages": ${JSON.stringify(net)} needs a working voltage in volts, more than 0 and at most ${MAX_VOLTAGE}`);
    }
    if (b.stackup !== undefined) {
      const st = typeof b.stackup === "string" ? STACKUPS[b.stackup] : undefined;
      if (!st) problems.push(`"board.stackup" is one of ${Object.keys(STACKUPS).map((k) => JSON.stringify(k)).join(", ")}`);
      else if (st.copper.length !== (b.layers ?? 2)) problems.push(`"board.stackup": ${b.stackup} has ${st.copper.length} copper layers; the board has ${b.layers ?? 2} ("board.layers")`);
      if (b.copper !== undefined) problems.push(`"board.stackup" sets the copper weights: leave out "board.copper"`);
    }
    const fields = ["trackWidth", "clearance", "viaDiameter", "viaDrill", "diffPairWidth", "diffPairGap"] as const;
    (b.netClasses ?? []).forEach((c, i) => {
      const at = `"board.netClasses[${i}]"`;
      if (!c || !Array.isArray(c.nets) || !c.nets.length || c.nets.some((n) => typeof n !== "string" || !n)) return void problems.push(`${at} needs "nets", a list of net names`);
      const given = fields.filter((f) => c[f] !== undefined);
      if (!given.length && c.impedance === undefined && c.diffImpedance === undefined && c.viaFence === undefined) problems.push(`${at} sets none of ${fields.join(", ")}, impedance, diffImpedance, viaFence`);
      const f = c.viaFence;
      if (f !== undefined) {
        if (!f || typeof f !== "object" || Array.isArray(f)) problems.push(`${at}: "viaFence" is an object: { "net"?, "pitch"?, "offset"? }`);
        else {
          if (f.pitch !== undefined && (typeof f.pitch !== "number" || !(f.pitch >= 0.5 && f.pitch <= 10))) problems.push(`${at}: "viaFence.pitch" is the distance between the vias, mm, 0.5 to 10`);
          if (f.offset !== undefined && (typeof f.offset !== "number" || !(f.offset > 0 && f.offset <= 5))) problems.push(`${at}: "viaFence.offset" is the distance from the track's centre line to the vias' centres, mm, more than 0 and at most 5`);
          if (f.net !== undefined && (typeof f.net !== "string" || !f.net)) problems.push(`${at}: "viaFence.net" is a net name (default the ground pour's)`);
        }
      }
      for (const f of given) if (typeof c[f] !== "number" || !(c[f]! > 0)) problems.push(`${at}: "${f}" is a size in mm, more than 0`);
      if (c.impedance !== undefined && (typeof c.impedance !== "number" || !(c.impedance >= 20 && c.impedance <= 150))) problems.push(`${at}: "impedance" is in ohms, 20 to 150`);
      if (c.diffImpedance !== undefined && (typeof c.diffImpedance !== "number" || !(c.diffImpedance >= 40 && c.diffImpedance <= 200))) problems.push(`${at}: "diffImpedance" is in ohms, 40 to 200`);
      if (c.impedance !== undefined && c.trackWidth !== undefined) problems.push(`${at}: "impedance" sets the track width; leave out "trackWidth"`);
      if (c.diffImpedance !== undefined && c.diffPairWidth !== undefined) problems.push(`${at}: "diffImpedance" sets the pair's width; leave out "diffPairWidth"`);
      if (c.viaDrill !== undefined && c.viaDiameter !== undefined && !(c.viaDrill < c.viaDiameter)) problems.push(`${at}: "viaDrill" must be smaller than "viaDiameter"`);
      if (c.name !== undefined && (typeof c.name !== "string" || !c.name.trim() || c.name === "Default")) problems.push(`${at}: "name" is a class name other than Default`);
    });
    // Targets the stackup can't reach, once the classes and the stackup are well formed.
    if (!problems.length && (b.netClasses ?? []).some((c) => c.impedance !== undefined || c.diffImpedance !== undefined)) problems.push(...specImpedanceClasses(b).problems);
    (b.lengthMatch ?? []).forEach((g, i) => {
      const at = `"board.lengthMatch[${i}]"`;
      // The names go into a rule's condition, between quotes.
      if (!g || !Array.isArray(g.nets) || !g.nets.length || g.nets.some((n) => typeof n !== "string" || !n || /['"\\]/.test(n))) return void problems.push(`${at} needs "nets", a list of net names (without quotes)`);
      if (typeof g.maxSkew !== "number" || !(g.maxSkew > 0)) problems.push(`${at}: "maxSkew" is a length in mm, more than 0`);
      if (g.pairs !== undefined && typeof g.pairs !== "boolean") problems.push(`${at}: "pairs" is true or false`);
      if (g.name !== undefined && (typeof g.name !== "string" || !g.name.trim() || /['"\\]/.test(g.name))) problems.push(`${at}: "name" is a rule name, without quotes`);
    });
  }
  if (!Array.isArray(spec.parts) || !spec.parts.length) return [...problems, `"parts" must list at least one part`];
  if (spec.parts.length > DESIGN_LIMITS.parts) problems.push(`At most ${DESIGN_LIMITS.parts} parts`);

  const resolve = symbolResolver(libs);
  const refs = new Set<string>();
  const netPins = new Map<string, string[]>();
  // Nets of parts whose pins could not all be counted (no symbol, a pin it doesn't have): that such a
  // net then has one pin, or none, follows from the problem already reported, and is not repeated.
  const uncounted = new Set<string>();
  const skip = (pins: unknown) => {
    if (pins && typeof pins === "object") for (const net of Object.values(pins)) if (typeof net === "string") uncounted.add(net);
  };
  for (const part of spec.parts) {
    const ref = part?.ref;
    if (typeof ref !== "string" || !/^[A-Za-z]+[0-9]+$/.test(ref)) {
      problems.push(`A part's "ref" must look like R1 or U12 (got ${JSON.stringify(ref)})`);
      continue;
    }
    if (refs.has(ref)) problems.push(`${ref} is listed twice`);
    refs.add(ref);
    if (typeof part.value !== "string" || !part.value) problems.push(`${ref} has no value`);
    if (!part.pins || typeof part.pins !== "object") {
      problems.push(`${ref} has no "pins"`);
      continue;
    }
    const def = typeof part.symbol === "string" ? resolve(part.symbol) : undefined;
    if (!def) {
      if (typeof spec.libraries?.symbols?.[part.symbol] !== "string") problems.push(`${ref}: no symbol ${JSON.stringify(part.symbol)} in the libraries (find one with search_symbols, or carry the part's own .kicad_sym in "libraries.symbols")`);
      skip(part.pins);
      continue;
    }
    const pins = libPins(def, "all");
    const used = new Set<string>();
    const unknown: string[] = [];
    for (const [key, net] of Object.entries(part.pins)) {
      if (typeof net !== "string" || !net.trim()) {
        problems.push(`${ref} pin ${key} has no net name`);
        continue;
      }
      const found = pinsFor(pins, key);
      if (!found.length) {
        unknown.push(key);
        uncounted.add(net);
        continue;
      }
      for (const p of found) {
        if (used.has(p.number)) problems.push(`${ref} pin ${p.number} is given two nets`);
        used.add(p.number);
        (netPins.get(net) ?? netPins.set(net, []).get(net)!).push(`${ref}.${p.number}`);
      }
    }
    // One problem for all of a part's unknown pins, with its pin list once.
    if (unknown.length) {
      const stacked = pins.some((p) => stackedPinNumbers(p.number));
      problems.push(
        `${ref} (${part.symbol}) has no pin${unknown.length > 1 ? "s" : ""} ${unknown.map((k) => JSON.stringify(k)).join(", ")}. Its pins: ${pins.map((p) => `${p.number} ${p.name}`).join(", ")}` +
          (stacked ? ` (a pin numbered [2,13] is pads 2 and 13 on one drawn pin: name it by either number, or by its name)` : ""),
      );
    }
    // The footprint: it must exist and have a pad for every connected pin.
    const fp = typeof part.footprint === "string" && part.footprint ? libs.footprint(part.footprint) : undefined;
    if (!fp) {
      if (typeof spec.libraries?.footprints?.[part.footprint as string] !== "string") problems.push(`${ref}: no footprint ${JSON.stringify(part.footprint)} in the libraries (find one with search_footprints, or carry the part's own .kicad_mod in "libraries.footprints")`);
      continue;
    }
    const pads = new Set([...fp.matchAll(/\(pad\s+"?([^"\s)]*)"?/g)].map((m) => m[1]!));
    const missing = [...new Set([...used].flatMap(padsOfPin))].filter((n) => !pads.has(n)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (missing.length) problems.push(`${ref}: footprint ${part.footprint} has no pad ${missing.join(", ")} (its pads: ${[...pads].filter(Boolean).join(", ")})`);
    // Pins the spec leaves out still need a pad: schematic and board would not match otherwise.
    const padless = [...new Set(pins.map((p) => p.number))].filter((n) => !used.has(n)).flatMap(padsOfPin).filter((n) => !pads.has(n));
    if (padless.length && !missing.length) {
      const own = String(arg(findChildren(def, "property").find((p) => arg(p, 0) === "Footprint"), 1) ?? "");
      problems.push(
        `${ref}: symbol ${part.symbol} has pins ${padless.join(", ")} that footprint ${part.footprint} has no pads for. ` +
          `Use a symbol with only the pins this footprint has${own && own !== part.footprint ? `, or the symbol's own footprint ${own}` : ""}`,
      );
    }
    const pl = part.place;
    if (pl) {
      if ((pl.x === undefined) !== (pl.y === undefined)) problems.push(`${ref}: "place" needs both x and y, or neither`);
      if (pl.edge !== undefined && !["left", "right", "top", "bottom"].includes(pl.edge)) problems.push(`${ref}: "place.edge" is left, right, top or bottom`);
      if (pl.rotate !== undefined && pl.rotate % 90 !== 0) problems.push(`${ref}: "place.rotate" must be a multiple of 90`);
      if (pl.side !== undefined && pl.side !== "front" && pl.side !== "back") problems.push(`${ref}: "place.side" is front or back`);
      if (pl.align !== undefined && !["start", "center", "end"].includes(pl.align)) problems.push(`${ref}: "place.align" is start, center or end`);
      if (pl.align !== undefined && pl.edge === undefined) problems.push(`${ref}: "place.align" goes with "place.edge" (which edge to be at the start, center or end of)`);
      if (pl.along !== undefined) {
        const span = pl.edge === "top" || pl.edge === "bottom" ? spec.board?.width : spec.board?.height;
        if (pl.edge === undefined) problems.push(`${ref}: "place.along" goes with "place.edge" (which edge it is a position along)`);
        else if (typeof pl.along !== "number" || !(pl.along >= 0) || (typeof span === "number" && pl.along > span)) problems.push(`${ref}: "place.along" is a position in mm along the ${pl.edge} edge, from the board's ${pl.edge === "top" || pl.edge === "bottom" ? "left" : "top"} (0 to ${span ?? "the board's size"})`);
        if (pl.align !== undefined) problems.push(`${ref}: give "place.align" or "place.along", not both`);
      }
      if (pl.near !== undefined) {
        const [nearRef, nearPin] = String(pl.near).split(":");
        const other = spec.parts.find((p) => p.ref === nearRef);
        if (nearRef === ref || !other) problems.push(`${ref}: "place.near" must be the reference of another part, or one of its pins as "U1:1" (${JSON.stringify(pl.near)} is not)`);
        else if (nearPin !== undefined && !Object.hasOwn(other.pins ?? {}, nearPin)) problems.push(`${ref}: "place.near" names pin ${JSON.stringify(nearPin)} of ${nearRef}, which is not among its connected pins (${Object.keys(other.pins ?? {}).join(", ")})`);
      }
      if (pl.overhang !== undefined && (typeof pl.overhang !== "number" || !(pl.overhang >= 0) || pl.overhang > 20)) problems.push(`${ref}: "place.overhang" is a distance in mm (0 to 20)`);
      if (pl.overhang !== undefined && pl.edge === undefined) problems.push(`${ref}: "place.overhang" goes with "place.edge" (which edge to hang over)`);
      if (pl.within !== undefined) {
        if (pl.near === undefined) problems.push(`${ref}: "place.within" goes with "place.near" (the most it may be from that part or pin)`);
        else if (typeof pl.within !== "number" || !(pl.within > 0) || pl.within > 50) problems.push(`${ref}: "place.within" is a distance in mm (more than 0, up to 50)`);
      }
      if (pl.near !== undefined && pl.x !== undefined) problems.push(`${ref}: "place.near" has no effect with a fixed x and y; give one or the other`);
    }
    if (part.viaInPad !== undefined && typeof part.viaInPad !== "boolean") problems.push(`${ref}: "viaInPad" is true or false`);
    if (part.fanout !== undefined && typeof part.fanout !== "boolean") problems.push(`${ref}: "fanout" is true or false`);
  }
  for (const [net, pins] of netPins) if (pins.length < 2 && !uncounted.has(net)) problems.push(`Net ${net} has only one pin (${pins[0]}): connect it, or leave the pin out`);
  if (spec.groups !== undefined) {
    const used = new Set(spec.parts.map((p) => p?.group).filter((g): g is string => typeof g === "string"));
    const known = [...used].map((g) => JSON.stringify(g)).join(", ") || "none";
    const corners = new Map<string, string>();
    if (!spec.groups || typeof spec.groups !== "object" || Array.isArray(spec.groups)) problems.push(`"groups" maps group names to what they ask, e.g. {"Power": {"awayFrom": ["RF"]}}`);
    else
      for (const [g, w] of Object.entries(spec.groups)) {
        const at = `"groups.${g}"`;
        if (!used.has(g)) problems.push(`${at}: no part is in group ${JSON.stringify(g)} (the parts' groups: ${known})`);
        if (!w || typeof w !== "object") {
          problems.push(`${at} is an object, e.g. {"awayFrom": ["RF"]}`);
          continue;
        }
        if (w.awayFrom !== undefined && (!Array.isArray(w.awayFrom) || w.awayFrom.some((h) => typeof h !== "string"))) problems.push(`${at}: "awayFrom" is a list of group names`);
        else for (const h of w.awayFrom ?? []) if (!used.has(h) || h === g) problems.push(`${at}: "awayFrom" names ${JSON.stringify(h)}, ${h === g ? "its own group" : `which no part is in (the parts' groups: ${known})`}`);
        if (w.distance !== undefined && (typeof w.distance !== "number" || !(w.distance > 0 && w.distance <= 100))) problems.push(`${at}: "distance" is in mm, more than 0 and at most 100`);
        const iso = w.isolate;
        if (iso !== undefined) {
          const ia = `${at}.isolate`;
          if (!iso || typeof iso !== "object") problems.push(`${ia} is an object, e.g. {"edge": "bottom"}`);
          else {
            if (!["left", "right", "top", "bottom"].includes(iso.edge)) problems.push(`${ia}: "edge" is the board edge the group's tongue is on: left, right, top or bottom`);
            if (iso.align !== undefined && iso.align !== "start" && iso.align !== "end") problems.push(`${ia}: "align" is start (the left or top end of the edge) or end`);
            if (iso.bridge !== undefined && !(typeof iso.bridge === "number" && iso.bridge >= 1 && iso.bridge <= 30)) problems.push(`${ia}: "bridge" is its width in mm, 1 to 30`);
            if (iso.slot !== undefined && !(typeof iso.slot === "number" && iso.slot >= 0.5 && iso.slot <= 5)) problems.push(`${ia}: "slot" is its width in mm, 0.5 to 5`);
            const corner = `${iso.edge}/${iso.align ?? "start"}`;
            if (corners.has(corner)) problems.push(`${ia}: group ${JSON.stringify(corners.get(corner))} is isolated in the same corner (the ${iso.align ?? "start"} of the ${iso.edge} edge); give one "align": "end" or another edge`);
            corners.set(corner, g);
            for (const p of spec.parts) {
              if (p?.group !== g || !p.place) continue;
              const fixed = ["x", "y", "edge", "near", "side"].filter((k) => (p.place as Record<string, unknown>)[k] !== undefined);
              if (fixed.length) problems.push(`${ia}: ${p.ref} has "place.${fixed[0]}", but an isolated group's parts are placed on its tongue; leave that out`);
            }
          }
        }
      }
  }
  if (spec.chains !== undefined) {
    const byRef = new Map(spec.parts.map((p) => [p?.ref, p]));
    const seen = new Map<string, number>();
    if (!Array.isArray(spec.chains)) problems.push(`"chains" is a list of chains, each a list of references in signal order, e.g. [["J2", "C18", "U6", "U5"]]`);
    else
      spec.chains.forEach((chain, i) => {
        const at = `"chains[${i}]"`;
        if (!Array.isArray(chain) || chain.length < 2 || chain.some((r) => typeof r !== "string")) {
          problems.push(`${at} is a list of two references or more, in signal order`);
          return;
        }
        chain.forEach((ref, k) => {
          const part = byRef.get(ref);
          if (!part) return void problems.push(`${at}: no part is ${JSON.stringify(ref)}`);
          if (seen.has(ref)) problems.push(`${at}: ${ref} is ${seen.get(ref) === i ? "in this chain twice" : `in chains[${seen.get(ref)}] too`}`);
          seen.set(ref, i);
          const pl = part.place;
          if (k > 0 && pl?.near !== undefined && (pl.x === undefined || pl.y === undefined)) problems.push(`${at}: ${ref} has "place.near", but a chain puts it beside ${chain[k - 1]}; leave one out`);
          const prev = k > 0 ? byRef.get(chain[k - 1]!) : undefined;
          if (prev) {
            const mine = new Set(Object.values(part.pins ?? {}));
            if (!Object.values(prev.pins ?? {}).some((n) => mine.has(n))) problems.push(`${at}: ${chain[k - 1]} and ${ref} share no net, so ${ref} has nothing to sit beside`);
          }
        });
      });
  }
  // KiCad holds a net to the last skew rule it matches only: a net in two groups would be held to one.
  const groups = (b?.lengthMatch ?? []).filter((g) => Array.isArray(g?.nets));
  if (groups.length > 1) {
    const glob = (p: string) => new RegExp("^" + p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
    const twice = [...netPins.keys()].map((net) => ({ net, in: groups.map((g, i) => (g.nets.some((p) => glob(p).test(net)) ? g.name ?? `Length match ${i + 1}` : undefined)).filter((x): x is string => !!x) })).filter((x) => x.in.length > 1);
    if (twice.length)
      problems.push(
        `"board.lengthMatch": ${twice.slice(0, 4).map((x) => `${x.net} is in ${x.in.join(" and ")}`).join("; ")}${twice.length > 4 ? "; …" : ""}. KiCad holds a net to one skew rule only (the last it matches), so give each net one group. ` +
          `For differential pairs, matching each pair's two nets ("pairs": true) is usually the tighter need.`,
      );
  }
  for (const net of spec.powerFlags ?? []) if (!netPins.has(net) && !uncounted.has(net)) problems.push(`"powerFlags" names ${net}, which no pin is on`);
  if (b && typeof b.pour === "string" && !netPins.has(b.pour) && !uncounted.has(b.pour)) problems.push(`"board.pour" names ${b.pour}, which no pin is on`);
  for (const pl of b?.planes ?? []) if (typeof pl?.net === "string" && !netPins.has(pl.net) && !uncounted.has(pl.net)) problems.push(`"board.planes" names ${pl.net}, which no pin is on`);
  for (const st of b?.stitch ?? []) if (typeof st?.net === "string" && !netPins.has(st.net) && !uncounted.has(st.net)) problems.push(`"board.stitch" names ${st.net}, which no pin is on`);
  for (const c of b?.netClasses ?? []) {
    const fence = c?.viaFence;
    if (!fence || typeof fence !== "object") continue;
    if (typeof fence.net === "string" && fence.net && !netPins.has(fence.net) && !uncounted.has(fence.net)) problems.push(`"viaFence" names ${fence.net}, which no pin is on`);
    // Without a net of its own, the fence is the ground pour's: a board with none has nothing to fence with.
    if (fence.net === undefined && b?.pour === null) problems.push(`"viaFence" without a "net" is the ground pour's, and "board.pour" is null: name the fence's net`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Sheet layout
// ---------------------------------------------------------------------------

export interface SheetLayout {
  /** Symbol anchors (mm, on the 2.54 grid) by reference, PWR_FLAGs included. */
  at: Record<string, [number, number]>;
  /** Group headings. */
  notes: Array<{ at: [number, number]; text: string; heading: true }>;
  /** KiCad paper name that holds it. */
  paper: string;
  /** Where a line of text below everything goes (mm): the left margin, under the last row, still on the paper. */
  below: [number, number];
  /**
   * Pins whose net label or power symbol has no room, by reference: they face into a gap inside
   * their symbol (one drawn as several boxes side by side), and the label runs into what lies across.
   */
  crowded: Array<{ ref: string; pins: string[] }>;
}

interface Cell {
  ref: string;
  group: string;
  /** Room needed left, right, above and below the anchor. */
  l: number;
  r: number;
  t: number;
  b: number;
  /** Labelled pins whose label runs into another pin of the same symbol (see SheetLayout.crowded). */
  crowded: string[];
}

/** The room a symbol needs with its stubs, labels and power symbols, from its anchor. */
/**
 * Where a symbol's reference and value are drawn, as its library places them (the part's own texts),
 * as boxes round the anchor on the sheet (Y down). A field beside the body (a protection diode's value
 * to its right) needs room there as much as a label does.
 */
function fieldBoxes(def: List, texts: Record<string, string>): Box[] {
  const out: Box[] = [];
  for (const p of findChildren(def, "property")) {
    const text = texts[String(arg(p, 0))];
    const at = findChild(p, "at"), effects = findChild(p, "effects");
    const hidden = [p, effects].some((n) => n && arg(findChild(n, "hide"), 0) === "yes") || !!effects?.children.some((c) => !isList(c) && String((c as { raw?: string }).raw) === "hide");
    if (!text || !at || hidden) continue;
    const x = Number(arg(at, 0)), y = -Number(arg(at, 1)), upright = Number(arg(at, 2) ?? 0) % 180 === 90;
    const justify = findChildren(effects ?? list("effects"), "justify").flatMap((j) => [0, 1].map((k) => String(arg(j, k) ?? "")));
    const w = text.length * CHAR, h = 1.27;
    const [lo, hi] = justify.includes("left") ? [0, w] : justify.includes("right") ? [-w, 0] : [-w / 2, w / 2];
    out.push(upright ? { x0: x - h / 2, x1: x + h / 2, y0: y - hi, y1: y - lo } : { x0: x + lo, x1: x + hi, y0: y - h / 2, y1: y + h / 2 });
  }
  return out;
}

function cellOf(ref: string, group: string, value: string, pins: LibPinGeom[], nets: Record<string, string>, power: Record<string, string>, fields: Box[] = []): Cell {
  let l = 3.81, r = 3.81, t = 3.81, b = 3.81;
  for (const f of fields) {
    l = Math.max(l, -f.x0);
    r = Math.max(r, f.x1);
    t = Math.max(t, -f.y0);
    b = Math.max(b, f.y1);
  }
  let sideways = false;
  const ends: Array<{ pin: LibPinGeom; x: number; y: number; out: { x: number; y: number }; reach?: number }> = [];
  for (const p of pins) {
    // Sheet coordinates: Y down.
    const x = p.tip.x, y = -p.tip.y;
    l = Math.max(l, -x);
    r = Math.max(r, x);
    t = Math.max(t, -y);
    b = Math.max(b, y);
    const net = nets[p.number] ?? nets[p.name];
    const rad = (p.angle * Math.PI) / 180;
    const out = { x: -Math.round(Math.cos(rad)), y: Math.round(Math.sin(rad)) }; // away from the body, on the sheet
    if (net === undefined) {
      ends.push({ pin: p, x, y, out });
      continue;
    }
    const reach = STUB + (power[net] ? 6.35 : net.length * CHAR + 1.27);
    ends.push({ pin: p, x, y, out, reach });
    if (out.x < 0) l = Math.max(l, -x + reach);
    if (out.x > 0) r = Math.max(r, x + reach);
    if (out.y < 0) t = Math.max(t, -y + reach);
    if (out.y > 0) b = Math.max(b, y + reach);
    if (out.x) sideways = true;
  }
  // A label runs into another pin of the symbol in front of it (across a gap inside the symbol), or
  // meets that pin's own label coming the other way.
  const crowded = new Set<string>();
  for (const e of ends) {
    if (e.reach === undefined) continue;
    for (const o of ends) {
      if (o === e) continue;
      const ahead = (o.x - e.x) * e.out.x + (o.y - e.y) * e.out.y;
      const aside = Math.abs((o.x - e.x) * e.out.y - (o.y - e.y) * e.out.x);
      if (ahead <= 0 || aside >= 1.27) continue;
      const facing = o.out.x === -e.out.x && o.out.y === -e.out.y && o.reach !== undefined;
      if (ahead < e.reach + (facing ? o.reach! : 0)) crowded.add(e.pin.number);
    }
  }
  // Reference and value: beside an upright two-pin part, above a part with pins to its sides.
  const text = Math.max(ref.length, value.length) * CHAR + 2.54;
  if (sideways) t += 5.08;
  else r = Math.max(r, 2.54 + text);
  return { ref, group, l: snapUp(l), r: snapUp(r), t: snapUp(t), b: snapUp(b), crowded: [...crowded] };
}

const MARGIN = 15.24;
const TITLE_BLOCK = 40.64;
const GUTTER = 5.08;
const HEADING = 7.62;

function pack(cells: Cell[], groups: string[], width: number): { at: SheetLayout["at"]; notes: SheetLayout["notes"]; height: number } {
  const at: SheetLayout["at"] = {};
  const notes: SheetLayout["notes"] = [];
  // Each group is a box: its parts in rows, under its heading. The boxes fill the sheet left to right, then down.
  let x0 = 0, y0 = 0, shelf = 0;
  for (const group of groups) {
    const mine = cells.filter((c) => c.group === group);
    if (!mine.length) continue;
    const local: Array<{ ref: string; x: number; y: number }> = [];
    const head = group ? HEADING : 0;
    let x = 0, y = head, rowH = 0, w = group ? group.length * 2 * CHAR : 0;
    for (const c of mine) {
      const cw = c.l + c.r + GUTTER;
      if (x > 0 && x + cw > width) {
        x = 0;
        y += rowH;
        rowH = 0;
      }
      local.push({ ref: c.ref, x: x + c.l, y: y + c.t });
      x += cw;
      w = Math.max(w, x);
      rowH = Math.max(rowH, c.t + c.b + GUTTER);
    }
    const h = y + rowH;
    if (x0 > 0 && x0 + w > width) {
      x0 = 0;
      y0 += shelf + GUTTER;
      shelf = 0;
    }
    if (group) notes.push({ at: [round(x0), round(y0 + HEADING - 2.54)], text: group, heading: true });
    for (const l of local) at[l.ref] = [round(snapUp(x0) + l.x), round(snapUp(y0) + l.y)];
    x0 += snapUp(w + 2 * GUTTER);
    shelf = Math.max(shelf, h);
  }
  return { at, notes, height: y0 + shelf };
}

/** References of the PWR_FLAG symbols a spec asks for, by net. */
export function designPowerFlags(spec: DesignSpec): Array<{ ref: string; net: string }> {
  return [...new Set(spec.powerFlags ?? [])].map((net, i) => ({ ref: `#FLG${String(i + 1).padStart(2, "0")}`, net }));
}

const FLAG_GROUP = "Power flags";

/**
 * Places for every symbol: groups in the order they first appear, each under
 * its heading, parts left to right in rows. The smallest paper from A4 up
 * that holds the result is chosen. Coordinates start at the sheet's margin.
 */
export function layoutDesignSheet(spec: DesignSpec, libs: Pick<DesignLibraries, "symbol">): SheetLayout {
  const resolve = symbolResolver(libs);
  const power = designPowerNets(spec, libs);
  const cells: Cell[] = [];
  const crowded: SheetLayout["crowded"] = [];
  const groups: string[] = [];
  const group = (g: string) => {
    if (!groups.includes(g)) groups.push(g);
    return g;
  };
  for (const part of spec.parts) {
    const def = resolve(part.symbol);
    if (!def) throw new Error(`No symbol ${part.symbol}`);
    const fields = fieldBoxes(def, { Reference: part.ref, Value: part.value });
    const pins: string[] = [];
    for (const u of partUnits(part, def)) {
      const cell = cellOf(u.key, group(part.group ?? ""), part.value, libPins(def, u.unit), u.pins, power, fields);
      cells.push(cell);
      pins.push(...cell.crowded);
    }
    if (pins.length) crowded.push({ ref: part.ref, pins });
  }
  const flag = resolve(`${POWER_LIB}:PWR_FLAG`);
  for (const f of designPowerFlags(spec)) {
    if (!flag) throw new Error("KiCad's power library has no PWR_FLAG");
    cells.push(cellOf(f.ref, group(FLAG_GROUP), "", libPins(flag), { "1": f.net }, power));
  }
  const papers = ["A4", "A3", "A2", "A1", "A0"];
  for (const paper of papers) {
    const [w, h] = PAPER_SIZES[paper]!;
    const packed = pack(cells, groups, w - 2 * MARGIN);
    if (packed.height <= h - MARGIN - TITLE_BLOCK || paper === "A0") {
      const shift = (p: [number, number]): [number, number] => [round(snapUp(MARGIN) + p[0]), round(snapUp(MARGIN) + p[1])];
      const at: SheetLayout["at"] = {};
      for (const [ref, p] of Object.entries(packed.at)) at[ref] = shift(p);
      const below: [number, number] = [snapUp(MARGIN), Math.min(round(snapUp(MARGIN) + packed.height + 2 * GRID), h - MARGIN)];
      return { at, notes: packed.notes.map((n) => ({ ...n, at: shift(n.at) })), paper, below, crowded };
    }
  }
  throw new Error("unreachable");
}

/** The spec as a block spec, for generateBlockSchematic: laid out, with power symbols and PWR_FLAGs. */
export function designBlockSpec(spec: DesignSpec, libs: Pick<DesignLibraries, "symbol">, layout = layoutDesignSheet(spec, libs)): BlockSpec {
  const resolve = symbolResolver(libs);
  const units = spec.parts.map((p) => ({ part: p, def: resolve(p.symbol)! })).flatMap(({ part, def }) => partUnits(part, def).map((u) => ({ ...u, part, def, multi: symbolUnits(def).count > 1 })));
  const parts: BlockPart[] = units.map(({ part: p, unit, key, pins, multi }) => ({
    ref: p.ref,
    symbol: p.symbol,
    value: p.value,
    footprint: p.footprint,
    at: layout.at[key]!,
    unit: multi ? unit : undefined,
    dnp: p.dnp,
    fields: p.fields,
    pins,
    otherPins: p.otherPins ?? "ignore",
    basis: "convention",
  }));
  for (const f of designPowerFlags(spec)) parts.push({ ref: f.ref, symbol: `${POWER_LIB}:PWR_FLAG`, value: "PWR_FLAG", at: layout.at[f.ref]!, pins: { "1": f.net }, basis: "convention" });
  // Neighbouring pins on one side that share a net are wired together and labelled once (VIN and EN, several GND pins).
  const join: string[][] = [];
  for (const { part, def, unit, pins: given } of units) {
    const pins = libPins(def, unit);
    const netOf = (p: LibPinGeom) => given[p.number] ?? given[p.name];
    const sides = new Map<string, LibPinGeom[]>();
    for (const p of pins) {
      const vertical = p.angle === 90 || p.angle === 270; // the pin runs up or down, so its side's tips share a y
      const key = `${p.angle}:${vertical ? p.tip.y : p.tip.x}`;
      (sides.get(key) ?? sides.set(key, []).get(key)!).push(p);
    }
    for (const [key, side] of sides) {
      const vertical = key.startsWith("90:") || key.startsWith("270:");
      const sorted = [...side].sort((a, b) => (vertical ? a.tip.x - b.tip.x : a.tip.y - b.tip.y));
      let run: LibPinGeom[] = [];
      const flush = () => {
        if (run.length > 1) join.push(run.map((p) => `${part.ref}.${p.number}`));
        run = [];
      };
      for (const p of sorted) {
        const net = netOf(p);
        const last = run[run.length - 1];
        if (last && p.tip.x === last.tip.x && p.tip.y === last.tip.y) continue; // stacked pins are one connection
        if (last && (net === undefined || net !== netOf(last))) flush();
        if (net !== undefined) run.push(p);
      }
      flush();
    }
  }
  return {
    join,
    id: spec.name,
    title: spec.title ?? spec.name,
    description: spec.description ?? "",
    keywords: [],
    category: "",
    status: "draft",
    license: "",
    sources: [],
    power: designPowerNets(spec, libs),
    parts,
    notes: layout.notes,
    checklist: [],
  };
}

// ---------------------------------------------------------------------------
// Board placement
// ---------------------------------------------------------------------------

export interface PlaceItem {
  reference: string;
  /** The footprint's extent around its anchor, unrotated (footprintExtent). */
  extent: { x: number; y: number; w: number; h: number };
  /**
   * Pads relative to the anchor, unrotated, with their nets (and numbers, for a `near` that names one),
   * and the radius of the circle round each (half its diagonal): pads on opposite sides keep apart by it.
   */
  pads: Array<{ x: number; y: number; net: string; number?: string; r?: number }>;
  group?: string;
  /** A fixed anchor position (board coordinates). */
  at?: Point;
  /** Against this edge of the area. */
  edge?: "left" | "right" | "top" | "bottom";
  /** A fixed rotation; otherwise the four right angles are tried. */
  rotate?: number;
  /**
   * The side it is on (default front). Its extent, pads and boxes are then as seen from the front: a
   * back part's mirrored left/right. Parts on opposite sides keep apart only where one is `through`.
   */
  side?: "front" | "back";
  /** It has through-hole pads (or holes): it takes room on both sides. */
  through?: boolean;
  /** Where along its edge: the start (left or top), the middle or the end. */
  align?: "start" | "center" | "end";
  /** Where along its edge its middle goes (board coordinates: x on the top or bottom edge, y on the left or right). */
  along?: number;
  /** The reference of a part to sit beside, or "U1:1" for one of its pads. */
  near?: string;
  /**
   * A copy of another part in a repeated channel (spec.repeat with a pitch): once that part is placed,
   * this one goes where it went moved by (dx, dy), turned the same way, when that spot is free; else
   * it is placed like any other part.
   */
  follow?: { ref: string; dx: number; dy: number };
  /** How far the part's body (`hang`, else its box) may reach over its edge, mm. */
  overhang?: number;
  /**
   * What an overhang is measured on, footprint-local and unrotated: the part's drawn body (its fab
   * outline), when its box reaches past it (a module whose courtyard includes its antenna's keep-out).
   */
  hang?: { x: number; y: number; w: number; h: number };
  /** The box round its pads' copper, footprint-local and unrotated: an overhang stops where they would come closer to the edge than `edgeClearance`. */
  padExtent?: { x: number; y: number; w: number; h: number };
  /** The footprint's body without its reference text, when `extent` includes that: what its pads are judged against. */
  body?: { x: number; y: number; w: number; h: number };
  /**
   * The body as rectangles, footprint-local and unrotated, when its courtyard isn't one rectangle (a
   * module whose antenna end is wider, two connectors): parts are kept apart by these, as KiCad's
   * courtyard check does, and not by the box round them all (courtyardBoxes).
   */
  courtyard?: Array<{ x: number; y: number; w: number; h: number }>;
  /**
   * The reference text's box, when `extent` includes it. Then parts are kept apart by their bodies, as
   * KiCad's courtyard check does, and a text only has to stay off other texts and off what `textKeepOff`
   * lists of other parts: it may lie over another part's body, as long as it misses its pads and silkscreen.
   */
  label?: { x: number; y: number; w: number; h: number };
  /** What another part's reference text must not cover (its pads and silkscreen), footprint-local and unrotated. */
  textKeepOff?: Array<{ x: number; y: number; w: number; h: number }>;
  /**
   * Pads and holes outside the body (a module's mounting holes, when its courtyard covers only its
   * connectors), footprint-local and unrotated: other parts' bodies keep off them as they do off the body.
   */
  outside?: Array<{ x: number; y: number; w: number; h: number }>;
  /** The side a connector opens to (where the wire or the plug goes in), as a direction in the footprint's own axes, when known. */
  opening?: Point;
  /** Groups whose parts this part keeps away from, body edge to body edge, mm (groupSeparations). */
  awayFrom?: Array<{ group: string; distance: number }>;
  /**
   * Its place in a signal chain (spec.chains; see chainItems): the chain's first and last parts, the
   * part before it, and the nets it shares with the parts before and after it.
   */
  chain?: { start: string; end: string; after?: string; in?: string; out?: string };
  /**
   * The footprint's own rule areas that keep other footprints out (a module's antenna keep-out), as
   * boxes, footprint-local and unrotated: other parts' bodies stay out of them, as KiCad's DRC holds
   * their courtyards out.
   */
  keepOut?: Array<{ x: number; y: number; w: number; h: number }>;
}

export interface PartPlacement {
  at: Point;
  /** Degrees, counter-clockwise on screen, as KiCad's footprint angle. */
  rotate: number;
  /** For a part given an overhang: how far its body (`hang`, else its box) reaches over its edge, mm. Less than asked when its pads keep the edge clearance. */
  overhang?: number;
}

/** A footprint-local point on the board, for a footprint at `at` turned by `deg` (KiCad's angle: counter-clockwise with Y down). */
export function footprintPoint(p: Point, at: Point, deg: number): Point {
  const r = (deg * Math.PI) / 180;
  const c = Math.round(Math.cos(r) * 1e9) / 1e9, s = Math.round(Math.sin(r) * 1e9) / 1e9;
  return { x: at.x + p.x * c + p.y * s, y: at.y - p.x * s + p.y * c };
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function boxOf(it: PlaceItem, at: Point, deg: number): Box {
  return turned(it.extent, at, deg);
}

/** A footprint-local box, unrotated, on the board for a footprint at `at` turned by `deg`. */
function turned(e: { x: number; y: number; w: number; h: number }, at: Point, deg: number): Box {
  const pts = [
    { x: e.x, y: e.y },
    { x: e.x + e.w, y: e.y },
    { x: e.x, y: e.y + e.h },
    { x: e.x + e.w, y: e.y + e.h },
  ].map((p) => footprintPoint(p, at, deg));
  return { x0: Math.min(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), x1: Math.max(...pts.map((p) => p.x)), y1: Math.max(...pts.map((p) => p.y)) };
}

/**
 * A library footprint's own rule areas that keep footprints out on the front (PlaceItem.keepOut), as
 * the box round each, footprint-local: `zones` are those parsed from the footprint's .kicad_mod, where
 * the footprint sits at the origin unturned.
 */
export function keepOutBoxes(zones: Array<Pick<Zone, "keepout" | "noFootprints" | "layers" | "outline">>): Array<{ x: number; y: number; w: number; h: number }> | undefined {
  const front = (l: string) => l === "F.Cu" || l === "*.Cu" || l === "F&B.Cu";
  const boxes = zones
    .filter((z) => z.keepout && z.noFootprints && z.layers.some(front) && z.outline.length >= 3)
    .map((z) => {
      const xs = z.outline.map((p) => p.x), ys = z.outline.map((p) => p.y);
      const x = Math.min(...xs), y = Math.min(...ys);
      return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
    });
  return boxes.length ? boxes : undefined;
}

/**
 * A footprint's courtyard as rectangles, footprint-local (PlaceItem.courtyard), when it is drawn as one
 * straight-sided outline that isn't a rectangle (a module whose antenna end is wider than its body):
 * cut into strips across x. Otherwise undefined, and the box round the courtyard stands for it: a
 * rectangle says it all, and a courtyard drawn as several outlines (a module's two connectors) has the
 * module's body above them, which it doesn't draw.
 */
export function courtyardBoxes(fp: Pick<Footprint, "graphics">): Array<{ x: number; y: number; w: number; h: number }> | undefined {
  const outlines = ["F.CrtYd", "B.CrtYd"].flatMap((side) => chainOutlines(fp.graphics.filter((g) => g.layer === side && g.points.length)).outlines).filter((o) => o.length >= 3);
  if (outlines.length !== 1) return undefined;
  const out: Array<{ x: number; y: number; w: number; h: number }> = [];
  const eps = 1e-6;
  for (const o of outlines) {
    const edges = o.map((a, k) => [a, o[(k + 1) % o.length]!] as const).filter(([a, b]) => Math.hypot(b.x - a.x, b.y - a.y) > eps);
    if (!edges.every(([a, b]) => Math.abs(a.x - b.x) < eps || Math.abs(a.y - b.y) < eps)) {
      const xs = o.map((p) => p.x), ys = o.map((p) => p.y);
      out.push({ x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
      continue;
    }
    // Strips between the outline's corners' x: inside each, where the outline is along y.
    const xs = [...new Set(o.map((p) => Math.round(p.x * 1e6) / 1e6))].sort((a, b) => a - b);
    let open: { x0: number; x1: number; spans: number[] } | undefined;
    const close = () => {
      const r = (v: number) => Math.round(v * 1e6) / 1e6;
      if (open) for (let k = 0; k + 1 < open.spans.length; k += 2) out.push({ x: r(open.x0), y: r(open.spans[k]!), w: r(open.x1 - open.x0), h: r(open.spans[k + 1]! - open.spans[k]!) });
    };
    for (let i = 0; i + 1 < xs.length; i++) {
      const mid = (xs[i]! + xs[i + 1]!) / 2;
      const spans = edges.filter(([a, b]) => Math.abs(a.y - b.y) < eps && Math.min(a.x, b.x) < mid && mid < Math.max(a.x, b.x)).map(([a]) => a.y).sort((a, b) => a - b);
      if (open && open.x1 === xs[i] && open.spans.length === spans.length && open.spans.every((y, k) => Math.abs(y - spans[k]!) < eps)) open.x1 = xs[i + 1]!;
      else {
        close();
        open = { x0: xs[i]!, x1: xs[i + 1]!, spans };
      }
    }
    close();
  }
  return out.length > 1 ? out : undefined;
}

/**
 * Place footprints inside `area` (the board outline's rectangle), without
 * overlaps. Fixed parts go first, then parts bound to an edge, then the part
 * with the most pads in the middle; after that, always the part most
 * connected to those already placed, at the free spot and right-angle
 * rotation where its pads are closest to the pads they connect to. Nets with
 * few pins pull hardest; nets in `weakNets` (a poured ground) barely pull.
 * Parts that find no room are returned in `unplaced`.
 */
export function placeParts(
  items: PlaceItem[],
  area: { x: number; y: number; w: number; h: number },
  o: { margin?: number; gap?: number; weakNets?: string[]; keepouts?: Array<{ x: number; y: number; w: number; h: number }>; edgeClearance?: number } = {},
): { placed: Record<string, PartPlacement>; unplaced: string[] } {
  const margin = o.margin ?? 1;
  const gap = o.gap ?? 0.5;
  const weak = new Set(o.weakNets ?? []);
  // A connector on an edge may sit close to its neighbours: the roomy gap of an empty board must not
  // keep it out of the one space beside the pins it connects to.
  const tight = Math.min(gap, 0.5);
  const keepouts: Box[] = (o.keepouts ?? []).map((k) => ({ x0: k.x, y0: k.y, x1: k.x + k.w, y1: k.y + k.h }));
  /** Cost per mm away from where the spec's `near` or `align` asks for: more than any part's nets pull. */
  const ASKED = 20;
  /** Cost per mm off a signal chain's line (spec.chains): it turns a part, after `near` has put it beside the part before. */
  const LINE = 4;
  const byRef = new Map(items.map((it) => [it.reference, it]));
  /** Each part's copies in repeated channels (PlaceItem.follow). */
  const followers = new Map<string, PlaceItem[]>();
  for (const it of items) if (it.follow) (followers.get(it.follow.ref) ?? followers.set(it.follow.ref, []).get(it.follow.ref)!).push(it);
  const inner: Box = { x0: area.x + margin, y0: area.y + margin, x1: area.x + area.w - margin, y1: area.y + area.h - margin };
  const centre = { x: area.x + area.w / 2, y: area.y + area.h / 2 };
  // About 3000 candidate spots, on a grid no finer than 0.25 mm.
  const step = Math.min(2, Math.max(0.25, Math.round(Math.sqrt((area.w * area.h) / 3000) * 4) / 4));

  const netSize = new Map<string, number>();
  for (const it of items) for (const p of it.pads) if (p.net) netSize.set(p.net, (netSize.get(p.net) ?? 0) + 1);
  const weight = (net: string) => {
    const n = netSize.get(net) ?? 0;
    if (!net || n < 2) return 0;
    return (weak.has(net) ? 0.05 : 1) / Math.sqrt(n - 1);
  };

  const area2 = (it: PlaceItem) => it.extent.w * it.extent.h;
  const groupOf = new Map(items.map((it) => [it.reference, it.group]));
  /** The part a `near` names, and the pad when it names one ("U1:1"). */
  const nearRef = (it: PlaceItem) => it.near?.split(":")[0];
  const nearPad = (it: PlaceItem) => (it.near?.includes(":") ? it.near.slice(it.near.indexOf(":") + 1) : undefined);
  const attempt = (edgeOrder: PlaceItem[]): { placed: Record<string, PartPlacement>; unplaced: string[] } => {
    const placed: Record<string, PartPlacement> = {};
    /** Placed parts: the whole box, and, for a part with a separate label, its body, label and what texts keep off. */
    let boxes: Array<Box & { ref: string; body: Box; parts?: Box[]; label?: Box; keepOff?: Box[]; outside?: Box[]; keepOut?: Box[]; side: "front" | "back"; through: boolean; padsAt: Array<Point & { r: number }> }> = [];
    // Placed pads by net, with what they belong to: its part and group, and whether it is more than a two-pad part.
    const netPads = new Map<string, Array<Point & { ref: string; group?: string; big: boolean }>>();
    const groupAt = new Map<string, Array<Point & { ref: string }>>();
    const unplaced: string[] = [];
    /** Placed parts' numbered pads, on the board. */
    const padAt = new Map<string, Map<string, Point & { net: string }>>();
    const apart = (b: Box, p: Box, gap: number) => b.x1 + gap <= p.x0 || p.x1 + gap <= b.x0 || b.y1 + gap <= p.y0 || p.y1 + gap <= b.y0;
    /** A part's boxes at a spot: whole, body (and its courtyard's rectangles), label and what other texts keep off. */
    const shapes = (it: PlaceItem, at: Point, deg: number) => {
      const whole = boxOf(it, at, deg);
      const outside = it.outside?.length ? it.outside.map((k) => turned(k, at, deg)) : undefined;
      const parts = it.courtyard?.length ? it.courtyard.map((k) => turned(k, at, deg)) : undefined;
      const keepOut = it.keepOut?.length ? it.keepOut.map((k) => turned(k, at, deg)) : undefined;
      const side = it.side ?? "front", through = !!it.through;
      const padsAt = it.pads.map((p) => ({ ...footprintPoint(p, at, deg), r: p.r ?? 0 }));
      if (!it.label || !it.body) return { ...whole, ref: it.reference, body: whole, parts, outside, keepOut, side, through, padsAt };
      return { ...whole, ref: it.reference, body: turned(it.body, at, deg), parts, label: turned(it.label, at, deg), keepOff: (it.textKeepOff ?? it.courtyard ?? [it.body]).map((k) => turned(k, at, deg)), outside, keepOut, side, through, padsAt };
    };
    /** A placed part's body: its courtyard's rectangles, or the one box. */
    const bodyOf = (a: (typeof boxes)[number]) => a.parts ?? [a.body];
    const bodiesApart = (a: (typeof boxes)[number], p: (typeof boxes)[number], gap: number) => bodyOf(a).every((x) => bodyOf(p).every((y) => apart(x, y, gap)));
    const TEXT_GAP = 0.2;
    const separate = (a: (typeof boxes)[number], p: (typeof boxes)[number], gap: number) => {
      // Neither part's body (nor its pads outside it) in the other's own keep-out.
      const inKeepOut = (x: (typeof boxes)[number], y: (typeof boxes)[number]) => !!y.keepOut?.some((k) => [...bodyOf(x), ...(x.outside ?? [])].some((b) => !apart(b, k, 0)));
      if (inKeepOut(a, p) || inKeepOut(p, a)) return false;
      // Surface-mount parts on opposite sides may overlap (their courtyards and texts are on their own
      // sides), but not pad over pad: a pad's track needs room for its via to the other side.
      if (a.side !== p.side && !a.through && !p.through) return a.padsAt.every((x) => p.padsAt.every((y) => Math.hypot(x.x - y.x, x.y - y.y) >= x.r + y.r + gap));
      // A body keeps off the other part's pads and holes outside its body too.
      if (a.outside?.some((h) => bodyOf(p).some((b) => !apart(b, h, gap))) || p.outside?.some((h) => bodyOf(a).some((b) => !apart(b, h, gap)))) return false;
      if (!a.label && !p.label) return a.parts || p.parts ? bodiesApart(a, p, gap) : apart(a, p, gap);
      if (!bodiesApart(a, p, gap)) return false;
      if (a.label && p.label && !apart(a.label, p.label, TEXT_GAP)) return false;
      if (a.label && (p.keepOff ?? bodyOf(p)).some((k) => !apart(a.label!, k, TEXT_GAP))) return false;
      if (p.label && (a.keepOff ?? bodyOf(a)).some((k) => !apart(p.label!, k, TEXT_GAP))) return false;
      return true;
    };
    // An area that keeps parts out keeps out their bodies (KiCad's rule area checks courtyards): a
    // reference text may lie over it.
    const clear = (s: (typeof boxes)[number], gap: number) => boxes.every((p) => separate(s, p, gap)) && keepouts.every((k) => bodyOf(s).every((b) => apart(b, k, 0)) && !s.outside?.some((h) => !apart(h, k, 0)));
    const commit = (it: PlaceItem, at: Point, rotate: number) => {
      placed[it.reference] = { at: { x: round(at.x), y: round(at.y) }, rotate };
      if (it.edge && it.overhang) {
        const b = it.hang ? turned(it.hang, at, rotate) : boxOf(it, at, rotate);
        const by = { left: area.x - b.x0, right: b.x1 - area.x - area.w, top: area.y - b.y0, bottom: b.y1 - area.y - area.h }[it.edge];
        placed[it.reference]!.overhang = round(Math.max(0, by));
      }
      boxes.push(shapes(it, at, rotate));
      for (const p of it.pads) if (p.net) (netPads.get(p.net) ?? netPads.set(p.net, []).get(p.net)!).push({ ...footprintPoint(p, at, rotate), ref: it.reference, group: it.group, big: it.pads.length > 2 });
      if (it.group) (groupAt.get(it.group) ?? groupAt.set(it.group, []).get(it.group)!).push({ ...at, ref: it.reference });
      padAt.set(it.reference, new Map(it.pads.filter((p) => p.number !== undefined).map((p) => [p.number!, { ...footprintPoint(p, at, rotate), net: p.net }])));
    };
    /** Take a placed part off again, to place it anew knowing what came after it. */
    const lift = (it: PlaceItem) => {
      delete placed[it.reference];
      boxes = boxes.filter((b) => b.ref !== it.reference);
      for (const [net, pads] of netPads) netPads.set(net, pads.filter((q) => q.ref !== it.reference));
      for (const [g, at] of groupAt) groupAt.set(g, at.filter((q) => q.ref !== it.reference));
      padAt.delete(it.reference);
    };

    /**
     * A signal chain's line, once its first part is placed: from that part's pad on the way on, inwards
     * from its edge, else towards the last part where that is fixed, else towards the middle.
     */
    const lineOf = (start: string): { o: Point; d: Point } | undefined => {
      const s = byRef.get(start), p = placed[start];
      if (!s || !p) return undefined;
      const pads = s.pads.filter((q) => q.net === s.chain?.out).map((q) => footprintPoint(q, p.at, p.rotate));
      const o = pads.length ? { x: pads.reduce((a, q) => a + q.x, 0) / pads.length, y: pads.reduce((a, q) => a + q.y, 0) / pads.length } : p.at;
      const end = s.chain ? byRef.get(s.chain.end) : undefined;
      const to = end?.at ?? centre;
      let d = s.edge ? { left: { x: 1, y: 0 }, right: { x: -1, y: 0 }, top: { x: 0, y: 1 }, bottom: { x: 0, y: -1 } }[s.edge] : { x: to.x - o.x, y: to.y - o.y };
      const n = Math.hypot(d.x, d.y);
      d = n > 1e-6 ? { x: d.x / n, y: d.y / n } : { x: 1, y: 0 };
      return { o, d };
    };
    const cost = (it: PlaceItem, at: Point, deg: number): number => {
      let c = 0, pulled = false;
      for (const p of it.pads) {
        const w = weight(p.net);
        let others = w ? netPads.get(p.net) : undefined;
        if (!others || !others.length) continue;
        // A part belongs with its own group's pads on the net, and a two-pad part (a decoupling capacitor,
        // a pull-up) with a pin of the device it serves rather than with another capacitor.
        const own = it.group ? others.filter((t) => t.group === it.group) : [];
        if (own.length) others = own;
        if (it.pads.length <= 2) {
          const devices = others.filter((t) => t.big);
          if (devices.length) others = devices;
        }
        const q = footprintPoint(p, at, deg);
        let d = Infinity;
        for (const t of others) d = Math.min(d, Math.abs(t.x - q.x) + Math.abs(t.y - q.y));
        c += w * d;
        pulled = true;
      }
      const mates = it.group ? groupAt.get(it.group) : undefined;
      if (mates?.length) {
        const g = { x: mates.reduce((s, m) => s + m.x, 0) / mates.length, y: mates.reduce((s, m) => s + m.y, 0) / mates.length };
        c += 0.15 * (Math.abs(g.x - at.x) + Math.abs(g.y - at.y));
      }
      // What the spec asks for outweighs what the nets suggest.
      const b = boxOf(it, at, deg);
      const beside = it.near ? boxes.find((p) => p.ref === nearRef(it)) : undefined;
      const target = beside && nearPad(it) !== undefined ? padAt.get(beside.ref)?.get(nearPad(it)!) : undefined;
      if (target) {
        // Beside that pad: the nearest of this part's pads on the same net (its other pads if none are).
        const mine = it.pads.filter((p) => p.net === target.net);
        let d = Infinity;
        for (const p of mine.length ? mine : it.pads) {
          const q = footprintPoint(p, at, deg);
          d = Math.min(d, Math.abs(q.x - target.x) + Math.abs(q.y - target.y));
        }
        if (Number.isFinite(d)) c += ASKED * d;
      } else if (beside) {
        // Beside its body (the nearest of its courtyard's rectangles): a label in between doesn't count as distance.
        const mine = it.courtyard?.length ? it.courtyard.map((k) => turned(k, at, deg)) : [it.label && it.body ? turned(it.body, at, deg) : b];
        let d = Infinity;
        for (const o of bodyOf(beside)) for (const m of mine) d = Math.min(d, Math.max(0, o.x0 - m.x1, m.x0 - o.x1) + Math.max(0, o.y0 - m.y1, m.y0 - o.y1));
        c += ASKED * d;
      }
      if (it.align && it.edge) {
        const [lo, hi, from, to] = it.edge === "top" || it.edge === "bottom" ? [b.x0, b.x1, inner.x0, inner.x1] : [b.y0, b.y1, inner.y0, inner.y1];
        c += ASKED * (it.align === "start" ? lo - from : it.align === "end" ? to - hi : Math.abs((lo + hi) / 2 - (from + to) / 2));
      }
      if (it.along !== undefined && it.edge) {
        // The middle of its body, not of its reference text.
        const body = it.body ? boxOf({ ...it, extent: it.body }, at, deg) : b;
        const [lo, hi] = it.edge === "top" || it.edge === "bottom" ? [body.x0, body.x1] : [body.y0, body.y1];
        c += ASKED * Math.abs((lo + hi) / 2 - it.along);
      }
      // Away from the groups it keeps away from: as asked, more than the nets pull it in.
      if (it.awayFrom?.length) {
        const mine = it.courtyard?.length ? it.courtyard.map((k) => turned(k, at, deg)) : [it.body ? turned(it.body, at, deg) : b];
        for (const w of it.awayFrom)
          for (const p of boxes) {
            if (groupOf.get(p.ref) !== w.group) continue;
            let d = Infinity;
            for (const o of bodyOf(p)) for (const m of mine) d = Math.min(d, Math.hypot(Math.max(0, o.x0 - m.x1, m.x0 - o.x1), Math.max(0, o.y0 - m.y1, m.y0 - o.y1)));
            if (d < w.distance) c += ASKED * (w.distance - d);
          }
      }
      // In a signal chain: its signal pads on the chain's line, the way on ahead of the way in, a shunt part
      // across the line, and not back past the part before it.
      const line = it.chain && it.chain.start !== it.reference ? lineOf(it.chain.start) : undefined;
      if (line) {
        const { in: inNet, out: outNet, after } = it.chain!;
        const along = (q: Point) => (q.x - line.o.x) * line.d.x + (q.y - line.o.y) * line.d.y;
        const across = (q: Point) => Math.abs((q.x - line.o.x) * line.d.y - (q.y - line.o.y) * line.d.x);
        const mean = (qs: Point[]) => qs.reduce((s, q) => s + along(q), 0) / qs.length;
        const ins = it.pads.filter((p) => p.net === inNet).map((p) => footprintPoint(p, at, deg));
        const outs = it.pads.filter((p) => p.net === outNet && p.net !== inNet).map((p) => footprintPoint(p, at, deg));
        for (const q of [...ins, ...outs]) c += LINE * across(q);
        if (ins.length && outs.length) c += LINE * Math.max(0, mean(ins) - mean(outs));
        if (ins.length && outNet === inNet) {
          const a = mean(ins);
          for (const p of it.pads) if (p.net !== inNet) c += LINE * Math.abs(along(footprintPoint(p, at, deg)) - a);
        }
        const before = after ? [...(padAt.get(after)?.values() ?? [])].filter((q) => q.net === inNet) : [];
        if (before.length && ins.length) c += LINE * Math.max(0, Math.max(...before.map(along)) - Math.min(...ins.map(along)));
      }
      // Nothing to be near yet: towards the middle. Always a small pull there, to break ties compactly.
      c += (pulled || mates?.length || beside || it.align || it.along !== undefined ? 0.01 : 1) * (Math.abs(centre.x - at.x) + Math.abs(centre.y - at.y));
      return c;
    };

    /** A part's box at a spot lies inside the area. */
    const inside = (it: PlaceItem, at: Point, deg: number) => {
      const b = boxOf(it, at, deg);
      return b.x0 >= inner.x0 - 1e-6 && b.y0 >= inner.y0 - 1e-6 && b.x1 <= inner.x1 + 1e-6 && b.y1 <= inner.y1 + 1e-6;
    };
    const search = (it: PlaceItem): boolean => {
      // A channel's copy: where the part it copies went, moved by the pitch, if that spot is free.
      const model = it.follow && !it.edge ? placed[it.follow.ref] : undefined;
      if (model) {
        const at = { x: model.at.x + it.follow!.dx, y: model.at.y + it.follow!.dy };
        if (inside(it, at, model.rotate) && clear(shapes(it, at, model.rotate), gap)) {
          commit(it, at, model.rotate);
          return true;
        }
      }
      // A part that repeated channels copy: a spot that leaves its copies' spots free too, where there is one.
      const copies = (followers.get(it.reference) ?? []).filter((f) => !f.edge && !f.at && !placed[f.reference]);
      const room = (at: Point, deg: number) =>
        copies.every((f) => {
          const to = { x: at.x + f.follow!.dx, y: at.y + f.follow!.dy };
          return inside(f, to, deg) && clear(shapes(f, to, deg), gap);
        });
      let rotations = it.rotate !== undefined ? [((it.rotate % 360) + 360) % 360] : [0, 90, 180, 270];
      if (it.edge && it.rotate === undefined && it.pads.length) {
        // A row of pins lies along the edge, not across the board.
        const depth = rotations.map((deg) => {
          const b = boxOf(it, { x: 0, y: 0 }, deg);
          return it.edge === "left" || it.edge === "right" ? b.x1 - b.x0 : b.y1 - b.y0;
        });
        const least = Math.min(...depth);
        if (Math.max(...depth) > 1.5 * least) rotations = rotations.filter((_, i) => depth[i]! < least + 0.05);
        // The opening faces out, when the footprint says where it is. Else a connector's pads are behind its
        // mating face: of what is left, turn it so they point into the board.
        const inward = { left: { x: 1, y: 0 }, right: { x: -1, y: 0 }, top: { x: 0, y: 1 }, bottom: { x: 0, y: -1 } }[it.edge];
        const lean = rotations.map((deg) => {
          if (it.opening) {
            const o = footprintPoint(it.opening, { x: 0, y: 0 }, deg);
            return -(o.x * inward.x + o.y * inward.y);
          }
          const b = boxOf(it.body ? { ...it, extent: it.body } : it, { x: 0, y: 0 }, deg);
          const pads = it.pads.map((p) => footprintPoint(p, { x: 0, y: 0 }, deg));
          const c = { x: pads.reduce((s, p) => s + p.x, 0) / pads.length - (b.x0 + b.x1) / 2, y: pads.reduce((s, p) => s + p.y, 0) / pads.length - (b.y0 + b.y1) / 2 };
          return c.x * inward.x + c.y * inward.y;
        });
        const most = Math.max(...lean);
        if (most > 0.3) rotations = rotations.filter((_, i) => lean[i]! > most - 0.05);
      }
      let best: { at: Point; deg: number; c: number } | undefined;
      for (const strict of copies.length ? [true, false] : [false]) {
        if (best) break;
        for (const deg of rotations) {
          const b0 = boxOf(it, { x: 0, y: 0 }, deg); // the box around an anchor at the origin
          // Anchor ranges that keep the box inside the area.
          // An edge part only moves along its edge, so every 0.25 mm is tried there: on the coarser grid
          // it can miss the one gap beside the part it connects to.
          const along = it.edge ? 0.25 : step;
          let xs = range(inner.x0 - b0.x0, inner.x1 - b0.x1, along);
          let ys = range(inner.y0 - b0.y0, inner.y1 - b0.y1, along);
          // Over the edge by its overhang: the body (or the box) starts that far outside the margin. But no
          // further than keeps its pads the edge clearance inside the board (then on a 0.01 mm step, inwards).
          const over = it.edge && it.overhang ? it.overhang + margin : 0;
          if (over) {
            const h0 = it.hang ? turned(it.hang, { x: 0, y: 0 }, deg) : b0;
            const pb = it.padExtent ? turned(it.padExtent, { x: 0, y: 0 }, deg) : undefined;
            const ec = o.edgeClearance ?? 0;
            // The anchor asked for, the one that keeps the pads in, and the one with the body just inside.
            // On a left or top edge a larger anchor is further in (sign 1); on a right or bottom edge, a smaller one.
            const within = (asked: number, keep: number | undefined, none: number, sign: 1 | -1) => {
              if (keep === undefined || sign * (keep - asked) <= 0) return round(asked);
              const snapped = sign > 0 ? Math.ceil(round(keep) * 100) / 100 : Math.floor(round(keep) * 100) / 100;
              return sign > 0 ? Math.min(none, snapped) : Math.max(none, snapped);
            };
            if (it.edge === "left") xs = [within(inner.x0 - h0.x0 - over, pb && area.x + ec - pb.x0, inner.x0 - h0.x0, 1)];
            if (it.edge === "right") xs = [within(inner.x1 - h0.x1 + over, pb && area.x + area.w - ec - pb.x1, inner.x1 - h0.x1, -1)];
            if (it.edge === "top") ys = [within(inner.y0 - h0.y0 - over, pb && area.y + ec - pb.y0, inner.y0 - h0.y0, 1)];
            if (it.edge === "bottom") ys = [within(inner.y1 - h0.y1 + over, pb && area.y + area.h - ec - pb.y1, inner.y1 - h0.y1, -1)];
          }
          if (it.edge === "left") xs = xs.slice(0, 1);
          if (it.edge === "right") xs = xs.slice(-1);
          if (it.edge === "top") ys = ys.slice(0, 1);
          if (it.edge === "bottom") ys = ys.slice(-1);
          for (const x of xs)
            for (const y of ys) {
              const at = { x, y };
              if (!clear(shapes(it, at, deg), it.edge ? tight : gap)) continue;
              const c = cost(it, at, deg);
              if (best && c >= best.c - 1e-9) continue;
              if (strict && !room(at, deg)) continue;
              best = { at, deg, c };
            }
        }
      }
      if (!best) return false;
      commit(it, best.at, best.deg);
      return true;
    };

    const todo = new Set(items);
    for (const it of items) {
      if (!it.at) continue;
      commit(it, it.at, it.rotate ?? 0);
      todo.delete(it);
    }
    for (const it of edgeOrder) {
      if (!search(it)) unplaced.push(it.reference);
      todo.delete(it);
    }
    // The first edge part was placed knowing nothing of the others, so it went to the middle of its
    // edge. Now that they are all down, each is placed again next to the pins it connects to: a
    // connector turned round (its pin order reversed) pulls its neighbours to the new side.
    const settle = (parts: PlaceItem[], rounds: number) => {
      for (let pass = 0; pass < rounds; pass++) {
        let moved = false;
        for (const it of parts) {
          const was = placed[it.reference];
          if (!was) continue;
          lift(it);
          if (!search(it)) commit(it, was.at, was.rotate);
          const now = placed[it.reference]!;
          if (now.at.x !== was.at.x || now.at.y !== was.at.y || now.rotate !== was.rotate) moved = true;
        }
        if (!moved) break;
      }
    };
    settle(edgeOrder, 3);
    while (todo.size) {
      let next: PlaceItem | undefined;
      let score = -1;
      // A part that is to sit beside another, or to copy where another went, waits for it.
      const waitsFor = (ref: string | undefined) => !!ref && !placed[ref] && [...todo].some((t) => t.reference === ref);
      const waiting = (it: PlaceItem) => waitsFor(nearRef(it)) || waitsFor(it.follow?.ref);
      const ready = [...todo].filter((it) => !waiting(it));
      for (const it of ready.length ? ready : todo) {
        // How strongly it is tied to what is placed; before anything is placed, its pad count.
        let s = 0;
        for (const p of it.pads) if (netPads.get(p.net)?.length) s += weight(p.net);
        s = s * 1000 + it.pads.length + area2(it) * 1e-3;
        // A part asked to sit beside one that is down goes next, while there is still room there.
        if (it.near && placed[nearRef(it)!]) s += 1e9;
        // A copy whose model is down goes first, while its spot is still free.
        if (it.follow && placed[it.follow.ref]) s += 2e9;
        if (s > score) {
          score = s;
          next = it;
        }
      }
      if (!search(next!)) unplaced.push(next!.reference);
      todo.delete(next!);
    }
    return { placed, unplaced };
  };

  // Edge parts go largest first. If something then finds no room, try the other orders (a few parts at most).
  const edges = items.filter((i) => i.edge && !i.at).sort((x, y) => area2(y) - area2(x));
  let best = attempt(edges);
  if (best.unplaced.length && edges.length > 1 && edges.length <= 4) {
    for (const order of permutations(edges).slice(1)) {
      const r = attempt(order);
      if (r.unplaced.length < best.unplaced.length) best = r;
      if (!best.unplaced.length) break;
    }
  }
  return best;
}

/**
 * Parts in signal chains (spec.chains), ready for placeParts: each part after the first sits beside
 * the pad of the part before it that is on the net they share (their signal net: of the nets they
 * share, the one fewest pads are on, a weak net last), and keeps its signal pads on the chain's line.
 * A chain whose last part is fixed or on an edge and whose first part is neither runs from the last.
 */
export function chainItems(items: PlaceItem[], chains: string[][], weakNets: string[] = []): PlaceItem[] {
  const weak = new Set(weakNets);
  const byRef = new Map(items.map((it) => [it.reference, it]));
  const size = new Map<string, number>();
  for (const it of items) for (const p of it.pads) if (p.net) size.set(p.net, (size.get(p.net) ?? 0) + 1);
  const shared = (a: PlaceItem, b: PlaceItem) => {
    const theirs = new Set(b.pads.map((p) => p.net));
    const nets = [...new Set(a.pads.map((p) => p.net))].filter((n) => n && theirs.has(n));
    nets.sort((x, y) => Number(weak.has(x)) - Number(weak.has(y)) || size.get(x)! - size.get(y)! || x.localeCompare(y));
    return nets[0];
  };
  const out = new Map<string, PlaceItem>();
  for (const chain of chains) {
    // Parts already on the board are not placed: the chain joins up across them.
    let refs = chain.filter((r) => byRef.has(r));
    if (refs.length < 2) continue;
    const anchored = (r: string) => !!(byRef.get(r)!.at || byRef.get(r)!.edge);
    if (!anchored(refs[0]!) && anchored(refs[refs.length - 1]!)) refs = [...refs].reverse();
    refs.forEach((ref, k) => {
      const it = byRef.get(ref)!;
      const prev = k > 0 ? byRef.get(refs[k - 1]!)! : undefined;
      const next = k < refs.length - 1 ? byRef.get(refs[k + 1]!)! : undefined;
      const inNet = prev && shared(prev, it);
      const outNet = next && shared(it, next);
      const item: PlaceItem = { ...it, chain: { start: refs[0]!, end: refs[refs.length - 1]!, after: prev?.reference, in: inNet, out: outNet } };
      if (prev && !it.at && it.near === undefined) {
        const pad = inNet ? prev.pads.find((p) => p.net === inNet && p.number !== undefined) : undefined;
        item.near = pad ? `${prev.reference}:${pad.number}` : prev.reference;
      }
      out.set(ref, item);
    });
  }
  return items.map((it) => out.get(it.reference) ?? it);
}

function permutations<T>(a: T[]): T[][] {
  if (a.length <= 1) return [a];
  return a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((r) => [x, ...r]));
}

/** Values from `from` to `to` in steps, on the 0.25 mm grid; empty when the range is. */
function range(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  const a = Math.ceil(from * 4 - 1e-6) / 4, b = Math.floor(to * 4 + 1e-6) / 4;
  for (let v = a; v <= b + 1e-9; v += step) out.push(round(v));
  // Always offer the far end, so a part can sit against the opposite edge.
  if (out.length && b - out[out.length - 1]! > 1e-6) out.push(round(b));
  return out;
}
