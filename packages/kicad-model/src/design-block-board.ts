/**
 * The PCB half of a design block: `generateBlockBoard` builds the block's
 * .kicad_pcb from its spec and its (generated) schematic.
 *
 * Pad nets come from the schematic's own netlist, so they carry KiCad's names
 * for every net, including `unconnected-(U1-IO3-Pad15)` for pins left open,
 * and each footprint is linked to its schematic symbol, which is what makes
 * "Update PCB from schematic" and KiCad's parity check agree. Footprints are
 * placed from the spec's layout and tracks and vias are routed between pads
 * by name ("C1.1"), so a route stays attached when a footprint moves.
 */
import { arg, findChild, findChildren, format, headOf, insertAt, isList, parse, serialize, setArg, str, type List } from "@crossprobe/kicad-sexpr";
import { footprintBoxNoText } from "./arrange.js";
import { autorouteAll, bgaGrid, connectionsOutsideBgas, fanoutBga, fanoutPours, stitchToPours, unusedFanout, type MultiLayerRoute } from "./autoroute.js";
import { parseBoard } from "./board.js";
import { addTrack, addVia, addZone, boardRoot, deleteBoardItem, findBoardItem, flipFootprint, moveBoardItem, newBoardUuid, rotateBoardItem, rotatePoint, setCopperLayerCount, setFootprintField, setPadNet, setZoneFills } from "./board-edit.js";
import { footprintPath, placeFootprint } from "./board-update.js";
import { findUnconnected } from "./copper.js";
import { buildNetlist } from "./connectivity.js";
import { stableUuids, type BlockNetClass, type BlockSpec, type BoardPoint, type InsertedBlock } from "./design-block.js";
import { netClassOf, projectDesignRules } from "./drc.js";
import { newProject } from "./new-project.js";
import { loadSchematic } from "./project.js";
import { fillZones, fracture } from "./zone-fill.js";

export type FootprintText = (libId: string) => string;

const SIDE = { track: 0.2, via: 0.6, drill: 0.3 };
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** The block schematic's nets: "REF.pin" → net, the spec's net names → the schematic's, and the symbols by reference. */
function blockNets(spec: BlockSpec, schematicText: string) {
  const file = "block.kicad_sch";
  const schematic = loadSchematic(file, (f) => (f === file ? schematicText : ""));
  const netlist = buildNetlist(schematic);

  // "REF.pin" → the net's name in the schematic, and symbol links.
  const padNet = new Map<string, string>();
  for (const net of netlist.nets) for (const n of net.nodes) padNet.set(`${n.reference}.${n.pin}`, net.name);
  const symbols = new Map(schematic.placements.map((p) => [p.reference, p]));

  // The spec's net names → the schematic's (a label "EN" is "/EN" on the root sheet): via any pin on the net.
  const boardNet = new Map<string, string>();
  for (const part of spec.parts) {
    for (const [key, net] of Object.entries(part.pins)) {
      if (boardNet.has(net)) continue;
      const pin = [...padNet.keys()].find((k) => k.startsWith(`${part.ref}.`) && k.slice(part.ref.length + 1) === key);
      if (pin) boardNet.set(net, padNet.get(pin)!);
    }
  }
  return { padNet, boardNet, symbols };
}

/** Whether a net name matches one of KiCad's net class patterns (wildcards * and ?). */
const match = (pattern: string, name: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(name);

/**
 * The project file a block's board is checked with: its layout's net classes (each net assigned by
 * its name on the board) and design-rule minimums. `{}` when the layout sets neither.
 */
export function blockProjectText(spec: BlockSpec, schematicText: string): string {
  const layout = spec.layout;
  if (!layout?.netClasses?.length && !layout?.boardRules) return "{}\n";
  const { padNet, boardNet } = blockNets(spec, schematicText);
  // Each board net with the names a pattern may give it: the spec's, and the board's (pins left open are "unconnected-(U1-…)").
  const names = new Map<string, string[]>();
  for (const name of new Set(padNet.values())) names.set(name, [name, name.replace(/^\//, "")]);
  for (const [net, name] of boardNet) names.get(name)?.push(net);
  const assignments: Record<string, string[]> = {};
  for (const cls of layout.netClasses ?? []) {
    for (const [name, aka] of [...names].sort(([a], [b]) => a.localeCompare(b))) if (!assignments[name] && cls.nets.some((p) => aka.some((n) => match(p, n)))) assignments[name] = [cls.name];
  }
  const pro = {
    board: { design_settings: { rules: layout.boardRules ?? {} } },
    net_settings: {
      classes: [
        { name: "Default", clearance: 0.2, track_width: 0.25, via_diameter: 0.8, via_drill: 0.4, priority: 2147483647 },
        ...(layout.netClasses ?? []).map((c, i) => ({ name: c.name, clearance: c.clearance, track_width: c.trackWidth, via_diameter: c.viaDiameter, via_drill: c.viaDrill, priority: i })),
      ],
      netclass_assignments: assignments,
    },
  };
  return JSON.stringify(pro, null, 2) + "\n";
}

/** Generate the block's board file text. `footprints` returns a .kicad_mod's text by "Library:Name". */
export function generateBlockBoard(spec: BlockSpec, schematicText: string, footprints: FootprintText): string {
  const layout = spec.layout;
  if (!layout) throw new Error(`${spec.id} has no layout`);
  const { padNet, boardNet, symbols } = blockNets(spec, schematicText);
  const proText = blockProjectText(spec, schematicText);
  const rules = projectDesignRules(proText);

  // Start from KiCad's empty board, titled for the block.
  // No date: the file is generated, and must come out the same whichever day it is built.
  const base = newProject(spec.title, { title: spec.title, date: "" });
  const doc = parse(base.files[base.project.replace(/\.kicad_pro$/, ".kicad_pcb")]!, { recover: true });
  const root = boardRoot(doc);
  if (layout.layers && layout.layers !== 2) {
    const err = setCopperLayerCount(root, layout.layers);
    if (err) throw new Error(`layout: ${err}`);
  }

  const placed = new Map<string, { node: List; at: { x: number; y: number }; angle: number }>();
  for (const part of spec.parts) {
    const place = layout.parts[part.ref];
    // A part of several units is one footprint: placed for its first unit's entry, with every unit's pads.
    if (!place || placed.has(part.ref)) continue;
    if (!part.footprint) throw new Error(`${part.ref} is placed but has no footprint`);
    const symbol = symbols.get(part.ref);
    if (!symbol) throw new Error(`${part.ref} is not in the schematic`);
    const pads: Record<string, string> = {};
    for (const [k, v] of padNet) if (k.startsWith(`${part.ref}.`)) pads[k.slice(part.ref.length + 1)] = v;
    const id = placeFootprint(root, footprints(part.footprint), {
      at: { x: place.at[0], y: place.at[1] },
      reference: part.ref,
      value: part.value,
      libId: part.footprint,
      path: footprintPath(symbol.sheet.path, symbol.symbol.uuid),
      // KiCad's parity check compares these two with the symbol's.
      fields: Object.fromEntries(Object.entries(symbol.symbol.properties).filter(([k, v]) => !["Reference", "Value", "Footprint"].includes(k) && !k.startsWith("ki_") && v !== "~" && v !== "")),
      pads,
    });
    const node = findBoardItem(root, id)!;
    if (place.rotate) rotateBoardItem(node, place.rotate);
    if (place.side === "back") flipFootprint(node);
    if (spec.layout?.fabReferences) {
      // Dense placements: reference designators go on the fab layer so they do not collide on the silkscreen.
      const ref = findChildren(node, "property").find((q) => arg(q, 0) === "Reference");
      const layer = ref && findChild(ref, "layer");
      if (layer) setArg(layer, 0, str(place.side === "back" ? "B.Fab" : "F.Fab"));
    }
    if (part.dnp) {
      const attr = findChild(node, "attr");
      if (attr && !attr.children.some((c) => (c as { raw?: string }).raw === "dnp")) attr.children.push({ type: "atom", kind: "symbol", raw: "dnp" } as never), attr.trivia.push(" ");
    }
    placed.set(part.ref, { node, at: { x: place.at[0], y: place.at[1] }, angle: place.rotate ?? 0 });
  }

  /** A pad's centre on the board, or a literal point. */
  const flipped = Object.values(layout.parts).some((q) => q.side === "back") ? parseBoard(serialize(doc)) : undefined;
  const where = (p: BoardPoint): { x: number; y: number } => {
    if (typeof p !== "string") return { x: p[0], y: p[1] };
    const [ref, padNo] = p.split(".") as [string, string];
    const fp = placed.get(ref);
    if (!fp) throw new Error(`layout: ${p} is not a placed part`);
    if (flipped) {
      // Positions as the board model reads them, flipped footprints included.
      const pad = flipped.footprints.find((f) => f.reference === ref)?.pads.find((q) => q.number === padNo);
      if (!pad) throw new Error(`layout: ${p} has no such pad`);
      return pad.at;
    }
    const pad = findChildren(fp.node, "pad").find((q) => String(arg(q, 0)) === padNo);
    const at = pad && findChild(pad, "at");
    if (!at) throw new Error(`layout: ${p} has no such pad`);
    // Pad positions are stored in the footprint's own frame; rotate them with the footprint.
    return rotatePoint({ x: fp.at.x + Number(arg(at, 0)), y: fp.at.y + Number(arg(at, 1)) }, fp.at, fp.angle);
  };
  const netName = (n: string): string => {
    const name = boardNet.get(n);
    if (!name) throw new Error(`layout: net "${n}" is not in the schematic`);
    return name;
  };

  for (const t of layout.tracks ?? []) {
    const pts = t.path.map(where);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      if (a.x === b.x && a.y === b.y) continue;
      addTrack(root, { start: a, end: b, width: t.width || SIDE.track, layer: t.layer ?? "F.Cu", net: netName(t.net) });
    }
  }
  for (const v of layout.vias ?? []) addVia(root, { at: where(v.at), size: v.size ?? SIDE.via, drill: v.drill ?? SIDE.drill, layers: ["F.Cu", "B.Cu"], net: netName(v.net) });
  for (const z of layout.zones ?? [])
    addZone(root, { net: netName(z.net), layers: [z.layer], outline: z.outline.map(([x, y]) => ({ x, y })), priority: z.priority, clearance: z.clearance, minThickness: z.minThickness, thermalGap: z.thermalGap, thermalWidth: z.thermalWidth });

  /** Fill the zones (stitching to a pour looks for its fill). */
  const refill = () => {
    const byZone = new Map<string, Array<{ layer: string; polygons: Array<Array<{ x: number; y: number }>> }>>();
    for (const f of fillZones(parseBoard(serialize(doc)), rules)) (byZone.get(f.zone.uuid) ?? byZone.set(f.zone.uuid, []).get(f.zone.uuid)!).push({ layer: f.layer, polygons: fracture(f.paths) });
    for (const [uuid, fills] of byZone) {
      const node = findBoardItem(root, uuid);
      if (node) setZoneFills(node, fills);
    }
  };

  if (layout.fanout?.length) {
    // What Route all does with a BGA on the board: the fan-out, the pours' pads to their planes, the
    // rest routed, then stitching. Nets with one pad in the block keep their escapes (that is the
    // breakout); nothing of the fan-out is taken up.
    // The router works inside a board outline, which a block has none of: a temporary one round
    // everything, 3 mm out, while it routes.
    const all = parseBoard(serialize(doc));
    const pts = [...all.footprints.flatMap((f) => f.pads.map((q) => q.at)), ...all.zones.flatMap((z) => z.outline)];
    const [x0, y0, x1, y1] = [Math.min(...pts.map((q) => q.x)) - 3, Math.min(...pts.map((q) => q.y)) - 3, Math.max(...pts.map((q) => q.x)) + 3, Math.max(...pts.map((q) => q.y)) + 3];
    const edge = parse(`(gr_rect (start ${r3(x0)} ${r3(y0)}) (end ${r3(x1)} ${r3(y1)}) (stroke (width 0.05) (type solid)) (fill no) (layer "Edge.Cuts") (uuid "${newBoardUuid()}"))`).children[0] as List;
    root.children.push(edge);
    const board = () => parseBoard(serialize(doc));
    const span: [string, string] = ["F.Cu", "B.Cu"];
    const lay = (net: string, r: MultiLayerRoute) => {
      const cls = netClassOf(rules, net);
      for (const run of r.runs) for (let k = 1; k < run.points.length; k++) addTrack(root, { start: run.points[k - 1]!, end: run.points[k]!, width: run.width ?? cls.trackWidth, layer: run.layer, net });
      for (const v of r.vias) addVia(root, { at: v, size: r.via?.size ?? cls.viaDiameter, drill: r.via?.drill ?? cls.viaDrill, layers: span, net });
    };
    const fan = fanoutBga(board(), rules, layout.fanout, { alone: true });
    if (fan.skipped.length) throw new Error(`layout: fan-out left ${fan.skipped.map((k) => `${k.reference}.${k.pad} (${k.why})`).join(", ")}`);
    for (const f of fan.fanouts) lay(f.net, f.route);
    const poured = [...new Set((layout.zones ?? []).map((z) => netName(z.net)))];
    for (const net of poured) for (const r of fanoutPours(board(), rules, net)) lay(net, r);
    const b = board();
    // Nets with the most pads first (a supply routed like a signal goes round the field: it needs the room).
    const pads = new Map<string, number>();
    for (const fp of b.footprints) for (const q of fp.pads) if (q.net) pads.set(q.net, (pads.get(q.net) ?? 0) + 1);
    const todo = findUnconnected(b)
      .filter((u) => !poured.includes(u.net))
      .map((u) => ({ from: u.a.at, to: u.b.at, net: u.net }))
      .sort((p, q) => (pads.get(q.net) ?? 0) - (pads.get(p.net) ?? 0));
    autorouteAll(b, rules, todo).forEach((r, i) => r && lay(todo[i]!.net, r));
    // What is left often joins balls inside a ball field: route it again from outside the fields.
    const again = board();
    const retry = connectionsOutsideBgas(again, (net) => poured.includes(net));
    if (retry.length) autorouteAll(again, rules, retry).forEach((r, i) => r && lay(retry[i]!.net, r));
    refill();
    for (const net of poured) for (const r of stitchToPours(board(), rules, net)) lay(net, r);
    // The fan-out the routes didn't need, on nets with more than one pad here (a lone pad's escape stays).
    const done = board();
    const netOf = new Map<string, string>([...done.tracks, ...done.vias].map((t) => [t.uuid, t.net]));
    for (const u of unusedFanout(done, layout.fanout)) if ((pads.get(netOf.get(u) ?? "") ?? 0) > 1) deleteBoardItem(root, u);
    root.children.splice(root.children.indexOf(edge), 1);
  }
  if (layout.zones?.length) refill();
  // Stable ids for everything except the symbol links, which must stay equal to the schematic's.
  const links: string[] = [];
  const masked = serialize(doc).replace(/\(path "([^"]*)"\)/g, (_m, p: string) => `(path "@@${links.push(p) - 1}@@")`);
  return stableUuids(masked, `${spec.id}:pcb`).replace(/@@(\d+)@@/g, (_m, i: string) => links[Number(i)]!);
}

/** Top-left corner of a block board's copper and footprints, for placing it. */
function blockCorner(root: List): { x: number; y: number } {
  let x = Infinity;
  let y = Infinity;
  for (const item of root.children) {
    if (!isList(item)) continue;
    const head = headOf(item);
    const pts: Array<[number, number]> = [];
    if (head === "footprint" || head === "via") {
      const at = findChild(item, "at");
      if (at) pts.push([Number(arg(at, 0)), Number(arg(at, 1))]);
    } else if (head === "segment") {
      for (const k of ["start", "end"]) {
        const n = findChild(item, k);
        if (n) pts.push([Number(arg(n, 0)), Number(arg(n, 1))]);
      }
    }
    for (const [px, py] of pts) {
      x = Math.min(x, px);
      y = Math.min(y, py);
    }
  }
  return { x, y };
}

/** Every (x, y) a board item carries in its own start/end/center/at/xy children (footprint pads are not looked at). */
function points(node: List, out: Array<[number, number]> = []): Array<[number, number]> {
  const head = headOf(node);
  if (["start", "end", "center", "xy"].includes(head ?? "") || (head === "at" && node.children.length >= 3)) {
    out.push([Number(arg(node, 0)), Number(arg(node, 1))]);
    return out;
  }
  if (head === "pad" || head === "property" || head === "fp_text" || head === "model") return out;
  for (const c of node.children) if (isList(c)) points(c, out);
  return out;
}

/** A free spot on a board: right of everything on it, top-aligned with it; (20, 20) when it is empty. */
export function findFreeBoardSpot(root: List, gap = 15): { x: number; y: number } {
  let maxX = -Infinity;
  let minY = Infinity;
  for (const item of root.children) {
    if (!isList(item) || !["footprint", "segment", "arc", "via", "zone", "gr_line", "gr_rect", "gr_poly", "gr_circle", "gr_arc"].includes(headOf(item) ?? "")) continue;
    const pts = headOf(item) === "footprint" ? [[Number(arg(findChild(item, "at"), 0)), Number(arg(findChild(item, "at"), 1))] as [number, number]] : points(item);
    for (const [x, y] of pts) {
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
    }
  }
  return maxX === -Infinity ? { x: 20, y: 20 } : { x: Math.round(maxX + gap), y: Math.round(minY) };
}

export interface InsertBoardOptions {
  /** Where the block's top-left corner goes; default: free space to the right of the board's content. */
  at?: { x: number; y: number };
  /** From insertBlock: which block symbol became which new symbol, so each footprint links to its new symbol. */
  symbols: InsertedBlock["symbols"];
  /** The sheet instance path the block's symbols went into. */
  sheetPath: string;
  /** The reference a block footprint gets (after annotation). Default: its own. */
  reference?: (blockReference: string) => string;
  /** The net a pad is on in the target schematic, by (new) reference and pad. Default: keep the block's net names. */
  netOf?: (reference: string, pad: string) => string | undefined;
}

/** What insertBlockBoard put on the board. */
export interface InsertedBoard {
  /** The new footprints' UUIDs. */
  footprints: string[];
  /** Each of the block board's nets, by its name in the block, and the target's net it became. */
  nets: Map<string, string>;
  /** The copper layer count the board was raised to, when the block needed more layers than it had. */
  layers?: number;
}

/** A board's copper layer count, from its layer table. */
const copperCount = (root: List) => findChild(root, "layers")?.children.filter((c) => isList(c) && /\.Cu$/.test(String(arg(c, 0) ?? ""))).length ?? 2;

/**
 * Copy a block's board into `target`: footprints linked to the symbols just inserted, and tracks, vias
 * and zones (its planes) on the nets the target schematic now has. A board with fewer copper layers than
 * the block gets the block's count, so its inner planes and vias have somewhere to be; never fewer.
 */
export function insertBlockBoard(target: List, blockPcb: string, o: InsertBoardOptions): InsertedBoard {
  const src = boardRoot(parse(blockPcb, { recover: true }));
  const need = copperCount(src);
  let layers: number | undefined;
  if (need > copperCount(target)) {
    const err = setCopperLayerCount(target, need);
    if (err) throw new Error(err);
    layers = need;
  }
  const corner = blockCorner(src);
  const at = o.at ?? findFreeBoardSpot(target);
  const dx = at.x - corner.x;
  const dy = at.y - corner.y;
  const newSymbol = new Map(o.symbols.map((s) => [s.blockUuid, s.uuid]));

  // The block's net names → the target's, learned from the pads.
  const rename = new Map<string, string>();
  const ref = (fp: List) => String(arg(findChildren(fp, "property").find((p) => arg(p, 0) === "Reference"), 1) ?? "");
  for (const fp of findChildren(src, "footprint")) {
    const newRef = o.reference?.(ref(fp)) ?? ref(fp);
    for (const pad of findChildren(fp, "pad")) {
      const old = findChild(pad, "net");
      const to = old && o.netOf?.(newRef, String(arg(pad, 0)));
      if (old && to !== undefined && to !== "") rename.set(String(arg(old, 0)), to);
    }
  }
  const net = (name: string) => rename.get(name) ?? name;

  const ids: string[] = [];
  for (const fp of findChildren(src, "footprint")) {
    const copy = parse(serialize(fp), { recover: true }).children.find((c): c is List => isList(c) && headOf(c) === "footprint")!;
    for (const c of copy.children) if (isList(c)) renewIds(c);
    const uuidNode = findChild(copy, "uuid");
    const id = newBoardUuid();
    if (uuidNode) setArg(uuidNode, 0, str(id));
    moveBoardItem(copy, dx, dy);
    const newRef = o.reference?.(ref(fp)) ?? ref(fp);
    if (newRef !== ref(fp)) setFootprintField(copy, "Reference", newRef);
    // Link to the new symbol: the old path ends with the block symbol's UUID.
    const path = findChild(copy, "path");
    const oldSymbol = path ? String(arg(path, 0)).split("/").pop()! : "";
    const fresh = newSymbol.get(oldSymbol);
    if (path && fresh) setArg(path, 0, str(footprintPath(o.sheetPath, fresh)));
    insertAt(target, target.children.length, format(copy, "\t"), "");
    const node = findBoardItem(target, id)!;
    for (const pad of findChildren(fp, "pad")) {
      const old = findChild(pad, "net");
      if (old) setPadNet(target, node, String(arg(pad, 0)), net(String(arg(old, 0))));
    }
    ids.push(id);
  }
  for (const seg of findChildren(src, "segment")) {
    const pt = (k: string) => ({ x: Number(arg(findChild(seg, k), 0)) + dx, y: Number(arg(findChild(seg, k), 1)) + dy });
    addTrack(target, { start: pt("start"), end: pt("end"), width: Number(arg(findChild(seg, "width"), 0)), layer: String(arg(findChild(seg, "layer"), 0)), net: net(String(arg(findChild(seg, "net"), 0) ?? "")) });
  }
  for (const via of findChildren(src, "via")) {
    const l = findChild(via, "layers");
    addVia(target, {
      at: { x: Number(arg(findChild(via, "at"), 0)) + dx, y: Number(arg(findChild(via, "at"), 1)) + dy },
      size: Number(arg(findChild(via, "size"), 0)),
      drill: Number(arg(findChild(via, "drill"), 0)),
      layers: [String(arg(l, 0)), String(arg(l, 1))],
      net: net(String(arg(findChild(via, "net"), 0) ?? "")),
    });
  }
  // Its zones (the planes under a BGA), fills and all: moved like the rest, on the target's nets.
  for (const zone of findChildren(src, "zone")) {
    const copy = parse(serialize(zone), { recover: true }).children.find((c): c is List => isList(c) && headOf(c) === "zone")!;
    renewIds(copy);
    moveBoardItem(copy, dx, dy);
    for (const k of ["net", "net_name"]) {
      const n = findChild(copy, k);
      const name = n && arg(n, 0);
      if (n && typeof name === "string" && name !== "" && Number.isNaN(Number(name))) setArg(n, 0, str(net(name)));
    }
    insertAt(target, target.children.length, format(copy, "\t"), "");
  }
  const nets = new Map<string, string>();
  for (const name of blockNetNames(src)) nets.set(name, net(name));
  return { footprints: ids, nets, layers };
}

/** Every net name a block board uses: on its pads, tracks, vias and zones. */
function blockNetNames(src: List): Set<string> {
  const out = new Set<string>();
  const add = (n: List | undefined) => {
    const name = n && arg(n, 0);
    if (typeof name === "string" && name !== "" && Number.isNaN(Number(name))) out.add(name);
  };
  for (const fp of findChildren(src, "footprint")) for (const pad of findChildren(fp, "pad")) add(findChild(pad, "net"));
  for (const k of ["segment", "arc", "via", "zone"]) for (const item of findChildren(src, k)) add(findChild(item, "net"));
  return out;
}

/**
 * A block's net classes for the board it went into: each class with the target's names of the block nets
 * it matches (its patterns are the spec's net names, so a board name "/PA0" is tried as "PA0" too; a net
 * goes to the first class that matches it, as when the block is checked).
 */
export function insertedNetClasses(classes: BlockNetClass[], nets: Map<string, string>): Array<{ name: string; fields: Record<string, number>; nets: string[] }> {
  const taken = new Set<string>();
  return classes
    .map((c) => {
      const mine: string[] = [];
      for (const [name, to] of [...nets].sort(([a], [b]) => a.localeCompare(b))) {
        if (taken.has(name) || !c.nets.some((p) => match(p, name) || match(p, name.replace(/^\//, "")))) continue;
        taken.add(name);
        mine.push(to);
      }
      return { name: c.name, fields: { clearance: c.clearance, track_width: c.trackWidth, via_diameter: c.viaDiameter, via_drill: c.viaDrill }, nets: [...new Set(mine)] };
    })
    .filter((c) => c.nets.length);
}

/**
 * A rule area for a BGA block's fan-out, and the custom rule that holds the block's minimums inside
 * it: what KiCad users do round a BGA. The block's own nets get its net classes, but a net the board
 * already has (GND, +3V3) keeps the board's class, coarser than the fan-out is drawn at. The area is
 * the box round the block's footprints, on every copper layer, named after the BGA ("U5 fan-out").
 * Undefined when the block has no BGA or no net classes.
 */
export function blockRuleArea(boardText: string, footprints: string[] /* uuids, as insertBlockBoard gives them */, classes: BlockNetClass[]): { name: string; layers: string[]; outline: Array<{ x: number; y: number }>; rule: string } | undefined {
  if (!classes.length) return undefined;
  const board = parseBoard(boardText);
  const mine = board.footprints.filter((f) => footprints.includes(f.uuid));
  const bga = mine.find((f) => bgaGrid(f));
  if (!bga) return undefined;
  const boxes = mine.map(footprintBoxNoText);
  const x0 = Math.min(...boxes.map((b) => b.x0)), y0 = Math.min(...boxes.map((b) => b.y0));
  const x1 = Math.max(...boxes.map((b) => b.x1)), y1 = Math.max(...boxes.map((b) => b.y1));
  const name = `${bga.reference} fan-out`;
  const min = (k: "clearance" | "trackWidth" | "viaDiameter" | "viaDrill") => Math.min(...classes.map((c) => c[k]));
  const rule = [
    `(rule "${name}"`,
    `  (condition "A.intersectsArea('${name}')")`,
    `  (constraint clearance (min ${min("clearance")}mm))`,
    `  (constraint track_width (min ${min("trackWidth")}mm))`,
    `  (constraint via_diameter (min ${min("viaDiameter")}mm))`,
    `  (constraint hole_size (min ${min("viaDrill")}mm)))`,
  ].join("\n");
  return { name, layers: board.copperLayers, outline: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }], rule };
}

/** A project's custom rules (.kicad_dru text, or none yet) with `rule` added; unchanged if it has a rule of that name. */
export function withDruRule(text: string | undefined, name: string, rule: string): string {
  const doc = text?.trim() ? text.trimEnd() + "\n" : "(version 1)\n";
  if (doc.includes(`(rule "${name}"`)) return doc;
  return `${doc}\n${rule}\n`;
}

function renewIds(n: List): void {
  for (const c of n.children) {
    if (!isList(c)) continue;
    if (headOf(c) === "uuid" || headOf(c) === "tstamp") setArg(c, 0, str(newBoardUuid()));
    else renewIds(c);
  }
}
