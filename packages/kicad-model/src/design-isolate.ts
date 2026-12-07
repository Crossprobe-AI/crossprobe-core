/**
 * Isolated groups (spec.groups[].isolate): a group of parts (a temperature or humidity sensor and its
 * decoupling) on a tongue of board in a corner, cut free of the rest by a slot with one bridge, so that
 * the heat of the rest of the board (a regulator, a microcontroller, a radio) does not reach it and its
 * tracks cross by the bridge.
 *
 * The tongue is the smallest corner rectangle on the group's edge that the placer can fit the group's
 * parts into. Its inner sides get an L-shaped slot that runs from the board's edge to the board's edge,
 * so the tongue hangs on the bridge alone: a gap in the slot along the edge-parallel side, at the corner
 * of the L, `bridge` mm wide. The group's parts get fixed positions on the tongue; the build keeps the
 * other parts off it.
 */
import { parseBoard } from "./board.js";
import { footprintExtent } from "./board-update.js";
import { courtyardBoxes, placeParts, type DesignSpec, type PlaceItem } from "./design-spec.js";
import type { RectCutout } from "./zone-fill.js";

export type IsolateEdge = "left" | "right" | "top" | "bottom";

/** A group's isolation (spec.groups[].isolate). */
export interface DesignIsolate {
  /** The board edge the tongue is on. */
  edge: IsolateEdge;
  /** Which end of that edge: the start (left or top, default) or the end (right or bottom). */
  align?: "start" | "end";
  /** The bridge's width, mm: by default room for the nets that cross it, 3 mm at least. */
  bridge?: number;
  /** The slot's width, mm (default 1). */
  slot?: number;
}

/** What `isolateGroups` made of a group: board coordinates, mm from the board's top-left corner. */
export interface IsolatedGroup {
  group: string;
  edge: IsolateEdge;
  /** The tongue the group's parts are on. */
  tongue: { x: number; y: number; width: number; height: number };
  /** The bridge, the one way across the slot. */
  bridge: { x: number; y: number; width: number; height: number };
  /** The slot, as the board's cut-outs. */
  slots: RectCutout[];
  /** Nets that cross the bridge. */
  nets: string[];
}

/** The slot's width, and the room kept between the group's parts and the tongue's edges, mm. */
const SLOT = 1;
const MARGIN = 0.75;

/**
 * The spec with each isolated group on its tongue: the slots added to the board's cut-outs, the
 * group's parts fixed in place. `footprint` gives a library footprint's text. Problems: a footprint not
 * found, or a group the board has no room for.
 */
export function isolateGroups(spec: DesignSpec, footprint: (id: string) => string | undefined): { spec: DesignSpec; isolated: IsolatedGroup[]; problems: string[] } {
  const groups = Object.entries(spec.groups ?? {}).filter(([, g]) => g?.isolate);
  if (!groups.length) return { spec, isolated: [], problems: [] };
  const problems: string[] = [];
  const isolated: IsolatedGroup[] = [];
  const b = spec.board;
  const W = b.width, H = b.height;
  const pourNet = b.pour === null ? undefined : (b.pour ?? (spec.parts.some((p) => Object.values(p.pins ?? {}).includes("GND")) ? "GND" : undefined));
  let parts = spec.parts;
  let cutouts = [...(b.cutouts ?? [])];
  for (const [name, g] of groups) {
    const iso = g.isolate!;
    const mine = parts.filter((p) => p.group === name);
    const items: PlaceItem[] = [];
    for (const p of mine) {
      const text = p.footprint ? footprint(p.footprint) : undefined;
      if (!text) {
        problems.push(`"groups.${name}.isolate": no footprint ${JSON.stringify(p.footprint)} for ${p.ref}`);
        continue;
      }
      const fp = parseBoard(`(kicad_pcb (version 20260206)\n${text}\n)`).footprints[0]!;
      items.push({
        reference: p.ref,
        extent: footprintExtent(text),
        courtyard: courtyardBoxes(fp),
        pads: fp.pads.filter((q) => p.pins?.[q.number]).map((q) => ({ x: q.at.x, y: q.at.y, net: p.pins[q.number]!, number: q.number, r: Math.hypot(q.size.x, q.size.y) / 2 })),
      });
    }
    if (items.length !== mine.length) continue;
    // The nets that cross: the group's nets that other parts are on too (the pour's net joins by the pour).
    const outside = new Set(parts.filter((p) => p.group !== name).flatMap((p) => Object.values(p.pins ?? {})));
    const nets = [...new Set(mine.flatMap((p) => Object.values(p.pins ?? {})))].filter((n) => outside.has(n)).sort();
    const tracked = nets.filter((n) => n !== pourNet).length + (pourNet && nets.includes(pourNet) ? 1 : 0);
    const bridge = iso.bridge ?? Math.max(3, Math.round((1.5 + 0.6 * tracked) * 2) / 2);
    const slot = iso.slot ?? SLOT;
    const along = iso.edge === "top" || iso.edge === "bottom" ? W : H;
    const across = iso.edge === "top" || iso.edge === "bottom" ? H : W;
    // A rectangle in the edge's frame (u along the edge from the chosen corner, v in from the edge) on the board.
    const end = iso.align === "end";
    const onBoard = (u: number, v: number, du: number, dv: number) => {
      const a = end ? along - u - du : u;
      switch (iso.edge) {
        case "bottom": return { x: a, y: H - v - dv, width: du, height: dv };
        case "top": return { x: a, y: v, width: du, height: dv };
        case "left": return { x: v, y: a, width: dv, height: du };
        case "right": return { x: W - v - dv, y: a, width: dv, height: du };
      }
    };
    // Tongue sizes from the smallest that could hold the parts, smallest area first.
    const sides = items.map((it) => [Math.min(it.extent.w, it.extent.h), Math.max(it.extent.w, it.extent.h)] as const);
    const need = items.reduce((s, it) => s + it.extent.w * it.extent.h, 0) * 1.3;
    const dMin = Math.max(...sides.map((s) => s[0])) + 2 * MARGIN;
    const lMin = Math.max(Math.max(...sides.map((s) => s[0])) + 2 * MARGIN, 2 * bridge);
    const dMax = Math.min(across / 2, 40), lMax = along - slot - 3;
    const sizes: Array<[number, number]> = [];
    for (let d = dMin; d <= dMax + 1e-9; d += 0.5)
      for (let l = lMin; l <= lMax + 1e-9; l += 0.5) if ((l - 2 * MARGIN) * (d - 2 * MARGIN) >= need) sizes.push([l, d]);
    sizes.sort((p, q) => p[0] * p[1] - q[0] * q[1] || Math.abs(p[0] - p[1]) - Math.abs(q[0] - q[1]));
    let found: { l: number; d: number; placed: ReturnType<typeof placeParts>["placed"] } | undefined;
    for (const [l, d] of sizes.slice(0, 80)) {
      const t = onBoard(0, 0, l, d);
      const r = placeParts(items, { x: t.x, y: t.y, w: t.width, h: t.height }, { margin: MARGIN, gap: 0.5, weakNets: pourNet ? [pourNet] : [] });
      if (!r.unplaced.length) {
        found = { l, d, placed: r.placed };
        break;
      }
    }
    if (!found) {
      problems.push(`"groups.${name}.isolate": the group's parts do not fit on a tongue of board at the ${iso.edge} edge (at most ${Math.round(lMax)} x ${Math.round(dMax)} mm on this board, with a ${bridge} mm bridge): make the board larger or the group smaller`);
      continue;
    }
    const { l, d, placed } = found;
    // The slot: along the tongue's inner side from the board's edge to the bridge, and across from the
    // bridge's far side to the board's edge.
    const slots: RectCutout[] = [];
    if (l - bridge > 0) slots.push(onBoard(0, d, l - bridge, slot));
    slots.push(onBoard(l, 0, slot, d + slot));
    const round = (r: { x: number; y: number; width: number; height: number }) => ({ x: rnd(r.x), y: rnd(r.y), width: rnd(r.width), height: rnd(r.height) });
    isolated.push({ group: name, edge: iso.edge, tongue: round(onBoard(0, 0, l, d)), bridge: round(onBoard(l - bridge, d, bridge, slot)), slots: slots.map(round), nets });
    cutouts = [...cutouts, ...slots.map(round)];
    parts = parts.map((p) => {
      const at = p.group === name ? placed[p.ref] : undefined;
      return at ? { ...p, place: { ...p.place, x: rnd(at.at.x), y: rnd(at.at.y), rotate: at.rotate } } : p;
    });
  }
  if (!isolated.length) return { spec, isolated, problems };
  return { spec: { ...spec, parts, board: { ...b, cutouts } }, isolated, problems };
}

const rnd = (v: number) => Math.round(v * 1000) / 1000;
