/**
 * A small grid router for one connection at a time: A* over a fine grid,
 * avoiding other nets' copper (pads, tracks, vias, copper graphics) by the
 * required clearance plus half the track width, copper text, and the board
 * edge with the copper-to-edge clearance. Moves are the eight grid
 * directions, so paths come out as 0/45/90° segments; turns cost extra so
 * routes stay straight. With more than one layer it may change layers
 * through a via wherever one fits on every layer, at a cost, so it prefers
 * to stay on one layer. Zones are ignored (they are refilled around new
 * tracks), as interactive routers do.
 *
 * Results are checked again with the clearance checker before they are used.
 */
import type { Board, Pad } from "./board.js";
import { boxesMeet, copperItems, holeShape, netClassOf, padShapes, shapeBox, shapeDistance, slotted, trackConflicts, type CopperItem, type DesignRules, type Shape } from "./drc.js";
import type { Point } from "./geometry.js";
import { boardArea } from "./zone-fill.js";
import { findUnconnected, netIslands, type CopperAnchor } from "./copper.js";
import { planCleanup } from "./cleanup.js";
import { textPen, textStrokes } from "./fab.js";
import { coupledRoute, diffPairSizes, diffPartnerOnBoard, pairEscape, pairObstacles, partnerPads } from "./diff-pair.js";

export interface RouteRequest {
  from: Point;
  to: Point;
  net: string;
  layer: string;
  width: number;
  /** Grid pitch (mm); default 0.1. */
  pitch?: number;
}

export interface MultiLayerRequest {
  from: Point;
  to: Point;
  net: string;
  width: number;
  /** Via size and drill for layer changes. */
  via: { size: number; drill: number };
  /** Layers to use (default: all copper layers). */
  layers?: string[];
  pitch?: number;
  /** Layers the route may start / end on (default: where the net's copper reaches the point). */
  fromLayers?: string[];
  toLayers?: string[];
  /**
   * Skip the final clearance check of the route as drawn (for a pair's
   * centreline, whose coupled tracks the caller checks instead).
   */
  unchecked?: boolean;
  /** Layers that cost more to run on, as a factor of the length: another net's pour, which tracks cut up. */
  costly?: Record<string, number>;
  /**
   * Places that cost more to cross, per layer: under a fast signal on the other side of a pour (see
   * planeGuard). Each cell within `reach` of one of the items costs `cost` on top of its length.
   */
  guard?: { layers: string[]; items: CopperItem[]; reach: number; cost: number };
}

export interface MultiLayerRoute {
  /**
   * The route's tracks: a run for each layer, joined by `vias` where the layer changes. A run with
   * a `width` is a neck, narrower than the net's track, from a pad the full width can't leave out to
   * where it can (autorouteConnection); it joins the next run on the same layer, without a via.
   */
  runs: Array<{ layer: string; points: Point[]; width?: number }>;
  vias: Point[];
  /** The vias' size, where it is not the net class's (a fan-out via beside a fine-pitch pin: fanoutPours). */
  via?: { size: number; drill: number };
}

const S = 1e5; // boardArea's clipper scale

interface Grid {
  x0: number;
  y0: number;
  W: number;
  H: number;
  pitch: number;
  outline: Point[][];
}

const gridCache = new WeakMap<Board, Map<number, Grid | undefined>>();
function makeGrid(board: Board, pitch: number): Grid | undefined {
  let m = gridCache.get(board);
  if (!m) gridCache.set(board, (m = new Map()));
  if (!m.has(pitch)) m.set(pitch, buildGrid(board, pitch));
  return m.get(pitch);
}

function buildGrid(board: Board, pitch: number): Grid | undefined {
  const outline = (boardArea(board) ?? []).map((p) => p.map((q) => ({ x: q.X / S, y: q.Y / S })));
  if (!outline.length) return undefined;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of outline.flat()) {
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  const W = Math.ceil((x1 - x0) / pitch) + 1;
  const H = Math.ceil((y1 - y0) / pitch) + 1;
  if (W * H > 4e6) return undefined; // board too large for this simple router
  return { x0, y0, W, H, pitch, outline };
}

/** In an owner map: no copper keeps the disc out; or copper of more than one net, or of none, does. */
const FREE = -1;
const ANY = -2;
/** The id of a net that owns no cell. */
const NOBODY = -3;

/**
 * Where a copper disc of radius `half` can't be centred on one layer, for every net at once: per cell,
 * whose copper or drilled hole keeps it out (FREE, the id of one net, or ANY), and `hard`, the cells
 * that text, solder-mask openings, rule areas and the board edge shut for every net. A route of net n
 * may use the cells that are FREE or n's own and not hard.
 */
interface Owners {
  owner: Int32Array;
  hard: Uint8Array;
  ids: Map<string, number>;
}

/**
 * Does point p come closer than `clr` to shape s? The test `shapeDistance(p, s, clr).dist < clr`,
 * worked out directly for a segment (tracks, vias, round pads) by the same arithmetic.
 */
function within(p: Point, s: Shape, clr: number): boolean {
  if (s.kind !== "seg") return shapeDistance({ kind: "seg", a: p, b: p, r: 0 }, s, clr).dist < clr;
  const abx = s.b.x - s.a.x;
  const aby = s.b.y - s.a.y;
  const len2 = abx * abx + aby * aby;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - s.a.x) * abx + (p.y - s.a.y) * aby) / len2)) : 0;
  const d = Math.min(Math.hypot(p.x - (s.a.x + abx * t), p.y - (s.a.y + aby * t)), Math.hypot(s.a.x - p.x, s.a.y - p.y), Math.hypot(s.b.x - p.x, s.b.y - p.y));
  return d - s.r < clr;
}

/** Calls `mark` for each cell whose centre is closer than `clr` to one of the item's shapes, looking at each shape's own box. */
function rasterize(g: Grid, it: CopperItem, clr: number, mark: (k: number) => void): void {
  const { x0, y0, W, H, pitch } = g;
  const p = { x: 0, y: 0 };
  for (const s of it.shapes) {
    const b = it.shapes.length === 1 ? it.box : shapeBox(s);
    const i0 = Math.max(0, Math.floor((b.x0 - clr - x0) / pitch));
    const i1 = Math.min(W - 1, Math.ceil((b.x1 + clr - x0) / pitch));
    const j0 = Math.max(0, Math.floor((b.y0 - clr - y0) / pitch));
    const j1 = Math.min(H - 1, Math.ceil((b.y1 + clr - y0) / pitch));
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        p.x = x0 + i * pitch;
        p.y = y0 + j * pitch;
        if (within(p, s, clr)) mark(j * W + i);
      }
  }
}

/**
 * How far a new via's ring keeps from every pad, its own net's too: none of it may lie on a pad, as
 * solder would wick down the hole. It may come right up to one (a BGA's dogbone vias sit that close
 * between the balls). Vias a part asks for in its pads are placed by the caller, not by the router.
 */
const VIA_PAD_GAP = 0;

/** Is a via of radius r at v clear of every pad by VIA_PAD_GAP? */
function viaOffPads(items: CopperItem[], v: Point, r: number): boolean {
  const disc: Shape = { kind: "seg", a: v, b: v, r };
  const reach = r + VIA_PAD_GAP;
  for (const it of items) {
    if (it.item.kind !== "pad") continue;
    if (v.x < it.box.x0 - reach || v.x > it.box.x1 + reach || v.y < it.box.y0 - reach || v.y > it.box.y1 + reach) continue;
    for (const sh of it.shapes) if (shapeDistance(disc, sh, reach).dist < VIA_PAD_GAP - 1e-9) return false;
  }
  return true;
}

/**
 * Cells where a via of radius r would be in or against a pad, kept per board (the pads are in the
 * base items; the routes Route all adds on top have none).
 */
const padViaCache = new WeakMap<CopperItem[], Map<string, Uint8Array>>();
function padViaMask(g: Grid, items: CopperItem[], r: number): Uint8Array {
  const base = layered.get(items)?.base ?? items;
  let m = padViaCache.get(base);
  if (!m) padViaCache.set(base, (m = new Map()));
  const key = `${r}\0${g.pitch}\0${g.x0},${g.y0},${g.W},${g.H}`;
  let mask = m.get(key);
  if (!mask) {
    mask = new Uint8Array(g.W * g.H);
    const out = mask;
    for (const it of base) if (it.item.kind === "pad") rasterize(g, it, r + VIA_PAD_GAP + g.pitch / 2, (k) => (out[k] = 1));
    m.set(key, mask);
  }
  return mask;
}

/** Enough slack that a straight or diagonal step between two free cells stays clear. */
const slackOf = (g: Grid) => g.pitch * 0.75;

/** How far a disc of radius `half` of a net whose class clearance is `mine` keeps from another net's item. */
const gap = (rules: DesignRules, it: CopperItem, mine: number, half: number, slack: number) => Math.max(it.override ?? 0, mine, netClassOf(rules, it.item.net).clearance, rules.minClearance) + half + slack;

/**
 * The cells an item keeps a disc out of at distance `clr` (its gap), except inside a rule area that
 * it reaches and whose custom rule sets a clearance between the items there (DesignRules.areas):
 * there, that clearance. A disc centred in the area reaches it too, so the rule holds for the pair.
 */
function rasterizeKept(g: Grid, rules: DesignRules, it: CopperItem, clr: number, half: number, slack: number, visit: (k: number) => void): void {
  const areas = rules.areas?.filter((a) => boxesMeet(it.box, a.box));
  if (!areas?.length) return rasterize(g, it, clr, visit);
  const inArea = (a: (typeof areas)[number], k: number) => {
    const i = k % g.W;
    const x = g.x0 + i * g.pitch, y = g.y0 + ((k - i) / g.W) * g.pitch;
    return x >= a.box.x0 && x <= a.box.x1 && y >= a.box.y0 && y <= a.box.y1;
  };
  rasterize(g, it, clr, (k) => {
    if (!areas.some((a) => inArea(a, k))) visit(k);
  });
  for (const a of areas)
    rasterize(g, it, Math.min(clr, Math.max(a.clearance, rules.minClearance) + half + slack), (k) => {
      if (inArea(a, k)) visit(k);
    });
}

/**
 * Copper items made of a base set (the board's) and the routes made on it so far (see `plus`): the
 * obstacles of the base are worked out once, and only the routes are drawn again for each connection.
 */
const layered = new WeakMap<CopperItem[], { base: CopperItem[]; extra: CopperItem[] }>();
function plus(base: CopperItem[], extra: CopperItem[]): CopperItem[] {
  const all = [...base, ...extra];
  layered.set(all, { base, extra });
  return all;
}

/**
 * Cells a copper disc of radius `half` of `net` can't be centred on, on one layer: `blocked` (other
 * nets' copper, text, edge) and `hard` (text and edge only, which freeing space around the route's
 * own pads must not undo).
 */
function obstacles(g: Grid, board: Board, rules: DesignRules, items: CopperItem[], net: string, layer: string, half: number): { blocked: Uint8Array; hard: Uint8Array } {
  const parts = layered.get(items);
  const mine = netClassOf(rules, net).clearance;
  const { owner, hard, ids } = cachedOwners(g, board, rules, parts?.base ?? items, layer, half, mine);
  // A net with no copper in the base owns no cell; nor does the empty net, which all copper keeps out.
  const id = net ? (ids.get(net) ?? NOBODY) : NOBODY;
  const C = g.W * g.H;
  const blocked = new Uint8Array(C);
  for (let k = 0; k < C; k++) {
    const o = owner[k]!;
    if (hard[k] || (o !== FREE && o !== id)) blocked[k] = 1;
  }
  if (parts) {
    const slack = slackOf(g);
    for (const it of parts.extra) {
      if (!it.layers.has(layer) || it.item.kind === "zone" || (it.item.net === net && net)) continue;
      // A via made in this run keeps the hole clearance from its hole too (the board's vias do, in the owner map).
      const sh = it.shapes[0];
      const hole = it.item.kind === "via" && sh?.kind === "seg" ? netClassOf(rules, it.item.net).viaDrill / 2 + (rules.holeClearance ?? 0) - sh.r + half + slack : 0;
      const clr = Math.max(gap(rules, it, mine, half, slack), hole);
      if (rules.areas?.some((a) => boxesMeet(it.box, a.box))) rasterizeKept(g, rules, it, clr, half, slack, (k) => (blocked[k] = 1));
      else for (const k of cellsOf(g, it, clr)) blocked[k] = 1;
    }
  }
  return { blocked, hard };
}

/**
 * The cells an item keeps a disc out of at distance `clr` (see rasterize), worked out once per item:
 * a route made in Route all stays as it is until it is lifted, and is drawn for every connection after it.
 */
const cellsCache = new WeakMap<CopperItem, Map<string, Int32Array>>();
function cellsOf(g: Grid, it: CopperItem, clr: number): Int32Array {
  let m = cellsCache.get(it);
  if (!m) cellsCache.set(it, (m = new Map()));
  const key = `${clr}\0${g.pitch}\0${g.x0},${g.y0},${g.W},${g.H}`;
  let cells = m.get(key);
  if (!cells) {
    const q = new Queue();
    rasterize(g, it, clr, (k) => q.push(k));
    m.set(key, (cells = q.items.slice(0, q.tail)));
  }
  return cells;
}

const ownersCache = new WeakMap<CopperItem[], Map<string, Owners>>();
function cachedOwners(g: Grid, board: Board, rules: DesignRules, items: CopperItem[], layer: string, half: number, mine: number): Owners {
  let m = ownersCache.get(items);
  if (!m) ownersCache.set(items, (m = new Map()));
  const key = `${layer}\0${half}\0${mine}\0${g.pitch}\0${g.x0},${g.y0},${g.W},${g.H}`;
  let o = m.get(key);
  if (!o) m.set(key, (o = owners(g, board, rules, items, layer, half, mine)));
  return o;
}

/** The owner map of a set of items on one layer, for a routing net whose class clearance is `mine` (see Owners). */
function owners(g: Grid, board: Board, rules: DesignRules, items: CopperItem[], layer: string, half: number, mine: number): Owners {
  const { x0, y0, W, H, pitch, outline } = g;
  const cx = (i: number) => x0 + i * pitch;
  const cy = (j: number) => y0 + j * pitch;
  const slack = slackOf(g);
  const owner = new Int32Array(W * H).fill(FREE);
  const hard = new Uint8Array(W * H);
  const ids = new Map<string, number>();
  const idOf = (net: string) => {
    if (!net) return ANY;
    let id = ids.get(net);
    if (id === undefined) ids.set(net, (id = ids.size));
    return id;
  };
  const mark = (k: number, id: number) => {
    const o = owner[k]!;
    if (o === FREE) owner[k] = id;
    else if (o !== id) owner[k] = ANY;
  };

  // Board edge: outside the outline (scanline fill, even-odd) or too close to an edge segment.
  const edge = (rules.copperEdgeClearance ?? 0) + half + slack;
  const segs = outline.flatMap((poly) => poly.map((a, k) => [a, poly[(k + 1) % poly.length]!] as const));
  for (let j = 0; j < H; j++) {
    const y = cy(j);
    const xs: number[] = [];
    for (const [a, b] of segs) if (a.y > y !== b.y > y) xs.push(a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y));
    xs.sort((p, q) => p - q);
    let k = 0;
    let inside = false;
    for (let i = 0; i < W; i++) {
      const x = cx(i);
      while (k < xs.length && xs[k]! <= x) {
        inside = !inside;
        k++;
      }
      if (!inside) hard[j * W + i] = 1;
    }
  }
  for (const [a, b] of segs) {
    const i0 = Math.max(0, Math.floor((Math.min(a.x, b.x) - edge - x0) / pitch));
    const i1 = Math.min(W - 1, Math.ceil((Math.max(a.x, b.x) + edge - x0) / pitch));
    const j0 = Math.max(0, Math.floor((Math.min(a.y, b.y) - edge - y0) / pitch));
    const j1 = Math.min(H - 1, Math.ceil((Math.max(a.y, b.y) + edge - y0) / pitch));
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    for (let j = j0; j <= j1; j++)
      for (let i = i0; i <= i1; i++) {
        const px = cx(i);
        const py = cy(j);
        const t = l2 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
        if (Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy)) < edge) hard[j * W + i] = 1;
      }
  }

  // Copper on this layer, each item marked with its net.
  for (const it of items) {
    if (!it.layers.has(layer) || it.item.kind === "zone") continue;
    const id = idOf(it.item.net);
    rasterizeKept(g, rules, it, gap(rules, it, mine, half, slack), half, slack, (k) => {
      if (!hard[k] && owner[k] !== ANY) mark(k, id);
    });
  }

  // Rule areas that keep tracks out on this layer.
  // Hard: making room round a route's own pad must not open the area, or a pad beside it would be
  // left through it.
  for (const z of board.zones) if (z.noTracks && onLayer(board, z.layers, layer)) blockArea(g, hard, z.outline, half);

  // Drilled holes (unplated ones too, which have no copper), each its net's: the hole clearance, or
  // an unplated hole's own clearance when that is more (holeClearanceOf).
  const hc = rules.holeClearance ?? 0;
  {
    const holes: Array<Hole & { net: string; clr: number }> = [];
    for (const fp of board.footprints)
      for (const pad of fp.pads) {
        const h = padHole(pad);
        if (h) holes.push({ ...h, net: pad.net, clr: holeClearanceOf(rules, pad, fp) });
      }
    for (const v of board.vias) holes.push({ at: v.at, r: v.drill / 2, net: v.net, clr: hc });
    // And the vias of routes made but not on the board yet, among the items (viaHoles).
    for (const v of viaHoles(rules, items)) holes.push({ ...v, clr: hc });
    for (const h of holes) {
      if (h.clr <= 0) continue;
      const r = h.r + h.clr + half + slack;
      const id = idOf(h.net);
      const to = h.to ?? h.at;
      // Round, or a slot: within reach of its middle line.
      for (let j = Math.max(0, Math.floor((Math.min(h.at.y, to.y) - r - y0) / pitch)); j <= Math.min(H - 1, Math.ceil((Math.max(h.at.y, to.y) + r - y0) / pitch)); j++)
        for (let i = Math.max(0, Math.floor((Math.min(h.at.x, to.x) - r - x0) / pitch)); i <= Math.min(W - 1, Math.ceil((Math.max(h.at.x, to.x) + r - x0) / pitch)); i++)
          if (holeGap({ x: cx(i), y: cy(j) }, h) < r - h.r) mark(j * W + i, id);
    }
  }

  // Copper text: its whole box (the glyphs are KiCad's, so the box is exact).
  const texts = [...board.texts, ...board.footprints.flatMap((f) => f.texts)].filter((t) => t.layer === layer);
  for (const t of texts) {
    const pts = t.outline?.length ? t.outline.flat() : textStrokes(t).flat();
    if (!pts.length) continue;
    const r = textPen(t) / 2 + Math.max(mine, rules.minClearance) + half + slack;
    let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
    for (const p of pts) {
      bx0 = Math.min(bx0, p.x); bx1 = Math.max(bx1, p.x); by0 = Math.min(by0, p.y); by1 = Math.max(by1, p.y);
    }
    for (let j = Math.max(0, Math.floor((by0 - r - y0) / pitch)); j <= Math.min(H - 1, Math.ceil((by1 + r - y0) / pitch)); j++)
      for (let i = Math.max(0, Math.floor((bx0 - r - x0) / pitch)); i <= Math.min(W - 1, Math.ceil((bx1 + r - x0) / pitch)); i++) hard[j * W + i] = 1;
  }
  // Solder-mask openings drawn on this side (exposed copper areas): a track under one would be
  // bared and bridge to whatever else is exposed there, so keep clear of their boxes.
  const maskLayer = layer === "F.Cu" ? "F.Mask" : layer === "B.Cu" ? "B.Mask" : undefined;
  if (maskLayer) {
    const graphics = [...board.drawings, ...board.footprints.flatMap((f) => f.graphics)].filter((gr) => gr.layer === maskLayer);
    for (const gr of graphics) {
      let pts = gr.points;
      if (gr.kind === "circle" && pts.length === 2) {
        const rad = Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
        pts = [{ x: pts[0]!.x - rad, y: pts[0]!.y - rad }, { x: pts[0]!.x + rad, y: pts[0]!.y + rad }];
      }
      if (!pts.length) continue;
      const r = gr.width / 2 + Math.max(mine, rules.minClearance) + half + slack;
      let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
      for (const p of pts) {
        bx0 = Math.min(bx0, p.x); bx1 = Math.max(bx1, p.x); by0 = Math.min(by0, p.y); by1 = Math.max(by1, p.y);
      }
      for (let j = Math.max(0, Math.floor((by0 - r - y0) / pitch)); j <= Math.min(H - 1, Math.ceil((by1 + r - y0) / pitch)); j++)
        for (let i = Math.max(0, Math.floor((bx0 - r - x0) / pitch)); i <= Math.min(W - 1, Math.ceil((bx1 + r - x0) / pitch)); i++) hard[j * W + i] = 1;
    }
  }
  return { owner, hard, ids };
}

/** Does copper of `net` on `layer` reach point p (so a route on that layer can end there)? */
function reaches(items: CopperItem[], net: string, layer: string, p: Point): boolean {
  const on = (it: CopperItem) => it.shapes.some((sh) => shapeDistance({ kind: "seg", a: p, b: p, r: 0 }, sh, 0.01).dist <= 1e-6);
  const here = items.filter((it) => it.item.net === net && it.item.kind !== "zone" && on(it));
  // At a pad, on its layers (or a via's there): a track of the net on another layer that only passes
  // under it (an SMD pad's spot, crossed on an inner layer) doesn't reach it. A route ending on that
  // track there would end beside its middle line, joined to the pad only if the track happens to be.
  const pads = here.some((it) => it.item.kind === "pad");
  return here.some((it) => it.layers.has(layer) && (!pads || it.item.kind === "pad" || it.item.kind === "via"));
}

const DIRS: Array<[number, number, number]> = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [-1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, -1, Math.SQRT2],
];
const TURN = 2.5;

/**
 * A* over (layer, cell, direction). `masks[l]` blocks cells on layer l;
 * `via` (optional) marks cells where a via may sit, costing `viaCost`.
 * Returns the cell path as [layer, cell] pairs.
 */
const DX = Int8Array.from(DIRS, (d) => d[0]);
const DY = Int8Array.from(DIRS, (d) => d[1]);

/** A first-in, first-out queue of states or cells, in a typed array that grows as needed. */
class Queue {
  items = new Int32Array(1024);
  head = 0;
  tail = 0;
  push(st: number): void {
    if (this.tail === this.items.length) {
      const more = new Int32Array(this.items.length * 2);
      more.set(this.items);
      this.items = more;
    }
    this.items[this.tail++] = st;
  }
  get size(): number {
    return this.tail - this.head;
  }
  pop(): number {
    return this.items[this.head++]!;
  }
}

/**
 * Can the goal be reached from the start at all, moving as the search does (vias where allowed)?
 * A flood fill from both ends at once, a state from each in turn, until the two meet or one side
 * has nowhere left to go: so it costs about as much as the smaller of the two ends' rooms, and a
 * goal shut in by other copper is found out at once, wherever the start is.
 */
function reachable(g: Grid, masks: Uint8Array[], via: Uint8Array | undefined, start: { cell: number; layers: number[] }, goal: { cell: number; layers: number[] }): boolean {
  const { W, H } = g;
  const C = W * H;
  const L = masks.length;
  // 1: reached from the start, 2: from the goal.
  const seen = new Uint8Array(C * L);
  const sides = [new Queue(), new Queue()] as const;
  for (const l of goal.layers) if (!masks[l]![goal.cell]) (seen[l * C + goal.cell] = 2), sides[1].push(l * C + goal.cell);
  for (const l of start.layers) {
    if (masks[l]![start.cell]) continue;
    if (seen[l * C + start.cell] === 2) return true;
    seen[l * C + start.cell] = 1;
    sides[0].push(l * C + start.cell);
  }
  for (let side = 0; sides[0].size && sides[1].size; side ^= 1) {
    const q = sides[side]!;
    const mine = side + 1;
    const theirs = 2 - side;
    const s = q.pop();
    const l = (s / C) | 0;
    const c = s - l * C;
    const i = c % W;
    const j = (c - i) / W;
    const mask = masks[l]!;
    const off = l * C;
    for (let d = 0; d < 8; d++) {
      const dx = DX[d]!;
      const dy = DY[d]!;
      const ni = i + dx;
      const nj = j + dy;
      if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
      const nc = nj * W + ni;
      if (mask[nc]) continue;
      if (dx && dy && (mask[j * W + ni] || mask[nj * W + i])) continue;
      const k = seen[off + nc];
      if (k === theirs) return true;
      if (k) continue;
      seen[off + nc] = mine;
      q.push(off + nc);
    }
    if (via && via[c])
      for (let nl = 0; nl < L; nl++) {
        if (nl === l || masks[nl]![c]) continue;
        const k = seen[nl * C + c];
        if (k === theirs) return true;
        if (k) continue;
        seen[nl * C + c] = mine;
        q.push(nl * C + c);
      }
  }
  return false;
}

/**
 * The cheapest way from start to goal: A* over (layer, cell, direction), see searchWith. A flood fill
 * first says whether there is a way at all. Then it tries with the straight-line distance as its
 * guide, which finds an open route at once. When that has looked at QUICK states without arriving
 * (something is in the way: a keep-out, a row of pads), the search is run again guided by the true
 * distance to the goal round every obstacle, so it heads straight for the way round.
 */
/**
 * When routing must stop (a routeClock time): a search still running then gives up as if it had
 * looked as far as it may. autorouteAll sets it for the length of its run.
 */
let stopAt = Infinity;

/** Grid cells the searches have expanded, all told: the work withWorkClock measures time in. */
let workDone = 0;
let clock: () => number = () => Date.now();

/**
 * The time routing deadlines are read against: `Date.now()`, or inside withWorkClock a time that
 * moves only with the router's work. Every deadline the routing takes (autorouteAll's, a route
 * edit's, stitching's, a design build's) is a time on this clock.
 */
export function routeClock(): number {
  return clock();
}

/**
 * Runs `run` with routeClock moving by the router's work, `cellsPerMs` expanded cells a millisecond,
 * from the time it starts: a deadline then stops routing at the same place on any machine, as a test
 * of a time-limited build needs. Routing is single-threaded, so nothing else moves the count.
 */
export function withWorkClock<T>(cellsPerMs: number, run: () => T): T {
  const before = clock;
  const start = Date.now(), from = workDone;
  clock = () => start + (workDone - from) / cellsPerMs;
  try {
    return run();
  } finally {
    clock = before;
  }
}

/**
 * What the router does, step by step, for a picture of it at work (an animation of Route all).
 * Nothing is reported unless traceRouting is running.
 */
export interface RouteTrace {
  /** A search for one route starts: on this grid (cell k is at x0 + (k % W)·pitch, y0 + ⌊k / W⌋·pitch), over these layers. */
  search?(s: { net: string; layers: string[]; x0: number; y0: number; W: number; H: number; pitch: number }): void;
  /** The search looks at a cell on layers[layer] (a cell is looked at once per direction it is reached from). */
  expand?(layer: number, cell: number): void;
  /** Route all starts on these connections (the `index` below is into them). */
  begin?(connections: Array<{ from: Point; to: Point; net: string }>): void;
  /** Route all puts down copper for connection `index` (its tracks and vias), or takes it up again. */
  placed?(index: number, copper: CopperItem[]): void;
  lifted?(index: number): void;
  /** fanoutBga starts on a BGA (its grid: see bgaGrid). */
  bga?(g: { reference: string; pitch: number; cols: number; rows: number; centre: Point }): void;
  /** fanoutBga puts down a ball's escape, dogbone or via. */
  fanout?(e: FanoutEvent): void;
}
let trace: RouteTrace | undefined;
/** The search reporting to `trace` (a route's own search, not the probes around it). */
let watched = false;

/** Run `f` (autorouteAll, say) reporting what the router does to `t`. */
export function traceRouting<T>(t: RouteTrace, f: () => T): T {
  const was = trace;
  trace = t;
  try {
    return f();
  } finally {
    trace = was;
  }
}

function search(
  g: Grid,
  masks: Uint8Array[],
  via: Uint8Array | undefined,
  viaCost: number,
  start: { cell: number; layers: number[] },
  goal: { cell: number; layers: number[] },
  /** For a caller that would sooner have no route than wait (routing as the pointer moves): give up after this many states. */
  maxExpanded?: number,
  layerCost?: number[],
  /** A cost for entering each cell, per layer, on top of the distance (see crossings). */
  soft?: Float32Array[],
): Array<[number, number]> | undefined {
  if (clock() > stopAt) return undefined;
  // A goal that is itself shut (a pad inside a keep-out) is known without looking further.
  if (goal.layers.every((l) => masks[l]![goal.cell])) return undefined;
  if (maxExpanded !== undefined) {
    // Routing as the pointer moves: a goal it can't reach is found out before looking at all it may.
    if (!reachable(g, masks, via, start, goal)) return undefined;
    const within = searchWith(g, masks, via, viaCost, start, goal, layerCost, undefined, maxExpanded, soft);
    return within === "capped" ? undefined : within;
  }
  // A flood fill (no directions, no costs) says cheaply whether there is a way at all. Without it, a
  // search with none to find looks at QUICK states first: on a 110-part board, that was some 1,200
  // searches and 40 % of all the states looked at. It finds what the search could reach, so the
  // routes are the same.
  if (!reachable(g, masks, via, start, goal)) return undefined;
  const quick = searchWith(g, masks, via, viaCost, start, goal, layerCost, undefined, QUICK, soft);
  if (quick !== "capped" || clock() > stopAt) return quick === "capped" ? undefined : quick;
  const map = distanceToGoal(g, masks, via, viaCost, goal, layerCost, soft);
  const informed = searchWith(g, masks, via, viaCost, start, goal, layerCost, map, 8 * g.W * g.H * masks.length, soft);
  return informed === "capped" ? undefined : informed;
}

/** States the first, straight-line-guided search may look at before the informed one takes over. */
const QUICK = 60_000;

/**
 * A binary min-heap of states by key, in typed arrays: it takes keys and gives states back in the
 * same order as the plain-array heap it replaced (the same comparisons and swaps).
 */
class Heap {
  key = new Float64Array(1024);
  state = new Int32Array(1024);
  size = 0;
  push(f: number, st: number): void {
    if (this.size === this.key.length) {
      const key = new Float64Array(this.size * 2);
      const state = new Int32Array(this.size * 2);
      key.set(this.key);
      state.set(this.state);
      this.key = key;
      this.state = state;
    }
    const F = this.key;
    const S = this.state;
    let n = this.size++;
    F[n] = f;
    S[n] = st;
    while (n > 0) {
      const p = (n - 1) >> 1;
      if (F[p]! <= F[n]!) break;
      const tf = F[p]!, ts = S[p]!;
      F[p] = F[n]!; S[p] = S[n]!;
      F[n] = tf; S[n] = ts;
      n = p;
    }
  }
  /** The smallest key (with `size` > 0). */
  get top(): number {
    return this.key[0]!;
  }
  /** Takes the state with the smallest key off (with `size` > 0). */
  pop(): number {
    const F = this.key;
    const S = this.state;
    const top = S[0]!;
    const len = --this.size;
    if (len) {
      F[0] = F[len]!;
      S[0] = S[len]!;
      let n = 0;
      for (;;) {
        const l = 2 * n + 1;
        const r = l + 1;
        let m = n;
        if (l < len && F[l]! < F[m]!) m = l;
        if (r < len && F[r]! < F[m]!) m = r;
        if (m === n) break;
        const tf = F[m]!, ts = S[m]!;
        F[m] = F[n]!; S[m] = S[n]!;
        F[n] = tf; S[n] = ts;
        n = m;
      }
    }
    return top;
  }
}

/**
 * The cost of the cheapest way to the goal from a (layer, cell) state, without the cost of turns:
 * Dijkstra outwards from the goal. Never more than the real cost, so A* guided by it stays exact.
 * It runs only as far as it is asked: a state's cost is final once it comes off the heap, so the
 * search it guides, which keeps near the cheapest way, rarely needs the far side of the board.
 */
function distanceToGoal(g: Grid, masks: Uint8Array[], via: Uint8Array | undefined, viaCost: number, goal: { cell: number; layers: number[] }, layerCost?: number[], soft?: Float32Array[]): (st: number) => number {
  const { W, H } = g;
  const C = W * H;
  const L = masks.length;
  // In full precision: a distance rounded down on the way into the array would look stale when it comes off the heap.
  const dist = new Float64Array(C * L).fill(Infinity);
  const done = new Uint8Array(C * L);
  const heap = new Heap();
  for (const l of goal.layers) {
    if (masks[l]![goal.cell]) continue;
    dist[l * C + goal.cell] = 0;
    heap.push(0, l * C + goal.cell);
  }
  const step = () => {
    const d = heap.top;
    const s = heap.pop();
    if (d > dist[s]!) return;
    done[s] = 1;
    const l = Math.floor(s / C);
    const c = s - l * C;
    const i = c % W;
    const j = (c - i) / W;
    const mask = masks[l]!;
    const dear = layerCost?.[l] ?? 1;
    // Outwards from the goal: the way forward goes from the neighbour into this cell, and pays for entering it.
    const enter = soft ? soft[l]![c]! : 0;
    for (const [dx, dy, step] of DIRS) {
      const ni = i + dx;
      const nj = j + dy;
      if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
      const nc = nj * W + ni;
      if (mask[nc]) continue;
      if (dx && dy && (mask[j * W + ni] || mask[nj * W + i])) continue;
      const nd = d + step * dear + enter;
      if (nd < dist[l * C + nc]!) {
        dist[l * C + nc] = nd;
        heap.push(nd, l * C + nc);
      }
    }
    if (via && via[c])
      for (let nl = 0; nl < L; nl++) {
        if (nl === l || masks[nl]![c]) continue;
        const nd = d + viaCost + enter;
        if (nd < dist[nl * C + c]!) {
          dist[nl * C + c] = nd;
          heap.push(nd, nl * C + c);
        }
      }
  };
  return (st) => {
    while (!done[st] && heap.size) step();
    return dist[st]!;
  };
}

function searchWith(
  g: Grid,
  masks: Uint8Array[],
  via: Uint8Array | undefined,
  viaCost: number,
  start: { cell: number; layers: number[] },
  goal: { cell: number; layers: number[] },
  layerCost: number[] | undefined,
  /** The exact distance to the goal of a (layer, cell) state, when it is being worked out (distanceToGoal); else the straight-line estimate is used. */
  toGoal: ((st: number) => number) | undefined,
  /** Give up after this many states (and say so), to try again better informed. */
  cap: number,
  /** A cost for entering each cell, per layer (none: only the distance, turns and vias count). */
  soft?: Float32Array[],
): Array<[number, number]> | undefined | "capped" {
  const { W, H } = g;
  const C = W * H;
  const L = masks.length;
  const N = C * L * 8;
  // While Route all runs, the arrays of the last search, which it put back as it found them.
  let gs: Float32Array, came: Int32Array;
  const touched = pooling ? new Queue() : undefined;
  if (touched) {
    if (!pool || pool.gs.length < N) pool = { gs: new Float32Array(N).fill(Infinity), came: new Int32Array(N).fill(-1) };
    ({ gs, came } = pool);
  } else {
    gs = new Float32Array(N).fill(Infinity);
    came = new Int32Array(N).fill(-1);
  }
  try {
    return run();
  } finally {
    if (touched)
      for (let k = 0; k < touched.tail; k++) {
        gs[touched.items[k]!] = Infinity;
        came[touched.items[k]!] = -1;
      }
  }
  function run(): Array<[number, number]> | undefined | "capped" {
    const ti = goal.cell % W;
    const tj = Math.floor(goal.cell / W);
    const h = (l: number, c: number) => {
      if (toGoal) return toGoal(l * C + c);
      const dx = Math.abs((c % W) - ti);
      const dy = Math.abs(Math.floor(c / W) - tj);
      return Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy);
    };
    const heap = new Heap();
    const push = (f: number, st: number) => heap.push(f, st);
    const pop = () => heap.pop();
    const state = (l: number, c: number, d: number) => (l * C + c) * 8 + d;
    for (const l of start.layers) {
      if (masks[l]![start.cell]) continue;
      for (let d = 0; d < 8; d++) {
        gs[state(l, start.cell, d)] = 0;
        touched?.push(state(l, start.cell, d));
        push(h(l, start.cell), state(l, start.cell, d));
      }
    }
    const goalLayers = new Set(goal.layers);
    let found = -1;
    let expanded = 0;
    while (heap.size) {
      const st = pop();
      const d = st % 8;
      const lc = (st - d) / 8;
      const l = Math.floor(lc / C);
      const c = lc % C;
      if (c === goal.cell && goalLayers.has(l)) {
        found = st;
        break;
      }
      if (++expanded > cap) return "capped";
      workDone++;
      if (watched) trace!.expand?.(l, c);
      if ((expanded & 4095) === 0 && clock() > stopAt) return "capped";
      const base = gs[st]!;
      const i = c % W;
      const j = Math.floor(c / W);
      const mask = masks[l]!;
      const dear = layerCost?.[l] ?? 1;
      const sl = soft?.[l];
      for (let nd = 0; nd < 8; nd++) {
        const [dx, dy, step] = DIRS[nd]!;
        const cost = step * dear;
        const ni = i + dx;
        const nj = j + dy;
        if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
        const nc = nj * W + ni;
        if (mask[nc]) continue;
        // No squeezing diagonally between two blocked cells.
        if (dx && dy && (mask[j * W + ni] || mask[nj * W + i])) continue;
        const ng = base + cost + (nd === d ? 0 : TURN) + (sl ? sl[nc]! : 0);
        const ns = state(l, nc, nd);
        if (ng < gs[ns]!) {
          if (gs[ns] === Infinity) touched?.push(ns);
          gs[ns] = ng;
          came[ns] = st;
          push(ng + h(l, nc), ns);
        }
      }
      // Change layers through a via here.
      if (via && via[c]) {
        for (let nl = 0; nl < L; nl++) {
          if (nl === l || masks[nl]![c]) continue;
          const ns = state(nl, c, d);
          const ng = base + viaCost + (soft ? soft[nl]![c]! : 0);
          if (ng < gs[ns]!) {
            if (gs[ns] === Infinity) touched?.push(ns);
            gs[ns] = ng;
            came[ns] = st;
            push(ng + h(nl, c), ns);
          }
        }
      }
    }
    if (found < 0) return undefined;
    const out: Array<[number, number]> = [];
    for (let st = found; st >= 0; st = came[st]!) {
      const lc = Math.floor(st / 8);
      out.push([Math.floor(lc / C), lc % C]);
    }
    return out.reverse();
  }
}

/**
 * The search's arrays (a cost and a way back per state: eight states for every cell of every layer)
 * are kept between searches while Route all runs, which is when they are many: filling them anew
 * took longer than most searches. Each search puts back what it changed.
 */
let pooling = false;
let pool: { gs: Float32Array; came: Int32Array } | undefined;

/** Corners of a cell path on one layer, with exact end points. */
function corners(g: Grid, cells: number[], from: Point, to: Point): Point[] {
  const pt = (c: number) => ({ x: g.x0 + (c % g.W) * g.pitch, y: g.y0 + Math.floor(c / g.W) * g.pitch });
  const raw = [from, ...cells.slice(1, -1).map(pt), to].filter((p, k, a) => k === 0 || Math.hypot(p.x - a[k - 1]!.x, p.y - a[k - 1]!.y) > 1e-9);
  const out: Point[] = [raw[0]!];
  for (let k = 1; k < raw.length - 1; k++) {
    const a = out[out.length - 1]!;
    const b = raw[k]!;
    const c = raw[k + 1]!;
    if (Math.abs((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)) > 1e-9) out.push(b);
  }
  if (raw.length > 1) out.push(raw[raw.length - 1]!);
  return out;
}

/** Free a small disc around a route end so it can leave its own pad (text and edge stay blocked). */
/**
 * Obstacle maps for one set of copper items and one net, kept while they are in use (a connection
 * tries many stubs and layers against the same copper): treat the result as read-only. Only the
 * last net's are kept; what nets share is in the owner maps (cachedOwners).
 */
const obstacleCache = new WeakMap<CopperItem[], { net: string; maps: Map<string, { blocked: Uint8Array; hard: Uint8Array }> }>();
function cachedObstacles(g: Grid, board: Board, rules: DesignRules, items: CopperItem[], net: string, layer: string, half: number, tracks = false) {
  let m = obstacleCache.get(items);
  if (!m || m.net !== net) obstacleCache.set(items, (m = { net, maps: new Map() }));
  const key = `${layer}\0${half}\0${g.pitch}\0${g.x0},${g.y0},${g.W},${g.H}\0${tracks}`;
  let o = m.maps.get(key);
  if (!o) {
    o = obstacles(g, board, rules, items, net, layer, half);
    if (tracks) {
      const areas = planeAreas(g, board, layer, half);
      if (areas) {
        const blocked = o.blocked.slice();
        const mine = areas.ids.get(net) ?? -2;
        for (let k = 0; k < blocked.length; k++) if (areas.owner[k]! >= 0 && areas.owner[k] !== mine) blocked[k] = 1;
        o = { blocked, hard: o.hard };
      }
    }
    m.maps.set(key, o);
  }
  return o;
}

/**
 * The areas of an inner layer that nets' pours plane (a +24V area under a motor driver, beside
 * +3V3 on the same layer), cell by cell: whose each cell is (the pour KiCad fills first, of higher
 * priority, where two overlap), with a track's half-width round each. Another net's track there
 * would cut the plane up, as on a whole plane layer (routingLayers); vias still pass through.
 * Undefined on an outer layer, or one without such a pour.
 */
const planeCache = new WeakMap<Grid, Map<string, { owner: Int32Array; ids: Map<string, number> } | undefined>>();
function planeAreas(g: Grid, board: Board, layer: string, half: number): { owner: Int32Array; ids: Map<string, number> } | undefined {
  if (!/^In\d+\.Cu$/.test(layer)) return undefined;
  let m = planeCache.get(g);
  if (!m) planeCache.set(g, (m = new Map()));
  const key = `${layer}\0${half}`;
  if (m.has(key)) return m.get(key);
  const pours = board.zones.filter((z) => !z.keepout && z.net && z.outline.length >= 3 && z.layers.includes(layer)).sort((a, b) => b.priority - a.priority);
  let out: { owner: Int32Array; ids: Map<string, number> } | undefined;
  if (pours.length) {
    const owner = new Int32Array(g.W * g.H).fill(-1);
    const ids = new Map<string, number>();
    for (const z of pours) {
      let id = ids.get(z.net);
      if (id === undefined) ids.set(z.net, (id = ids.size));
      const cells = new Uint8Array(g.W * g.H);
      blockArea(g, cells, z.outline, half);
      for (let k = 0; k < cells.length; k++) if (cells[k] && owner[k]! < 0) owner[k] = id;
    }
    out = { owner, ids };
  }
  m.set(key, out);
  return out;
}

function freeAround(g: Grid, m: { blocked: Uint8Array; hard: Uint8Array }, cell: number, half: number) {
  const r = Math.ceil((half + g.pitch) / g.pitch);
  const ci = cell % g.W;
  const cj = Math.floor(cell / g.W);
  for (let dj = -r; dj <= r; dj++)
    for (let di = -r; di <= r; di++) {
      const i = ci + di;
      const j = cj + dj;
      if (di * di + dj * dj <= r * r && i >= 0 && j >= 0 && i < g.W && j < g.H && !m.hard[j * g.W + i]) m.blocked[j * g.W + i] = 0;
    }
}

const cellOf = (g: Grid, p: Point) => {
  const i = Math.round((p.x - g.x0) / g.pitch);
  const j = Math.round((p.y - g.y0) / g.pitch);
  return i < 0 || j < 0 || i >= g.W || j >= g.H ? -1 : j * g.W + i;
};

/** A route from `from` to `to` on one layer, as track vertices, or undefined when there is no clear path. */
export function routeConnection(board: Board, rules: DesignRules, req: RouteRequest, items: CopperItem[] = copperItems(board)): Point[] | undefined {
  const r = routeWithVias(board, rules, { from: req.from, to: req.to, net: req.net, width: req.width, via: { size: 0, drill: 0 }, layers: [req.layer], pitch: req.pitch }, items, false);
  return r?.runs[0]?.points;
}

/**
 * A route over any of the copper layers, changing layers through vias where
 * it has to. Undefined when there is no clear path.
 */
export function routeWithVias(board: Board, rules: DesignRules, req: MultiLayerRequest, items: CopperItem[] = copperItems(board), allowVias = true): MultiLayerRoute | undefined {
  const g = makeGrid(board, req.pitch ?? 0.1);
  if (!g) return undefined;
  const layers = req.layers ?? board.copperLayers;
  const half = req.width / 2;
  const s = cellOf(g, req.from);
  const t = cellOf(g, req.to);
  if (s < 0 || t < 0) return undefined;
  const startLayers = layers.map((l, k) => ((req.fromLayers ? req.fromLayers.includes(l) : reaches(items, req.net, l, req.from)) ? k : -1)).filter((k) => k >= 0);
  const goalLayers = layers.map((l, k) => ((req.toLayers ? req.toLayers.includes(l) : reaches(items, req.net, l, req.to)) ? k : -1)).filter((k) => k >= 0);
  if (!startLayers.length || !goalLayers.length) return undefined;
  const masks = layers.map((l) => {
    const c = cachedObstacles(g, board, rules, items, req.net, l, half, true);
    const m = { blocked: c.blocked.slice(), hard: c.hard };
    freeAround(g, m, s, half);
    freeAround(g, m, t, half);
    return m.blocked;
  });
  let via: Uint8Array | undefined;
  if (allowVias && layers.length > 1 && req.via.size > 0) {
    // A via fits where its pad clears other nets' copper on every layer.
    via = new Uint8Array(g.W * g.H).fill(1);
    // Its hole keeps the hole clearance from other nets' copper as well: with a thin ring, that reaches
    // further. A via sits on its cell, so the grid's slack (added to the copper clearance) is taken off
    // that; the exact check at the end (holeClearOfCopper) has the last word.
    const reach = Math.max(req.via.size / 2, req.via.drill / 2 + (rules.holeClearance ?? 0) - netClassOf(rules, req.net).clearance - slackOf(g));
    // On every copper layer, not only those the route may run on: a through via passes another net's
    // plane layer too, and the tracks there (zones are not obstacles) must clear it.
    for (const l of board.copperLayers) {
      const m = cachedObstacles(g, board, rules, items, req.net, l, reach);
      for (let k = 0; k < via.length; k++) if (m.blocked[k]) via[k] = 0;
    }
    // Nor in or against a pad, its own net's included (viaOffPads has the last word).
    const nearPads = padViaMask(g, items, req.via.size / 2);
    for (let k = 0; k < via.length; k++) if (nearPads[k]) via[k] = 0;
  }
  const at = (c: number) => ({ x: g.x0 + (c % g.W) * g.pitch, y: g.y0 + Math.floor(c / g.W) * g.pitch });
  // No via where its hole would be too close to another hole. Copper clearance already keeps other
  // nets' holes away; this is for holes of the same net: its through-hole pads, and the vias of
  // routes made before this one (which are in `items`, not on the board yet).
  const madeVias = viaHoles(rules, items);
  const noViaNear = (hole: Hole) => {
    if (!via) return;
    const reach = hole.r + req.via.drill / 2 + (rules.minHoleToHole ?? 0.25);
    const to = hole.to ?? hole.at;
    const cell = (v: number, o: number) => Math.round((v - o) / g.pitch);
    const n = Math.ceil(reach / g.pitch);
    const x0 = Math.max(0, cell(Math.min(hole.at.x, to.x), g.x0) - n), x1 = Math.min(g.W - 1, cell(Math.max(hole.at.x, to.x), g.x0) + n);
    const y0 = Math.max(0, cell(Math.min(hole.at.y, to.y), g.y0) - n), y1 = Math.min(g.H - 1, cell(Math.max(hole.at.y, to.y), g.y0) + n);
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) if (holeGap(at(y * g.W + x), hole) < reach - hole.r - 1e-9) via[y * g.W + x] = 0;
  };
  if (via) for (const h of [...drilledHoles(board), ...madeVias]) noViaNear(h);
  // Nor in a rule area that keeps vias out (a via is on every layer, so any layer of the area counts).
  if (via) {
    const off = new Uint8Array(via.length);
    for (const z of board.zones) if (z.noVias) blockArea(g, off, z.outline, req.via.size / 2);
    for (let k = 0; k < via.length; k++) if (off[k]) via[k] = 0;
  }

  // What crossing under a fast signal costs, cell by cell (none when nothing is guarded).
  let guarded: Float32Array[] | undefined;
  if (req.guard?.items.length && layers.some((l) => req.guard!.layers.includes(l))) {
    const { items: under, reach, cost } = req.guard;
    guarded = layers.map((l) => {
      const a = new Float32Array(g.W * g.H);
      if (req.guard!.layers.includes(l)) for (const it of under) rasterize(g, it, reach, (k) => (a[k] = cost));
      return a;
    });
  }

  let runs: MultiLayerRoute["runs"] = [];
  let vias: Point[] = [];
  // Two vias of one route can still end up too close to each other: the second is then ruled out and the search run again.
  for (let tries = 0; ; tries++) {
    if (trace) trace.search?.({ net: req.net, layers, x0: g.x0, y0: g.y0, W: g.W, H: g.H, pitch: g.pitch });
    watched = !!trace;
    let path: Array<[number, number]> | undefined;
    try {
      path = search(g, masks, via, 25, { cell: s, layers: startLayers }, { cell: t, layers: goalLayers }, undefined, req.costly && layers.map((l) => req.costly![l] ?? 1), guarded);
    } finally {
      watched = false;
    }
    if (!path) return undefined;
    // Split into runs at layer changes; each change is a via.
    runs = [];
    vias = [];
    let cur: number[] = [path[0]![1]];
    let layer = path[0]![0];
    let runStart = req.from;
    for (let k = 1; k < path.length; k++) {
      const [l, c] = path[k]!;
      if (l !== layer) {
        const v = at(c);
        runs.push({ layer: layers[layer]!, points: corners(g, cur, runStart, v) });
        vias.push(v);
        runStart = v;
        cur = [c];
        layer = l;
      } else cur.push(c);
    }
    runs.push({ layer: layers[layer]!, points: corners(g, cur, runStart, req.to) });
    const close = vias.findIndex((v, k) => !holesClear({ footprints: [], vias: [] }, rules, v, req.via, vias.slice(0, k)));
    if (close < 0 || tries >= 8) break;
    for (const v of vias.slice(0, close)) noViaNear({ at: v, r: req.via.drill / 2 });
  }

  if (req.unchecked) return { runs: runs.filter((r) => r.points.length > 1), vias };
  // Final check with the clearance checker (zones excluded: they are refilled around the route).
  const solid = items.filter((it) => it.item.kind !== "zone");
  for (const run of runs) cutCorners(board, rules, items, solid, run, req.width, req.net);
  for (const run of runs)
    for (let k = 1; k < run.points.length; k++) {
      if (trackConflicts(solid, rules, { a: run.points[k - 1]!, b: run.points[k]!, width: req.width, layer: run.layer, net: req.net }).length) return undefined;
      if (!trackClearsHoles(board, rules, run.points[k - 1]!, run.points[k]!, req.width, req.net, madeVias) || inNoTrackArea(board, run.points[k - 1]!, run.points[k]!, req.width, run.layer)) return undefined;
    }
  for (const v of vias) {
    for (const l of layers) if (trackConflicts(solid, rules, { a: v, b: v, width: req.via.size, layer: l, net: req.net }).length) return undefined;
    if (!holesClear(board, rules, v, req.via, vias.filter((o) => o !== v), madeVias) || !holeClearOfCopper(solid, rules, v, req.via.drill, req.net)) return undefined;
    if (!viaOffPads(items, v, req.via.size / 2)) return undefined;
  }
  return { runs: runs.filter((r) => r.points.length > 1), vias };
}

/**
 * A differential pair's two connections routed as one, as a designer routes a pair: out from between
 * its two pads at each end (pairEscape), along a centreline at the pair's whole width (two tracks and
 * the gap) round everything but the pair's own copper, and back as two tracks at the net class's pair
 * width and gap, with a pair of vias side by side at each layer change (coupledRoute). Each end's two
 * pads must sit side by side on one part, and P and N must arrive in the same order at both ends
 * (the tracks don't cross). The two tracks and their vias are checked exactly, as any route is.
 * Undefined when the pair can't be routed so: its nets are then routed apart.
 */
export function autoroutePair(board: Board, rules: DesignRules, p: { from: Point; to: Point; net: string }, n: { from: Point; to: Point; net: string }, items: CopperItem[] = copperItems(board)): { p: MultiLayerRoute; n: MultiLayerRoute } | undefined {
  const padAt = (at: Point, net: string) => {
    for (const fp of board.footprints) for (const pad of fp.pads) if (pad.net === net && Math.hypot(pad.at.x - at.x, pad.at.y - at.y) < 1e-6) return { pad, fp };
    return undefined;
  };
  const [p0, n0, p1, n1] = [padAt(p.from, p.net), padAt(n.from, n.net), padAt(p.to, p.net), padAt(n.to, n.net)];
  if (!p0 || !n0 || !p1 || !n1 || p0.fp !== n0.fp || p1.fp !== n1.fp) return undefined;
  // Side by side: the partner's nearest pad, with no other pad between them. A pin between a pair's
  // two (an HDMI connector's shield pin) would be shut in by the pair, with no way left to its net.
  const between = (fp: Board["footprints"][number], a: Pad, b: Pad) =>
    fp.pads.some((q) => {
      if (q === a || q === b) return false;
      const dx = b.at.x - a.at.x, dy = b.at.y - a.at.y, l2 = dx * dx + dy * dy;
      const t = l2 ? ((q.at.x - a.at.x) * dx + (q.at.y - a.at.y) * dy) / l2 : 0;
      const off = l2 ? Math.abs((q.at.x - a.at.x) * dy - (q.at.y - a.at.y) * dx) / Math.sqrt(l2) : Infinity;
      return t > 0 && t < 1 && off < Math.max(q.size.x, q.size.y) / 2;
    });
  const beside = (a: { pad: Pad; fp: Board["footprints"][number] }, b: { pad: Pad }) => partnerPads(board, a.pad, b.pad.net).some((o) => o.pad === b.pad) && !between(a.fp, a.pad, b.pad);
  if (!beside(p0, n0) || !beside(p1, n1)) return undefined;
  const sz = diffPairSizes(rules, p.net, n.net);
  const viaPitch = sz.via.size + sz.viaGap;
  const clearance = netClassOf(rules, p.net).clearance;
  const midOf = (a: Pad, b: Pad) => ({ x: (a.at.x + b.at.x) / 2, y: (a.at.y + b.at.y) / 2 });
  // A pair's fan-out at each end. The tracks run from the pads into the pair's first stretch, which
  // goes straight out from between them; or, where the pads are further apart than the pair (a pin
  // header's), each leaves its pad straight out past the row's ends by the clearance, and then turns
  // in at 45°. The first stretch is made long enough for that.
  const fanOf = (a: Pad, b: Pad, esc: { mid: Point; escape: Point }) => {
    const l = Math.hypot(esc.escape.x - esc.mid.x, esc.escape.y - esc.mid.y) || 1;
    const e = { x: (esc.escape.x - esc.mid.x) / l, y: (esc.escape.y - esc.mid.y) / l };
    const out = Math.max(a.size.x, a.size.y, b.size.x, b.size.y) / 2 + clearance + sz.width / 2;
    const turn = Math.max(0, Math.hypot(b.at.x - a.at.x, b.at.y - a.at.y) / 2 - (sz.width + sz.gap) / 2);
    const len = Math.max(l, out + turn + 0.05);
    return { e, out, turn, mid: esc.mid, escape: { x: esc.mid.x + e.x * len, y: esc.mid.y + e.y * len } };
  };
  const start = fanOf(p0.pad, n0.pad, pairEscape(p0.pad, n0.pad, p0.fp, sz.width, sz.gap, midOf(p1.pad, n1.pad), clearance));
  const end = fanOf(p1.pad, n1.pad, pairEscape(p1.pad, n1.pad, p1.fp, sz.width, sz.gap, start.escape, clearance));
  // Where the pair may start and end: an SMD pad's layer, a through-hole pad's every layer.
  const on = (a: Pad, b: Pad) => board.copperLayers.filter((l) => [a, b].every((q) => q.type !== "smd" || q.layers.includes(l)));
  const fromLayers = on(p0.pad, n0.pad), toLayers = on(p1.pad, n1.pad);
  if (!fromLayers.length || !toLayers.length) return undefined;
  const ends = [p0.pad, n0.pad, p1.pad, n1.pad].map((q) => q.uuid ?? "").filter(Boolean);
  // The centreline at the pair's whole width; at a layer change, room for both vias side by side.
  const center = routeWithVias(
    board,
    rules,
    { from: start.escape, to: end.escape, net: p.net, width: 2 * sz.width + sz.gap, via: { size: viaPitch + sz.via.size, drill: sz.via.drill }, fromLayers, toLayers, unchecked: true },
    pairObstacles(items, p.net, n.net, ends),
  );
  if (!center?.runs.length) return undefined;
  const runs = center.runs.map((r) => ({ layer: r.layer, points: [...r.points] }));
  runs[0]!.points.unshift(start.mid);
  runs.at(-1)!.points.push(end.mid);
  // The grid's last steps onto the exact escape points leave jogs shorter than the pair is wide,
  // where its two tracks, offset to either side, would pinch together: those corners go. The step
  // out from between the pads stays, at both ends.
  runs.forEach((run, i) => (run.points = withoutJogs(run.points, sz.width + sz.gap, i === 0 ? 2 : 1, i === runs.length - 1 ? 2 : 1)));

  const solid = items.filter((it) => it.item.kind !== "zone");
  const made = viaHoles(rules, items);
  const viaItem = (v: Point, net: string): CopperItem => {
    const h = sz.via.size / 2;
    return { shapes: [{ kind: "seg", a: v, b: v, r: h }], layers: new Set(board.copperLayers), item: { kind: "via", net, description: `Via [${net}]` }, box: { x0: v.x - h, y0: v.y - h, x1: v.x + h, y1: v.y + h } };
  };
  const attempt = (fanned: boolean): { p: MultiLayerRoute; n: MultiLayerRoute } | undefined => {
    const pair = coupledRoute(runs, sz.width, sz.gap, viaPitch, { startP: p0.pad.at, startN: n0.pad.at, endP: p1.pad.at, endN: n1.pad.at });
    if (pair.crossed) return undefined;
    if (fanned) {
      if (start.turn < 1e-6 && end.turn < 1e-6) return undefined;
      const fan = (pts: Point[], f: typeof start) => {
        if (f.turn < 1e-6 || pts.length < 3) return pts;
        const at = (q: Point, k: number) => ({ x: q.x + f.e.x * k, y: q.y + f.e.y * k });
        return [pts[0]!, at(pts[0]!, f.out), at(pts[1]!, f.out + f.turn), ...pts.slice(2)];
      };
      for (const t of pair.tracks.slice(0, 2)) t.points = fan(t.points, start);
      for (const t of pair.tracks.slice(-2)) t.points = fan([...t.points].reverse(), end).reverse();
    }
    const side = (k: "p" | "n") => ({ net: k === "p" ? p.net : n.net, tracks: pair.tracks.filter((t) => t.side === k && t.points.length > 1), vias: pair.vias.map((v) => v[k]) });
    const P = side("p"), N = side("n");
    // Each track and via against everything else, the partner's new copper included (at the pair's gap).
    for (const [s, o] of [[P, N], [N, P]] as const) {
      const against = [...solid, ...o.tracks.map((t) => itemOf(o.net, t.layer, t.points, sz.width)), ...o.vias.map((v) => viaItem(v, o.net))];
      for (const t of s.tracks)
        for (let k = 1; k < t.points.length; k++) {
          const a = t.points[k - 1]!, b = t.points[k]!;
          if (trackConflicts(against, rules, { a, b, width: sz.width, layer: t.layer, net: s.net }).length) return undefined;
          if (!trackClearsHoles(board, rules, a, b, sz.width, s.net, made) || inNoTrackArea(board, a, b, sz.width, t.layer)) return undefined;
        }
      for (const v of s.vias) {
        if (board.copperLayers.some((l) => trackConflicts(against, rules, { a: v, b: v, width: sz.via.size, layer: l, net: s.net }).length)) return undefined;
        const theirs = o.vias.map((at) => ({ at, r: sz.via.drill / 2, net: o.net }));
        if (!holesClear(board, rules, v, sz.via, [], [...made, ...theirs]) || !holeClearOfCopper(against, rules, v, sz.via.drill, s.net) || inNoViaArea(board, v, sz.via.size / 2)) return undefined;
      }
    }
    const routeOf = (s: typeof P): MultiLayerRoute => ({ runs: s.tracks.map((t) => ({ layer: t.layer, points: t.points, width: sz.width })), vias: s.vias });
    return { p: routeOf(P), n: routeOf(N) };
  };
  return attempt(false) ?? attempt(true);
}

/**
 * A polyline without corners next to a segment shorter than `min` (nor straight-through ones),
 * keeping its first `head` and last `tail` points as they are.
 */
function withoutJogs(points: Point[], min: number, head: number, tail: number): Point[] {
  const pts = points.filter((q, i) => i === 0 || Math.hypot(q.x - points[i - 1]!.x, q.y - points[i - 1]!.y) > 1e-9);
  const len = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
  for (let k = head; k < pts.length - tail; ) {
    const a = pts[k - 1]!, b = pts[k]!, c = pts[k + 1]!;
    const straight = Math.abs((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)) < 1e-9 * len(a, b) * len(b, c);
    if (straight || len(a, b) < min || len(b, c) < min) pts.splice(k, 1);
    else k++;
  }
  return pts;
}

/**
 * The connections of differential pairs (nets named …_P and …_N, or …+ and …-, as KiCad's DRC finds
 * them, and USB's …DP and …DM): each P connection with the partner's connection whose ends lie next to its own (within
 * 3 mm, the pads side by side), turned to run the same way. Indices into `connections`.
 */
export function pairConnections(board: Board, connections: Array<{ from: Point; to: Point; net: string }>): Array<{ p: number; n: number; flip: boolean }> {
  const partnerOf = new Map<string, string | undefined>();
  const partner = (net: string) => {
    if (!partnerOf.has(net)) partnerOf.set(net, diffPartnerOnBoard(board, net));
    return partnerOf.get(net);
  };
  const d = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
  const used = new Set<number>();
  const out: Array<{ p: number; n: number; flip: boolean }> = [];
  connections.forEach((c, i) => {
    if (used.has(i)) return;
    const other = partner(c.net);
    // One pair per two nets: the net whose name sorts first leads.
    if (!other || other < c.net) return;
    let best: { j: number; flip: boolean; score: number } | undefined;
    connections.forEach((o, j) => {
      if (j === i || used.has(j) || o.net !== other) return;
      for (const flip of [false, true]) {
        const [f, t] = flip ? [o.to, o.from] : [o.from, o.to];
        const score = d(c.from, f) + d(c.to, t);
        if (d(c.from, f) < 3 && d(c.to, t) < 3 && (!best || score < best.score)) best = { j, flip, score };
      }
    });
    if (!best) return;
    used.add(i);
    used.add(best.j);
    out.push({ p: i, n: best.j, flip: best.flip });
  });
  return out;
}

/**
 * Negotiated rip-up, as in PathFinder (McMurchie and Ebeling): the way a connection would take if the
 * routes made earlier in this run (`soft`, each with its index) were not walls but cost something to
 * cross. Each cell of one costs NEGOTIATE.penalty, and more where routes have been fought over before
 * (`history`, per layer). Pads, the board's own copper and `hard` routes stay walls. Returns the
 * routes the way crosses, and the cells where it does; undefined when there is no way even so.
 */
export function crossings(
  board: Board,
  rules: DesignRules,
  c: { from: Point; to: Point; net: string },
  hard: CopperItem[],
  soft: Array<{ it: CopperItem; idx: number }>,
  history: Map<string, Float32Array>,
): { victims: Set<number>; cells: Array<[string, number]> } | undefined {
  const g = makeGrid(board, 0.1);
  if (!g) return undefined;
  const cls = netClassOf(rules, c.net);
  const half = cls.trackWidth / 2;
  const layers = routingLayers(board, c.net);
  const C = g.W * g.H;
  // Where it may start and end: at the pads, or (a pad too fine-pitched for the grid) at the end of a
  // stub out of it, as autorouteConnection leaves such a pad.
  const ends = (p: Point) => [
    { cell: cellOf(g, p), layers: layers.map((l, k) => (reaches(hard, c.net, l, p) ? k : -1)).filter((k) => k >= 0) },
    ...padStubs(board, rules, hard, p, c.net, cls.trackWidth).map((st) => ({ cell: cellOf(g, st.end), layers: [layers.indexOf(st.layer)].filter((k) => k >= 0) })),
  ].filter((e) => e.cell >= 0 && e.layers.length);
  const froms = ends(c.from), tos = ends(c.to);
  const hardMasks = layers.map((l) => cachedObstacles(g, board, rules, hard, c.net, l, half, true));
  const via = new Uint8Array(C).fill(1);
  const reach = Math.max(cls.viaDiameter / 2, cls.viaDrill / 2 + (rules.holeClearance ?? 0) - cls.clearance - slackOf(g));
  for (const l of board.copperLayers) {
    const o = cachedObstacles(g, board, rules, hard, c.net, l, reach);
    for (let k = 0; k < C; k++) if (o.blocked[k]) via[k] = 0;
  }
  // Nor in or against a pad, nor in a rule area that keeps vias out, as routeWithVias has it: else
  // the way found here takes a via the route can't have, and lifting what it crosses gains nothing.
  const nearPads = padViaMask(g, hard, cls.viaDiameter / 2);
  const off = new Uint8Array(C);
  for (const z of board.zones) if (z.noVias) blockArea(g, off, z.outline, cls.viaDiameter / 2);
  for (let k = 0; k < C; k++) if (nearPads[k] || off[k]) via[k] = 0;
  // The soft routes' cells: what entering one costs, and whose it is.
  const slack = slackOf(g);
  const cost = layers.map(() => new Float32Array(C));
  const who = layers.map(() => new Int32Array(C).fill(-1));
  layers.forEach((l, li) => {
    const h = history.get(l);
    for (const { it, idx } of soft) {
      if (!it.layers.has(l) || it.item.kind === "zone" || (it.item.net === c.net && c.net)) continue;
      const sh = it.shapes[0];
      const hole = it.item.kind === "via" && sh?.kind === "seg" ? netClassOf(rules, it.item.net).viaDrill / 2 + (rules.holeClearance ?? 0) - sh.r + half + slack : 0;
      for (const k of cellsOf(g, it, Math.max(gap(rules, it, cls.clearance, half, slack), hole))) {
        cost[li]![k] = NEGOTIATE.penalty * (1 + (h?.[k] ?? 0));
        who[li]![k] = idx;
      }
    }
  });
  const dear = layers.map((l) => (pouredLayers(board, c.net).includes(l) ? POUR_COST : 1));
  let path: Array<[number, number]> | undefined;
  for (const a of froms) {
    for (const z of tos) {
      const masks = hardMasks.map((o) => {
        const m = { blocked: o.blocked.slice(), hard: o.hard };
        freeAround(g, m, a.cell, half);
        freeAround(g, m, z.cell, half);
        return m.blocked;
      });
      path = search(g, masks, via, 25, a, z, undefined, dear, cost);
      if (path) break;
    }
    if (path) break;
  }
  if (!path) return undefined;
  const victims = new Set<number>();
  const cells: Array<[string, number]> = [];
  // A via is wider than the track the cells above were drawn for, and stands on every copper layer
  // (another net's plane layer too) with its hole: what it comes too close to is checked exactly.
  const groups = new Map<number, CopperItem[]>();
  for (const { it, idx } of soft) {
    let gr = groups.get(idx);
    if (!gr) groups.set(idx, (gr = []));
    gr.push(it);
  }
  const holeGapMin = rules.minHoleToHole ?? 0.25;
  const viaVictims = (v: Point) => {
    for (const [idx, its] of groups) {
      if (victims.has(idx)) continue;
      const near = board.copperLayers.some((l) => trackConflicts(its, rules, { a: v, b: v, width: cls.viaDiameter, layer: l, net: c.net }).length > 0);
      const holes = its.some((it) => {
        const sh = it.shapes[0];
        return it.item.kind === "via" && sh?.kind === "seg" && Math.hypot(sh.a.x - v.x, sh.a.y - v.y) < netClassOf(rules, it.item.net).viaDrill / 2 + cls.viaDrill / 2 + holeGapMin - 1e-9;
      });
      if (near || holes) victims.add(idx);
    }
  };
  path.forEach(([li, k], n) => {
    const isVia = n > 0 && path[n - 1]![0] !== li;
    if (isVia) viaVictims({ x: g.x0 + (k % g.W) * g.pitch, y: g.y0 + Math.floor(k / g.W) * g.pitch });
    // A via stands on every layer.
    const at = isVia ? layers.map((_, x) => x) : [li];
    for (const x of at) {
      const v = who[x]![k]!;
      if (v < 0) continue;
      victims.add(v);
      cells.push([layers[x]!, k]);
    }
  });
  return { victims, cells };
}

/**
 * Negotiated rip-up (crossings): the cost of a cell of another route, what is added to it each time
 * it is fought over (as a multiple), how many routes one connection may lift, and how many tries in all.
 */
const NEGOTIATE = { penalty: 5, history: 2, victims: 6, steps: 60 };

/**
 * One connection as "Route all" does it: on one layer (the front first), else through vias. A pad
 * too fine-pitched for the grid (a USB-C contact, a QFP pin between its neighbours) first gets a
 * straight fan-out stub along its length, away from its part, checked exactly; the grid route
 * starts from the stub's end. When the two nearest pads can't be joined, other pads of the same
 * two pieces of copper are tried.
 */
export function autorouteConnection(board: Board, rules: DesignRules, c: { from: Point; to: Point; net: string }, items: CopperItem[] = copperItems(board), alternates = true): MultiLayerRoute | undefined {
  const cls = netClassOf(rules, c.net);
  const width = cls.trackWidth;
  const via = { size: cls.viaDiameter, drill: cls.viaDrill };
  // Another net's plane layer is no place for tracks (they'd cut it up); vias may pass through it.
  const usable = routingLayers(board, c.net);
  const front = [...usable].sort((a, b) => (a === "F.Cu" ? -1 : b === "F.Cu" ? 1 : 0));
  // A route that needs both sides keeps its length on another net's pour short.
  const costly = Object.fromEntries(pouredLayers(board, c.net).map((l) => [l, POUR_COST]));
  // And under a fast signal, a track on the pour's layer cuts the plane its return current runs in.
  const guard = planeGuard(board, c.net, items, width);
  // What a route costs, as the search counts it: its length (dearer on a pour), and some 6 mm a via.
  const price = (r: MultiLayerRoute) => r.runs.reduce((s, run) => s + (costly[run.layer] ?? 1) * run.points.slice(1).reduce((t, p, k) => t + Math.hypot(p.x - run.points[k]!.x, p.y - run.points[k]!.y), 0), 0) + 6 * r.vias.length;
  const attempt = (from: Point, to: Point, fromLayers?: string[], toLayers?: string[]) => {
    let single: MultiLayerRoute | undefined;
    for (const layer of front) {
      if ((fromLayers && !fromLayers.includes(layer)) || (toLayers && !toLayers.includes(layer))) continue;
      single = routeWithVias(board, rules, { from, to, net: c.net, width, via, layers: [layer], fromLayers, toLayers, guard }, items, false);
      if (single) break;
    }
    // One layer is enough when the route is fairly direct. A long way round on one layer is compared
    // with changing layers to get past what is in the way.
    if (single && price(single) <= 1.5 * Math.hypot(from.x - to.x, from.y - to.y) + 4) return single;
    const both = routeWithVias(board, rules, { from, to, net: c.net, width, via, layers: usable, fromLayers, toLayers, costly, guard }, items);
    return single && (!both || price(single) <= price(both)) ? single : both;
  };
  const between = (from: Point, to: Point) => {
    const direct = attempt(from, to);
    if (direct) return direct;
    const as = padStubs(board, rules, items, from, c.net, width);
    const bs = padStubs(board, rules, items, to, c.net, width);
    const combos: Array<[Stub | undefined, Stub | undefined]> = [...as.map((a): [Stub, undefined] => [a, undefined]), ...bs.map((b): [undefined, Stub] => [undefined, b]), ...as.flatMap((a) => bs.map((b): [Stub, Stub] => [a, b]))];
    for (const [sa, sb] of combos) {
      const r = attempt(sa?.end ?? from, sb?.end ?? to, sa && [sa.layer], sb && [sb.layer]);
      if (!r?.runs.length) continue;
      if (sa) r.runs[0]!.points.unshift(sa.start);
      if (sb) r.runs.at(-1)!.points.push(sb.start);
      // Where a stub meets the route is a bend like any other.
      const solid = items.filter((it) => it.item.kind !== "zone");
      if (sa) cutCorners(board, rules, items, solid, r.runs[0]!, width, c.net);
      if (sb && (!sa || r.runs.length > 1)) cutCorners(board, rules, items, solid, r.runs.at(-1)!, width, c.net);
      return r;
    }
    // A pad the net's track can't leave for its neighbours (a power pin of a fine-pitch connector)
    // is left by a neck, as KiCad's router does: see `necks`.
    const na = as.length ? [] : necks(from);
    const nb = bs.length ? [] : necks(to);
    if (!na.length && !nb.length) return undefined;
    const solid = items.filter((it) => it.item.kind !== "zone");
    for (const sa of na.length ? na : [undefined, ...as])
      for (const sb of nb.length ? nb : [undefined, ...bs]) {
        const r = attempt(sa?.end ?? from, sb?.end ?? to, sa && [sa.layer], sb && [sb.layer]);
        if (!r?.runs.length) continue;
        if (sa?.width) r.runs.unshift({ layer: sa.layer, points: [sa.start, sa.end], width: sa.width });
        else if (sa) {
          r.runs[0]!.points.unshift(sa.start);
          cutCorners(board, rules, items, solid, r.runs[0]!, width, c.net);
        }
        if (sb?.width) r.runs.push({ layer: sb.layer, points: [sb.end, sb.start], width: sb.width });
        else if (sb) {
          r.runs.at(-1)!.points.push(sb.start);
          cutCorners(board, rules, items, solid, r.runs.at(-1)!, width, c.net);
        }
        return r;
      }
    return undefined;
  };
  const necks = (at: Point): Stub[] => padNecks(board, rules, items, at, c.net, width);
  const r = between(c.from, c.to);
  if (r || !alternates) return r;
  // The nearest pads aren't reachable from each other: any other pad of the two pieces joins them as
  // well, and so do its vias and track ends (a BGA's ball shut in by its neighbours is reached through
  // its fan-out's via or escape, not its pad).
  const islands = netIslands(board, c.net);
  const islandOf = (p: Point) => islands.find((isl) => isl.some((q) => Math.hypot(q.at.x - p.x, q.at.y - p.y) < 1e-6)) ?? [];
  const pads = (isl: CopperAnchor[]) => isl.map((q) => q.at);
  const tries = [...pads(islandOf(c.to)).map((to) => ({ from: c.from, to })), ...pads(islandOf(c.from)).map((from) => ({ from, to: c.to }))]
    .filter((t) => Math.hypot(t.from.x - t.to.x, t.from.y - t.to.y) > 1e-6 && !(t.from === c.from && t.to === c.to))
    .sort((p, q) => Math.hypot(p.from.x - p.to.x, p.from.y - p.to.y) - Math.hypot(q.from.x - q.to.x, q.from.y - q.to.y))
    .slice(0, 6);
  for (const t of tries) {
    const alt = between(t.from, t.to);
    if (alt) return alt;
  }
  return undefined;
}

/**
 * A route of `net` through points chosen by hand, as a person routes in KiCad: from the first point
 * to the last, through each in turn, each stretch found by the router (routeWithVias, with its exact
 * checks). A point with a layer is reached on it (a via changes layers where needed); one without
 * leaves the layer to the router, and the next stretch goes on from the layer it arrived on. The
 * ends are normally pads of the net. Returns the route, or which stretch found no way (from point
 * `failed` to the next).
 *
 * `deadline` (a routeClock time): a search still running then gives up, and the stretch it was on
 * counts as failed, with `late` set. `width`: the track width, in place of the net class's; each run
 * carries it (a neck out of a pad too narrow for it keeps its own).
 */
export function routeThrough(
  board: Board,
  rules: DesignRules,
  net: string,
  points: Array<{ at: Point; layer?: string }>,
  items: CopperItem[] = copperItems(board),
  deadline = Infinity,
  width?: number,
): { route: MultiLayerRoute } | { failed: number; late?: true } {
  const before = stopAt;
  stopAt = Math.min(stopAt, deadline);
  try {
    return through(board, rules, net, points, items, deadline, width);
  } finally {
    stopAt = before;
  }
}

function through(board: Board, rules: DesignRules, net: string, points: Array<{ at: Point; layer?: string }>, items: CopperItem[], deadline: number, width?: number): { route: MultiLayerRoute } | { failed: number; late?: true } {
  const cls = netClassOf(rules, net);
  const w = width ?? cls.trackWidth;
  const layers = routingLayers(board, net);
  const runs: MultiLayerRoute["runs"] = [];
  const vias: Point[] = [];
  let made: CopperItem[] = [];
  let arrived: string | undefined;
  // The route's vias so far, as copper: a later stretch keeps the hole to hole from them (viaHoles).
  const viaItem = (v: Point): CopperItem => {
    const h = cls.viaDiameter / 2;
    return { shapes: [{ kind: "seg", a: v, b: v, r: h }], layers: new Set(board.copperLayers), item: { kind: "via", net, description: `Via [${net}]` }, box: { x0: v.x - h, y0: v.y - h, x1: v.x + h, y1: v.y + h } };
  };
  for (let k = 0; k + 1 < points.length; k++) {
    const a = points[k]!, b = points[k + 1]!;
    const fromLayers = arrived ? [arrived] : a.layer ? [a.layer] : k > 0 ? layers : undefined;
    const toLayers = b.layer ? [b.layer] : k + 2 < points.length ? layers : undefined;
    const all = plus(items, made);
    const leg = routeWithVias(board, rules, { from: a.at, to: b.at, net, width: w, via: { size: cls.viaDiameter, drill: cls.viaDrill }, layers, fromLayers, toLayers }, all) ?? leavingPads(board, rules, net, a.at, b.at, layers, fromLayers, toLayers, all, w);
    if (!leg) return clock() > deadline ? { failed: k, late: true } : { failed: k };
    // A stretch that goes on on the layer the last one ended on continues its run.
    for (const run of leg.runs) {
      const last = runs.at(-1);
      if (last && last.layer === run.layer && !last.width && !run.width) last.points.push(...run.points.slice(1));
      else runs.push({ ...run, points: [...run.points] });
    }
    vias.push(...leg.vias);
    // On the point's own layer when it has one: a via that lands on the point leaves no run there.
    arrived = b.layer ?? leg.runs.at(-1)?.layer ?? arrived;
    made = [...made, ...leg.runs.map((run) => itemOf(net, run.layer, run.points, run.width ?? w)), ...leg.vias.map(viaItem)];
  }
  // A width asked for is written on the runs that have none of their own (a neck keeps its own).
  if (width !== undefined) for (const run of runs) run.width ??= width;
  return { route: { runs, vias } };
}

/**
 * A stretch of a hand route whose ends the router can't leave or reach on its grid, tried again as
 * the build's router does (autorouteConnection): out of a pad at either end by a straight stub along
 * it, at the net's width, or by a neck where that width can't pass between the pads of its own
 * footprint (a fine-pitch pin of a wide net), and widening once clear.
 */
function leavingPads(board: Board, rules: DesignRules, net: string, from: Point, to: Point, layers: string[], fromLayers: string[] | undefined, toLayers: string[] | undefined, items: CopperItem[], width: number): MultiLayerRoute | undefined {
  const cls = netClassOf(rules, net);
  const exits = (at: Point, allowed: string[] | undefined) => {
    const stubs = padStubs(board, rules, items, at, net, width);
    return (stubs.length ? stubs : padNecks(board, rules, items, at, net, width)).filter((st) => !allowed || allowed.includes(st.layer));
  };
  const as = exits(from, fromLayers), bs = exits(to, toLayers);
  const combos: Array<[Stub | undefined, Stub | undefined]> = [...as.map((a): [Stub, undefined] => [a, undefined]), ...bs.map((b): [undefined, Stub] => [undefined, b]), ...as.flatMap((a) => bs.map((b): [Stub, Stub] => [a, b]))];
  const solid = items.filter((it) => it.item.kind !== "zone");
  for (const [sa, sb] of combos) {
    const r = routeWithVias(board, rules, { from: sa?.end ?? from, to: sb?.end ?? to, net, width, via: { size: cls.viaDiameter, drill: cls.viaDrill }, layers, fromLayers: sa ? [sa.layer] : fromLayers, toLayers: sb ? [sb.layer] : toLayers }, items);
    if (!r?.runs.length) continue;
    if (sa?.width) r.runs.unshift({ layer: sa.layer, points: [sa.start, sa.end], width: sa.width });
    else if (sa) {
      r.runs[0]!.points.unshift(sa.start);
      cutCorners(board, rules, items, solid, r.runs[0]!, width, net);
    }
    if (sb?.width) r.runs.push({ layer: sb.layer, points: [sb.end, sb.start], width: sb.width });
    else if (sb) {
      r.runs.at(-1)!.points.push(sb.start);
      cutCorners(board, rules, items, solid, r.runs.at(-1)!, width, net);
    }
    return r;
  }
  return undefined;
}

/** How much dearer a millimetre of track is on a layer another net pours. */
const POUR_COST = 3;

/**
 * Fast signals: a differential pair's nets (as KiCad finds them), and nets named as fast interfaces
 * and clocks (USB data, HDMI, MIPI, PCIe, LVDS, Ethernet, DDR, SDIO, …CLK). Their return current runs
 * in the plane right under them: a slot cut in it there makes it go round (ringing, emissions).
 * Slow nets with such names are not: a USB boot button (USB_BOOT), a debug clock (SWCLK, TCK), a
 * clock's enable (CLK_EN).
 */
export function isFastNet(board: Board, net: string): boolean {
  if (!net) return false;
  const name = net.slice(net.lastIndexOf("/") + 1);
  if (diffPartnerOnBoard(board, net) !== undefined) return true;
  if (/^USB/i.test(name)) return /^USB\d*_?D[PMN+-]$|^USB.*_[PN]$/i.test(name);
  if (/^(HDMI|MIPI|DSI|CSI|PCIE|LVDS|ETH|RGMII|RMII|SGMII|DDR|SDIO)/i.test(name)) return true;
  return /CLK/i.test(name) && !/^(SWCLK|TCK|JTCK)$|CLK_?EN|EN_?CLK/i.test(name);
}

/**
 * What a track on a poured outer layer should keep out from under (see MultiLayerRequest.guard): the
 * fast signals already routed on the other layers, other than `net`'s own. A cell within the reach
 * of one costs as much as a 3 mm detour, so a route on the pour crosses under a fast signal only
 * where it must (and then straight across), and never runs along under one.
 */
function planeGuard(board: Board, net: string, items: CopperItem[], width: number): MultiLayerRequest["guard"] {
  const poured = pouredLayers(board, net);
  if (!poured.length) return undefined;
  const fast = items.filter((it) => it.item.kind === "track" && it.item.net !== net && ![...it.layers].some((l) => poured.includes(l)) && isFastNet(board, it.item.net));
  if (!fast.length) return undefined;
  // The slot a track cuts is the track and the pour's clearance on either side: kept clear of the
  // fast signal's copper (cells are a route's centre line, so half its width more).
  const clearance = Math.max(0, ...board.zones.filter((z) => !z.keepout && z.layers.some((l) => poured.includes(l))).map((z) => z.clearance));
  return { layers: poured, items: fast, reach: clearance + width / 2 + 0.05, cost: 30 };
}

/**
 * Where a fast signal (isFastNet) crosses a slot in the pour on the layer next to it: a track of
 * another net on that pour's layer, under it: its slot (the track and the pour's clearance round it)
 * comes within `extra` mm of the signal's copper. On a two-layer board with a
 * ground pour on one side, each is a place where the signal's return current has to go round.
 * KiCad's DRC has no such check.
 */
export function planeSlotCrossings(board: Board, extra = 0.05): Array<{ net: string; layer: string; slotNet: string; slotLayer: string; at: Point; signal: string; slot: string }> {
  const out: Array<{ net: string; layer: string; slotNet: string; slotLayer: string; at: Point; signal: string; slot: string }> = [];
  const outer = ["F.Cu", "B.Cu"].filter((l) => board.copperLayers.includes(l));
  for (const t of board.tracks) {
    if (!outer.includes(t.layer) || !isFastNet(board, t.net)) continue;
    // The pour on the other outer layer (two layers), or next to it: what it is referenced to.
    const below = outer.find((l) => l !== t.layer);
    if (!below || board.copperLayers.length > 2) continue;
    const pour = board.zones.find((z) => !z.keepout && z.net && z.net !== t.net && z.layers.includes(below) && pouredLayers(board, t.net).includes(below));
    if (!pour) continue;
    for (const o of board.tracks) {
      if (o.layer !== below || o.net === pour.net || o.net === t.net) continue;
      const at = segmentsMeet(t.start, t.end, o.start, o.end, t.width / 2 + o.width / 2 + pour.clearance + extra);
      if (at) out.push({ net: t.net, layer: t.layer, slotNet: o.net, slotLayer: below, at, signal: t.uuid, slot: o.uuid });
    }
  }
  return out;
}

/** Where segments a–b and c–d come within `d` of each other (a point between them), if they do. */
function segmentsMeet(a: Point, b: Point, c: Point, d: Point, within: number): Point | undefined {
  const near = (p: Point, q: Point, r: Point) => {
    const dx = r.x - q.x, dy = r.y - q.y, l = dx * dx + dy * dy;
    const u = l ? Math.max(0, Math.min(1, ((p.x - q.x) * dx + (p.y - q.y) * dy) / l)) : 0;
    return { x: q.x + u * dx, y: q.y + u * dy };
  };
  const o = (p: Point, q: Point, r: Point) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  if (o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0) {
    // They cross: where.
    const den = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
    const u = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / den;
    return { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y) };
  }
  let best: { d: number; p: Point } | undefined;
  for (const [p, q, r] of [[a, c, d], [b, c, d], [c, a, b], [d, a, b]] as const) {
    const m = near(p, q, r), dist = Math.hypot(p.x - m.x, p.y - m.y);
    if (!best || dist < best.d) best = { d: dist, p: { x: (p.x + m.x) / 2, y: (p.y + m.y) / 2 } };
  }
  return best && best.d < within ? best.p : undefined;
}

/** Outer layers that another net pours over at least half the board: tracks there cut the pour up. */
export function pouredLayers(board: Board, net: string): string[] {
  const xs = board.outline.flatMap((o) => o.points);
  if (!xs.length) return [];
  const bw = Math.max(...xs.map((p) => p.x)) - Math.min(...xs.map((p) => p.x));
  const bh = Math.max(...xs.map((p) => p.y)) - Math.min(...xs.map((p) => p.y));
  const area = (pts: Point[]) => Math.abs(pts.reduce((a, p, i) => a + p.x * pts[(i + 1) % pts.length]!.y - pts[(i + 1) % pts.length]!.x * p.y, 0)) / 2;
  const out = new Set<string>();
  for (const z of board.zones) if (!z.keepout && z.net && z.net !== net && area(z.outline) >= 0.5 * bw * bh) for (const l of z.layers) if (!/^In\d+\.Cu$/.test(l)) out.add(l);
  return board.copperLayers.filter((l) => out.has(l));
}

/**
 * Copper layers a net's tracks may use: all but the plane layers of other nets (a pour covering
 * at least half the board on a layer that carries nothing else of note, like In1.Cu = GND).
 */
export function routingLayers(board: Board, net: string): string[] {
  // The board's extent; one with no outline yet (a design block) spans its parts and pours.
  let xs = board.outline.flatMap((o) => o.points);
  if (!xs.length) xs = [...board.footprints.map((f) => f.at), ...board.zones.filter((z) => !z.keepout).flatMap((z) => z.outline)];
  if (!xs.length) return board.copperLayers;
  const bw = Math.max(...xs.map((p) => p.x)) - Math.min(...xs.map((p) => p.x));
  const bh = Math.max(...xs.map((p) => p.y)) - Math.min(...xs.map((p) => p.y));
  const area = (pts: Point[]) => Math.abs(pts.reduce((a, p, i) => a + p.x * pts[(i + 1) % pts.length]!.y - pts[(i + 1) % pts.length]!.x * p.y, 0)) / 2;
  const planes = new Set<string>();
  for (const z of board.zones) {
    if (z.keepout || !z.net || z.net === net || area(z.outline) < 0.5 * bw * bh) continue;
    // Only inner layers: outer pours (a GND flood around parts) still take tracks.
    for (const l of z.layers) if (/^In\d+\.Cu$/.test(l)) planes.add(l);
  }
  const out = board.copperLayers.filter((l) => !planes.has(l));
  return out.length ? out : board.copperLayers;
}

/**
 * "Route all": every connection in turn (see autorouteConnection), then one round of rip-up and
 * reroute: a connection that failed may lift one of the routes made before it nearby, take the
 * room, and route the lifted one again; that is kept only if both succeed.
 *
 * `deadline` (a routeClock time): no connection is started after it, and the rip-up round is cut
 * short; what is not routed by then stays unrouted. The routes made are kept.
 */
export function autorouteAll(board: Board, rules: DesignRules, connections: Array<{ from: Point; to: Point; net: string }>, deadline = Infinity): Array<MultiLayerRoute | undefined> {
  const before = { stopAt, pooling };
  stopAt = Math.min(stopAt, deadline);
  pooling = true;
  try {
    const first = routeAll(board, rules, connections, deadline, true);
    // Differential pairs go first, each as one, and stay: on a crowded connector that can shut in a
    // pin the pair's two nets routed apart leave room for (a USB-C CC pin among the D+/D- pads, whose
    // duplicated pads then need vias to cross). Then the board is routed again with its pairs apart, and
    // whichever routes more is kept: routing pairs as pairs never routes less than before.
    if (first.every(Boolean) || clock() > deadline || !pairConnections(board, connections).length) return first;
    const apart = routeAll(board, rules, connections, deadline, false);
    return apart.filter(Boolean).length > first.filter(Boolean).length ? apart : first;
  } finally {
    stopAt = before.stopAt;
    pooling = before.pooling;
    if (!pooling) pool = undefined;
  }
}

function routeAll(board: Board, rules: DesignRules, connections: Array<{ from: Point; to: Point; net: string }>, deadline: number, pairs: boolean): Array<MultiLayerRoute | undefined> {
  const late = () => clock() > deadline;
  const base = copperItems(board);
  const routes: Array<MultiLayerRoute | undefined> = [];
  const made = new Map<number, CopperItem[]>();
  trace?.begin?.(connections);
  if (trace) {
    // Every change to the copper put down, as it happens.
    const t = trace;
    const set = made.set.bind(made);
    const del = made.delete.bind(made);
    made.set = (k, v) => (t.placed?.(k, v), set(k, v));
    made.delete = (k) => (made.has(k) && t.lifted?.(k), del(k));
    made.clear = () => [...made.keys()].forEach((k) => made.delete(k));
  }
  const all = () => plus(base, [...made.values()].flat());
  const itemsOf = (r: MultiLayerRoute, net: string): CopperItem[] => {
    const cls = netClassOf(rules, net);
    return [
      ...r.runs.map((run) => itemOf(net, run.layer, run.points, run.width ?? cls.trackWidth)),
      ...r.vias.map((v): CopperItem => {
        const h = cls.viaDiameter / 2;
        return { shapes: [{ kind: "seg", a: v, b: v, r: h }], layers: new Set(board.copperLayers), item: { kind: "via", net, description: `Via [${net}]` }, box: { x0: v.x - h, y0: v.y - h, x1: v.x + h, y1: v.y + h } };
      }),
    ];
  };
  // Differential pairs first, each as one (autoroutePair). They stay as they are: lifting one to make
  // room would bring it back as two separate routes. What doesn't fit as a pair is routed apart below.
  const fixed = new Set<number>();
  for (const pr of pairs ? pairConnections(board, connections) : []) {
    if (late()) break;
    const cn = connections[pr.n]!;
    const r = autoroutePair(board, rules, connections[pr.p]!, pr.flip ? { from: cn.to, to: cn.from, net: cn.net } : cn, all());
    if (!r) continue;
    routes[pr.p] = r.p;
    routes[pr.n] = r.n;
    made.set(pr.p, itemsOf(r.p, connections[pr.p]!.net));
    made.set(pr.n, itemsOf(r.n, cn.net));
    fixed.add(pr.p);
    fixed.add(pr.n);
  }
  // Then fast signals, before what might cut the plane under them (planeGuard), then the rest. On a
  // board without a pour there is no plane to guard, and the usual order routes more.
  const order = connections.map((_, i) => i);
  if (pouredLayers(board, "").length) order.sort((a, b) => Number(isFastNet(board, connections[b]!.net)) - Number(isFastNet(board, connections[a]!.net)));
  for (const i of order) {
    const c = connections[i]!;
    if (late() || routes[i]) continue;
    const r = autorouteConnection(board, rules, c, all());
    routes[i] = r;
    if (r) made.set(i, itemsOf(r, c.net));
  }
  const near = (r: MultiLayerRoute, p: Point) => Math.min(...r.runs.flatMap((run) => run.points.map((q) => Math.hypot(q.x - p.x, q.y - p.y))));
  connections.forEach((c, i) => {
    if (routes[i] || late()) return;
    // One that cannot be made on an empty board (a pad shut inside a keep-out) is not helped by
    // lifting other routes: say so at once, without trying.
    // (Through any pad of its two pieces, as it would be routed: the nearest pair may be shut in.)
    if (!autorouteConnection(board, rules, c, base)) return;
    const others = [...made.keys()].filter((j) => !fixed.has(j)).sort((a, b) => Math.min(near(routes[a]!, c.from), near(routes[a]!, c.to)) - Math.min(near(routes[b]!, c.from), near(routes[b]!, c.to))).slice(0, 4);
    for (const j of others) {
      const lifted = made.get(j)!;
      made.delete(j);
      const ri = autorouteConnection(board, rules, c, all());
      if (ri) {
        made.set(i, itemsOf(ri, c.net));
        // The lifted one may join its net through any of its pads (as at first): the way it went
        // is now taken.
        const rj = autorouteConnection(board, rules, connections[j]!, all());
        if (rj) {
          routes[i] = ri;
          routes[j] = rj;
          made.set(j, itemsOf(rj, connections[j]!.net));
          return;
        }
        made.delete(i);
      }
      made.set(j, lifted);
    }
    // Then everything routed close to its ends at once, rerouted after it in the original order.
    const crowd = [...made.keys()].filter((j) => !fixed.has(j) && Math.min(near(routes[j]!, c.from), near(routes[j]!, c.to)) < 3);
    if (crowd.length < 2) return;
    const saved = new Map(crowd.map((j) => [j, made.get(j)!]));
    for (const j of crowd) made.delete(j);
    const ri = autorouteConnection(board, rules, c, all());
    if (ri) {
      made.set(i, itemsOf(ri, c.net));
      const again = new Map<number, MultiLayerRoute>();
      for (const j of crowd) {
        const rj = autorouteConnection(board, rules, connections[j]!, all());
        if (!rj) break;
        again.set(j, rj);
        made.set(j, itemsOf(rj, connections[j]!.net));
      }
      if (again.size === crowd.length) {
        routes[i] = ri;
        for (const [j, rj] of again) routes[j] = rj;
        return;
      }
      made.delete(i);
      for (const j of again.keys()) made.delete(j);
    }
    for (const [j, it] of saved) made.set(j, it);
  });

  // Negotiated rip-up for what is still open (crossings): the way it would take if the routes made
  // so far cost something to cross shows which of them are in its way. Those are lifted, it is
  // routed, and they are routed again; one that can't be then waits its own turn. Where routes were
  // fought over, crossing costs more the next time (history), so two connections don't take turns
  // forever. It ends on the best state seen: never with fewer connections routed, and as it started
  // when it routed none more.
  {
    const history = new Map<string, Float32Array>();
    const grid = makeGrid(board, 0.1);
    const cellCount = grid ? grid.W * grid.H : 0;
    const count = () => routes.filter(Boolean).length;
    let best = { n: count(), routes: [...routes], made: new Map(made) };
    const queue = connections.map((_, i) => i).filter((i) => !routes[i]);
    // It stops when it has gone a while without routing more than its best (connections taking turns).
    const patience = 2 * queue.length + 4;
    // Two connections that have each lifted the other want the same room: they would take turns for
    // ever, so neither lifts the other again.
    const lifts = new Set<string>();
    // A connection with no way even through other routes has none later either (the walls don't move).
    const walled = new Set<number>();
    let sinceBest = 0;
    for (let step = 0; queue.length && step < NEGOTIATE.steps && sinceBest <= patience && !late(); step++, sinceBest++) {
      const i = queue.shift()!;
      if (routes[i] || walled.has(i)) continue;
      const c = connections[i]!;
      const hard = plus(base, [...made].filter(([j]) => fixed.has(j)).flatMap(([, its]) => its));
      const soft = [...made].filter(([j]) => !fixed.has(j)).flatMap(([j, its]) => its.map((it) => ({ it, idx: j })));
      const way = crossings(board, rules, c, hard, soft, history);
      if (!way) walled.add(i);
      if (!way || !way.victims.size || way.victims.size > NEGOTIATE.victims) continue;
      if ([...way.victims].some((v) => lifts.has(`${v}>${i}`) && lifts.has(`${i}>${v}`))) continue;
      for (const v of way.victims) lifts.add(`${i}>${v}`);
      // Fought over: the next way through here costs more.
      for (const [l, k] of way.cells) {
        let h = history.get(l);
        if (!h) history.set(l, (h = new Float32Array(cellCount)));
        h[k]! += NEGOTIATE.history;
      }
      const lifted = [...way.victims].map((v) => ({ v, route: routes[v]!, items: made.get(v)! }));
      for (const { v } of lifted) {
        made.delete(v);
        routes[v] = undefined;
      }
      const ri = autorouteConnection(board, rules, c, all());
      if (!ri) {
        for (const { v, route, items } of lifted) {
          routes[v] = route;
          made.set(v, items);
        }
        continue;
      }
      routes[i] = ri;
      made.set(i, itemsOf(ri, c.net));
      for (const { v } of lifted) {
        const rv = autorouteConnection(board, rules, connections[v]!, all());
        if (rv) {
          routes[v] = rv;
          made.set(v, itemsOf(rv, connections[v]!.net));
        } else queue.push(v);
      }
      if (count() > best.n) {
        best = { n: count(), routes: [...routes], made: new Map(made) };
        sinceBest = 0;
      }
    }
    // The best state, which is where it started unless it routed more: routes lifted and routed again
    // without a gain stay as they were.
    routes.length = 0;
    routes.push(...best.routes);
    made.clear();
    for (const [j, its] of best.made) made.set(j, its);
  }

  // Last, connections that got through but the long way round: the routes in the way of the path
  // each would take on an empty board are lifted, it is routed first, and they are routed again.
  // Kept only when everything still routes and the track in total got shorter.
  const length = (r: MultiLayerRoute) => r.runs.reduce((s, run) => s + run.points.slice(1).reduce((t, p, k) => t + Math.hypot(p.x - run.points[k]!.x, p.y - run.points[k]!.y), 0), 0);
  const direct = (i: number) => Math.hypot(connections[i]!.from.x - connections[i]!.to.x, connections[i]!.from.y - connections[i]!.to.y);
  const isLong = (i: number) => !!routes[i] && length(routes[i]!) > REROUTE.ratio * direct(i) && length(routes[i]!) - direct(i) > REROUTE.excess;
  const excess = (i: number) => length(routes[i]!) - direct(i);
  const queue = connections.map((_, i) => i).filter((i) => !fixed.has(i) && isLong(i)).sort((p, q) => excess(q) - excess(p));
  // A route lifted to make room may come back long itself: it is then tried in its turn. Every change
  // kept makes the total shorter, so this ends; `most` bounds the work all the same.
  for (let tries = 0; queue.length && tries < REROUTE.most; tries++) {
    const i = queue.shift()!;
    if (!isLong(i)) continue;
    const c = connections[i]!;
    const was = length(routes[i]!);
    const alone = autorouteConnection(board, rules, c, base, false);
    if (!alone || length(alone) > REROUTE.gain * was) continue;
    const cls = netClassOf(rules, c.net);
    const crosses = (theirs: CopperItem[]) =>
      alone.runs.some((run) => run.points.slice(1).some((p, k) => trackConflicts(theirs, rules, { a: run.points[k]!, b: p, width: run.width ?? cls.trackWidth, layer: run.layer, net: c.net }).length > 0)) ||
      alone.vias.some((v) => board.copperLayers.some((l) => trackConflicts(theirs, rules, { a: v, b: v, width: cls.viaDiameter, layer: l, net: c.net }).length > 0));
    const inWay = [...made.keys()].filter((j) => j !== i && crosses(made.get(j)!));
    if (inWay.some((j) => fixed.has(j))) continue;
    if (!inWay.length || inWay.length > REROUTE.lift) continue;
    const lifted = [i, ...inWay];
    const saved = new Map(lifted.map((j) => [j, made.get(j)!]));
    const before = lifted.reduce((s, j) => s + length(routes[j]!), 0);
    for (const j of lifted) made.delete(j);
    const again = new Map<number, MultiLayerRoute>();
    for (const j of lifted) {
      const rj = autorouteConnection(board, rules, connections[j]!, all(), false);
      if (!rj) break;
      again.set(j, rj);
      made.set(j, itemsOf(rj, connections[j]!.net));
    }
    const after = [...again.values()].reduce((s, r) => s + length(r), 0);
    if (again.size === lifted.length && after < before - 1) {
      for (const [j, rj] of again) routes[j] = rj;
      for (const j of inWay) if (isLong(j) && !queue.includes(j)) queue.push(j);
      continue;
    }
    for (const j of again.keys()) made.delete(j);
    for (const [j, it] of saved) made.set(j, it);
  }
  return routes;
}

/**
 * When a routed connection is tried again: more than `ratio` times the straight line and `excess` mm
 * over it, if alone on the board it would take under `gain` of that. At most `most` connections,
 * each lifting at most `lift` others.
 */
const REROUTE = { ratio: 2, excess: 8, gain: 0.7, most: 16, lift: 5 };

/**
 * Stitching vias for `net`: on a grid `pitch` mm apart (default 2), over `area` (default the net's
 * pours), wherever the net's filled copper covers the via's whole ring on two copper layers or more,
 * so each via joins its pours on those layers. Each keeps every clearance a routed via keeps (other
 * nets' copper, holes, pads, no-via areas). Fill the zones first; refill after adding them.
 */
export function stitchVias(board: Board, rules: DesignRules, net: string, opts: { area?: { x0: number; y0: number; x1: number; y1: number }; pitch?: number } = {}): Point[] {
  const fills = board.zones.filter((z) => !z.keepout && z.net === net).flatMap((z) => z.fills);
  if (new Set(fills.map((f) => f.layer)).size < 2) return [];
  const cls = netClassOf(rules, net);
  const pitch = Math.max(opts.pitch ?? 2, cls.viaDiameter + (rules.minHoleToHole ?? 0.25));
  const pts = fills.flatMap((f) => f.points);
  const box = opts.area ?? { x0: Math.min(...pts.map((q) => q.x)), y0: Math.min(...pts.map((q) => q.y)), x1: Math.max(...pts.map((q) => q.x)), y1: Math.max(...pts.map((q) => q.y)) };
  const fits = viaInFill(board, rules, net, fills);
  const out: Point[] = [];
  // The grid is centred in the area, so its margins match.
  const nx = Math.floor((box.x1 - box.x0) / pitch), ny = Math.floor((box.y1 - box.y0) / pitch);
  const ox = box.x0 + (box.x1 - box.x0 - nx * pitch) / 2, oy = box.y0 + (box.y1 - box.y0 - ny * pitch) / 2;
  for (let iy = 0; iy <= ny; iy++)
    for (let ix = 0; ix <= nx; ix++) {
      const v = { x: Math.round((ox + ix * pitch) * 1e4) / 1e4, y: Math.round((oy + iy * pitch) * 1e4) / 1e4 };
      if (fits(v, out)) out.push(v);
    }
  return out;
}

/**
 * Whether a via of `net` fits at a point: its whole ring in the net's filled copper (`fills`) on two
 * copper layers or more, so it joins them, and every clearance a routed via keeps (other nets' copper,
 * holes, pads, no-via areas), from the board's items and from the vias `placed` so far.
 */
function viaInFill(board: Board, rules: DesignRules, net: string, fills: Array<{ layer: string; points: Point[] }>) {
  const cls = netClassOf(rules, net);
  const r = cls.viaDiameter / 2;
  const items = copperItems(board).filter((it) => it.item.kind !== "zone");
  // The ring is covered where its centre and eight points round its edge are in the fill.
  const ring = (v: Point) => [v, ...Array.from({ length: 8 }, (_, k) => ({ x: v.x + r * Math.cos((k * Math.PI) / 4), y: v.y + r * Math.sin((k * Math.PI) / 4) }))];
  const covers = (v: Point) => new Set(fills.filter((f) => ring(v).every((q) => insidePolygon(f.points, q))).map((f) => f.layer)).size >= 2;
  return (v: Point, placed: Point[]) =>
    covers(v) &&
    !inNoViaArea(board, v, r) &&
    holesClear(board, rules, v, { size: cls.viaDiameter, drill: cls.viaDrill }, placed) &&
    holeClearOfCopper(items, rules, v, cls.viaDrill, net) &&
    viaOffPads(items, v, r) &&
    !board.copperLayers.some((l) => trackConflicts(items, rules, { a: v, b: v, width: cls.viaDiameter, layer: l, net }).length);
}

/**
 * A via fence along `net`: vias of `fenceNet` (the ground) on both sides of each of the net's tracks,
 * `offset` mm from its centre line and about `pitch` mm apart along it, wherever `fenceNet`'s filled
 * copper covers the via on two copper layers or more, so each joins the ground on both. The default
 * offset puts the via's ring just past the gap the ground's pour leaves round the track on its layer
 * (the larger of the clearances); the default pitch is 1.5 mm (under a tenth of a wavelength to about
 * 10 GHz on FR4). Each keeps the clearances a routed via keeps, so the
 * fence breaks where something else is in the way. Fill the zones first; refill after adding them.
 */
export function fenceVias(board: Board, rules: DesignRules, net: string, fenceNet: string, opts: { pitch?: number; offset?: number } = {}): Point[] {
  const fills = board.zones.filter((z) => !z.keepout && z.net === fenceNet).flatMap((z) => z.fills);
  if (new Set(fills.map((f) => f.layer)).size < 2) return [];
  const track = netClassOf(rules, net), via = netClassOf(rules, fenceNet);
  const pitch = Math.max(opts.pitch ?? 1.5, via.viaDiameter + (rules.minHoleToHole ?? 0.25));
  const fits = viaInFill(board, rules, fenceNet, fills);
  const out: Point[] = [];
  for (const t of board.tracks.filter((x) => x.net === net)) {
    const dx = t.end.x - t.start.x, dy = t.end.y - t.start.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    // The ground's pour on the track's layer stands its own clearance off the track (often more than
    // the class's): the via's ring goes past that, into the fill, with a little over for the fill's
    // polygon edge. Rounded up to 0.05 mm.
    const gap = Math.max(track.clearance, via.clearance, ...board.zones.filter((z) => !z.keepout && z.net === fenceNet && z.layers.includes(t.layer)).map((z) => z.clearance));
    const offset = opts.offset ?? Math.ceil(Math.round((t.width / 2 + gap + via.viaDiameter / 2 + 0.02) * 1e6) / 1e6 * 20) / 20;
    const nx = -dy / len, ny = dx / len;
    const n = Math.max(1, Math.round(len / pitch));
    for (let k = 0; k <= n; k++)
      for (const side of [1, -1]) {
        const v = { x: Math.round((t.start.x + (dx * k) / n + side * offset * nx) * 1e4) / 1e4, y: Math.round((t.start.y + (dy * k) / n + side * offset * ny) * 1e4) / 1e4 };
        // Where two tracks meet, their fences meet too: one via where both would put one.
        if (out.some((o) => Math.hypot(o.x - v.x, o.y - v.y) < pitch * 0.6)) continue;
        if (fits(v, out)) out.push(v);
      }
  }
  return out;
}

/**
 * Pieces of a poured net that the pour doesn't reach (an SMD pad hemmed in by tracks on its own
 * layer, a cut-off fill island): for each, a short track from one of its pads to a via that lands
 * in the net's fill on another layer, as a designer stitches them. Refill the zones afterwards.
 * `deadline` (a routeClock time): no piece is started after it, and the pieces left stay apart.
 */
export function stitchToPours(board: Board, rules: DesignRules, net: string, deadline?: number): MultiLayerRoute[] {
  const fills = board.zones.filter((z) => !z.keepout && z.net === net).flatMap((z) => z.fills);
  if (!fills.length) return [];
  const islands = netIslands(board, net);
  if (islands.length < 2) return [];
  const cls = netClassOf(rules, net);
  const r = cls.viaDiameter / 2;
  const items = copperItems(board).filter((it) => it.item.kind !== "zone");
  // The biggest piece is the one the others join.
  const main = islands.reduce((a, b) => (b.length > a.length ? b : a));
  const out: MultiLayerRoute[] = [];
  const placed: CopperItem[] = [];
  const viaOk = (v: Point, layer: string, others: CopperItem[]) =>
    fills.some((f) => f.layer !== layer && insidePolygon(f.points, v)) &&
    !inNoViaArea(board, v, cls.viaDiameter / 2) &&
    holesClear(board, rules, v, { size: cls.viaDiameter, drill: cls.viaDrill }, out.flatMap((o) => o.vias)) &&
    holeClearOfCopper(others, rules, v, cls.viaDrill, net) &&
    viaOffPads(others, v, r) &&
    !board.copperLayers.some((l) => trackConflicts(others, rules, { a: v, b: v, width: cls.viaDiameter, layer: l, net }).length);
  for (const isl of islands) {
    if (isl === main) continue;
    if (clock() > (deadline ?? Infinity)) break;
    const pads = isl.flatMap((q) => (q.kind === "pad" ? board.footprints.flatMap((f) => f.pads).filter((p) => p.net === net && Math.hypot(p.at.x - q.at.x, p.at.y - q.at.y) < 1e-6) : []));
    const others = [...items, ...placed];
    let best: { points: Point[]; via: Point; layer: string; d: number } | undefined;
    // A straight track to a via just beside a pad.
    for (const pad of pads) {
      const b = viaBeside(board, pad, cls, rules, net, others, (v, layer) => viaOk(v, layer, others), board.copperLayers, best?.d);
      if (b) best = b;
    }
    // Else a routed track to the nearest free spots in the pour.
    if (!best)
      for (const pad of pads) {
        const layer = pad.layers.find((l) => board.copperLayers.includes(l));
        if (!layer || pad.layers.length > 3) continue;
        const spots: Array<{ v: Point; d: number }> = [];
        for (let dy = -5; dy <= 5; dy += 0.5)
          for (let dx = -5; dx <= 5; dx += 0.5) {
            const d = Math.hypot(dx, dy);
            if (d > 5 || d < 0.8) continue;
            spots.push({ v: { x: pad.at.x + dx, y: pad.at.y + dy }, d });
          }
        spots.sort((p, q) => p.d - q.d);
        let tried = 0;
        for (const { v, d } of spots) {
          if (best && d >= best.d) break;
          if (tried >= 8) break;
          if (!viaOk(v, layer, others)) continue;
          tried++;
          const route = routeWithVias(board, rules, { from: pad.at, to: v, net, width: cls.trackWidth, via: { size: 0, drill: 0 }, layers: [layer], fromLayers: [layer], toLayers: [layer] }, others, false);
          if (route?.runs[0]) best = { points: route.runs[0].points, via: v, layer, d };
        }
      }
    let route: MultiLayerRoute | undefined = best && { runs: [{ layer: best.layer, points: best.points }], vias: [best.via] };
    // Else no pour is in reach: route it to the nearest pad of the main piece instead.
    if (!route) {
      const targets = main.filter((q) => q.kind === "pad");
      const pairs = pads.flatMap((p) => targets.map((t) => ({ from: p.at, to: t.at, d: Math.hypot(p.at.x - t.at.x, p.at.y - t.at.y) }))).sort((a, b) => a.d - b.d).slice(0, 4);
      for (const pr of pairs) if ((route = autorouteConnection(board, rules, { from: pr.from, to: pr.to, net }, others, false))) break;
    }
    if (route) {
      out.push(route);
      for (const v of route.vias) placed.push({ shapes: [{ kind: "seg", a: v, b: v, r }], layers: new Set(board.copperLayers), item: { kind: "via", net, description: `Via [${net}]` }, box: { x0: v.x - r, y0: v.y - r, x1: v.x + r, y1: v.y + r } });
      for (const run of route.runs) placed.push(itemOf(net, run.layer, run.points, run.width ?? cls.trackWidth));
    }
  }
  return out;
}

/**
 * The nearest via spot beside an SMD pad (with the straight track to it) that `ok` accepts, closer
 * than `within`, tried in `turns` directions round the pad.
 */
function viaBeside(board: Board, pad: Pad, cls: { trackWidth: number }, rules: DesignRules, net: string, others: CopperItem[], ok: (v: Point, layer: string) => boolean, copper: string[], within = Infinity, turns = 16, trackOk: (a: Point, b: Point) => boolean = () => true): { points: Point[]; via: Point; layer: string; d: number } | undefined {
  const layer = pad.layers.find((l) => copper.includes(l));
  if (!layer || pad.type !== "smd") return undefined; // through-hole pads reach every layer's pour already
  let best: { points: Point[]; via: Point; layer: string; d: number } | undefined;
  // From just off the pad outwards (`ok` keeps the via's ring off every pad: see viaOffPads).
  const reach = Math.min(pad.size.x, pad.size.y) / 2 + 0.05;
  for (let k = 0; k < turns; k++) {
    const a = (k * 2 * Math.PI) / turns;
    for (let step = 0; step < 30; step++) {
      const d = reach + step * 0.1;
      if (d >= (best?.d ?? within)) break;
      const v = { x: pad.at.x + Math.cos(a) * d, y: pad.at.y + Math.sin(a) * d };
      if (padHas(pad, v) || !ok(v, layer)) continue;
      // Not through an area that keeps tracks out (a sensor's own, under its body).
      if (!trackOk(pad.at, v) || inNoTrackArea(board, pad.at, v, cls.trackWidth, layer) || trackConflicts(others, rules, { a: pad.at, b: v, width: cls.trackWidth, layer, net }).length) continue;
      best = { points: [pad.at, v], via: v, layer, d };
      break;
    }
  }
  return best;
}

/** A pad's copper box on the board (its rotation included). */
function copperBox(pad: Pad) {
  const bs = padShapes(pad).map(shapeBox);
  return { x0: Math.min(...bs.map((b) => b.x0)), y0: Math.min(...bs.map((b) => b.y0)), x1: Math.max(...bs.map((b) => b.x1)), y1: Math.max(...bs.map((b) => b.y1)) };
}

/**
 * Which way a fine-pitch pin leaves its footprint: along the pad's long side, away from the
 * footprint's middle (a square pad: along the nearer axis).
 */
function outward(fp: Board["footprints"][number], pad: Pad): Point {
  const b = copperBox(pad);
  const w = b.x1 - b.x0, h = b.y1 - b.y0;
  const dx = pad.at.x - fp.at.x, dy = pad.at.y - fp.at.y;
  const across = w > 1.2 * h ? true : h > 1.2 * w ? false : Math.abs(dx) >= Math.abs(dy);
  return across ? { x: Math.sign(dx) || 1, y: 0 } : { x: 0, y: Math.sign(dy) || 1 };
}

/** Whether a circle of radius r at c touches a box. */
function circleHitsBox(c: Point, r: number, b: { x0: number; y0: number; x1: number; y1: number }) {
  return Math.hypot(Math.max(0, b.x0 - c.x, c.x - b.x1), Math.max(0, b.y0 - c.y, c.y - b.y1)) < r;
}

/**
 * The straight ways out of a footprint's fine-pitch pins of other nets than `net` (each pin with
 * another within 1 mm, not an exposed pad): from the pin outwards, away from the footprint's middle
 * (see outward), 1.5 mm past its copper, as wide as the pin's track with its net's clearance on
 * each side. A fan-out via kept out of them leaves those pins their escape.
 */
function escapeLanes(fp: Board["footprints"][number], net: string, rules: DesignRules) {
  // Each lane is the room the pin's own track takes, with its clearance, from the pin's middle out.
  const lanes: Array<{ x0: number; y0: number; x1: number; y1: number; pad: Pad }> = [];
  const area = (o: Pad) => o.size.x * o.size.y;
  for (const q of fp.pads) {
    if (!q.net || q.net === net || q.type !== "smd") continue;
    const near = fp.pads.filter((o) => o !== q && Math.hypot(o.at.x - q.at.x, o.at.y - q.at.y) < 1).map(area).sort((a, b) => a - b);
    if (!near.length) continue;
    // An exposed pad is four times the usual pad beside it or more (the middle one of them: a pin's are
    // the pins on either side, an exposed pad's its thermal vias). Not against the part's smallest pad:
    // beside a thermal via's, every pin would look like an exposed pad and keep no way out.
    if (area(q) >= 4 * near[Math.floor(near.length / 2)]!) continue;
    const c = netClassOf(rules, q.net);
    const t = c.clearance + c.trackWidth / 2;
    const b = copperBox(q);
    const u = outward(fp, q);
    const reach = 1.5;
    if (u.x) lanes.push({ ...(u.x > 0 ? { x0: q.at.x, x1: b.x1 + reach } : { x0: b.x0 - reach, x1: q.at.x }), y0: q.at.y - t, y1: q.at.y + t, pad: q });
    else lanes.push({ ...(u.y > 0 ? { y0: q.at.y, y1: b.y1 + reach } : { y0: b.y0 - reach, y1: q.at.y }), x0: q.at.x - t, x1: q.at.x + t, pad: q });
  }
  return lanes;
}

/**
 * The exposed pad a pin can be joined to inside its own footprint: the largest SMD pad of the same
 * net on the same layer, at least four times the pin's area, within 1 mm of it (a QFN's or SON's
 * thermal pad beside its ground pins).
 */
function exposedPadFor(fp: Board["footprints"][number], pad: Pad, layer: string): Pad | undefined {
  const area = (q: Pad) => q.size.x * q.size.y;
  const a = copperBox(pad);
  let best: Pad | undefined;
  for (const q of fp.pads) {
    if (q === pad || q.net !== pad.net || q.type !== "smd" || !q.layers.includes(layer) || area(q) < 4 * area(pad)) continue;
    const b = copperBox(q);
    const gap = Math.hypot(Math.max(0, b.x0 - a.x1, a.x0 - b.x1), Math.max(0, b.y0 - a.y1, a.y0 - b.y1));
    if (gap < 1 && (!best || area(q) > area(best))) best = q;
  }
  return best;
}

/**
 * Before routing, as designers fan out the ground pins of fine-pitch parts: each SMD pad of a
 * poured net that has another pad within 1 mm (QFP, QFN, connector contacts) and nothing on it
 * yet gets a via beside it into the net's zone on another layer, so signal routes can't hem it in.
 * With `every`, every SMD pad of the net does (a power plane: its pins take vias into it, not tracks).
 * A via beside a fine-pitch pin takes the way out of the pins on either side of it, so two kinds of
 * pin take a short track instead: one beside an exposed pad of its net in its own footprint goes
 * straight into that pad, and one next to a pin of its net that is fanned out already joins it.
 * Each track is the net's width, but no wider than its pin. `perPad` vias (for a current, see
 * viasForCurrent) go side by side at pads at least a via wide with no pin beside them, where there
 * is room; other pads get one.
 */
export function fanoutPours(board: Board, rules: DesignRules, net: string, every = false, perPad = 1): MultiLayerRoute[] {
  const zones = board.zones.filter((z) => !z.keepout && z.net === net);
  if (!zones.length) return [];
  const cls = netClassOf(rules, net);
  const r = cls.viaDiameter / 2;
  const items = copperItems(board).filter((it) => it.item.kind !== "zone");
  const out: MultiLayerRoute[] = [];
  const placed: CopperItem[] = [];
  const used = (p: Point) => board.tracks.some((t) => t.net === net && (Math.hypot(t.start.x - p.x, t.start.y - p.y) < 1e-3 || Math.hypot(t.end.x - p.x, t.end.y - p.y) < 1e-3));
  for (const fp of board.footprints) {
    // Pins with their own way to the zone (a via, or a track into the exposed pad or to such a pin), and
    // pins joined to a pin of their net that has none yet (it takes the via for both).
    const fanned = new Set<Pad>();
    const joined = new Set<Pad>();
    for (const pad of fp.pads) {
      if (pad.net !== net || pad.type !== "smd" || used(pad.at)) continue;
      if (!every && !fp.pads.some((q) => q !== pad && Math.hypot(q.at.x - pad.at.x, q.at.y - pad.at.y) < 1)) continue;
      const others = [...items, ...placed];
      // A short straight track on the pin's layer, no wider than the pin, where it clears everything.
      const layer = pad.layers.find((l) => board.copperLayers.includes(l));
      // As wide as the class asks, but no wider than the pin: a stub as wide as a current's class (2 mm
      // for 4 A) clears nothing beside a small pad, and the via, not the stub, carries it into the plane.
      const width = Math.min(cls.trackWidth, pad.size.x, pad.size.y);
      const stub = { ...cls, trackWidth: width };
      // Every track here keeps the hole clearance from other nets' holes too (a BGA's vias beside the row).
      const holesOk = (a: Point, z: Point, w = width) => trackClearsHoles(board, rules, a, z, w, net);
      const join = (to: Point, done = true) => {
        if (!layer || !holesOk(pad.at, to, width) || inNoTrackArea(board, pad.at, to, width, layer) || trackConflicts(others, rules, { a: pad.at, b: to, width, layer, net }).length) return false;
        out.push({ runs: [{ layer, points: [pad.at, to], width }], vias: [] });
        placed.push(itemOf(net, layer, [pad.at, to], width));
        (done ? fanned : joined).add(pad);
        return true;
      };
      // Into the exposed pad: to the nearest point of its copper, far enough in for the whole track.
      const ep = layer ? exposedPadFor(fp, pad, layer) : undefined;
      if (ep) {
        const b = copperBox(ep);
        const clamp = (v: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.min(Math.max(v, lo), hi));
        if (join({ x: clamp(pad.at.x, b.x0 + width / 2, b.x1 - width / 2), y: clamp(pad.at.y, b.y0 + width / 2, b.y1 - width / 2) })) continue;
      }
      // To the next pin along, of the same net, fanned out already: the two share its via.
      const next = [...fanned].filter((q) => q.layers.includes(layer ?? "") && Math.hypot(q.at.x - pad.at.x, q.at.y - pad.at.y) < 1).sort((p, q) => Math.hypot(p.at.x - pad.at.x, p.at.y - pad.at.y) - Math.hypot(q.at.x - pad.at.x, q.at.y - pad.at.y))[0];
      if (next && join(next.at)) continue;
      // Over a zone of the net on another layer, where no other net's zone of higher priority takes
      // that layer (a split plane's island).
      const over = (v: Point, layer: string) =>
        zones.some((z) =>
          z.layers.some((l) => l !== layer && board.copperLayers.includes(l) && !board.zones.some((o) => !o.keepout && o.net !== net && o.priority > z.priority && o.layers.includes(l) && insidePolygon(o.outline, v))) &&
          insidePolygon(z.outline, v),
        );
      const okFor = (via: { size: number; drill: number }) => (v: Point, layer: string) =>
        over(v, layer) &&
        !inNoViaArea(board, v, via.size / 2) &&
        holesClear(board, rules, v, via, out.flatMap((o) => o.vias)) &&
        holeClearOfCopper(others, rules, v, via.drill, net) &&
        viaOffPads(others, v, via.size / 2) &&
        !board.copperLayers.some((l) => trackConflicts(others, rules, { a: v, b: v, width: via.size, layer: l, net }).length);
      const ok = okFor({ size: cls.viaDiameter, drill: cls.viaDrill });
      // Off the straight way out of the part's other fine-pitch pins (the other nets'), where a spot
      // in reach allows it; else as near as anything allows.
      const lanes = escapeLanes(fp, net, rules);
      const freeFor = (via: { size: number; drill: number }) => {
        const fits = okFor(via);
        return (v: Point, layer: string) => fits(v, layer) && lanes.every((ln) => !circleHitsBox(v, via.size / 2, ln));
      };
      const free = freeFor({ size: cls.viaDiameter, drill: cls.viaDrill });
      const mates = fp.pads.filter((q) => q !== pad && q.net === net && q.type === "smd" && q.layers.includes(layer ?? "") && !joined.has(q) && Math.hypot(q.at.x - pad.at.x, q.at.y - pad.at.y) < 1).sort((p, q) => Math.hypot(p.at.x - pad.at.x, p.at.y - pad.at.y) - Math.hypot(q.at.x - pad.at.x, q.at.y - pad.at.y));
      // Two pins of the net side by side: their via straight out from between them, where the pins'
      // own lanes are (the other nets' ways out are on either side).
      let b: { points: Point[]; via: Point; layer: string; d: number } | undefined;
      const mate = mates[0];
      if (layer && mate) {
        const u = outward(fp, pad);
        const box = copperBox(pad);
        const half = u.x ? (box.x1 - box.x0) / 2 : (box.y1 - box.y0) / 2;
        const v = { x: (pad.at.x + mate.at.x) / 2 + u.x * (half + r + 0.05), y: (pad.at.y + mate.at.y) / 2 + u.y * (half + r + 0.05) };
        if (free(v, layer) && holesOk(pad.at, v) && !inNoTrackArea(board, pad.at, v, width, layer) && !trackConflicts(others, rules, { a: pad.at, b: v, width: width, layer, net }).length) b = { points: [pad.at, v], via: v, layer, d: 0 };
      }
      b ??= viaBeside(board, pad, stub, rules, net, others, free, board.copperLayers, 1.5, 48, holesOk);
      // Else, where the net's via doesn't fit between the others' ways out, the smallest the board's
      // rules allow, beside the pin all the same: as fine-pitch parts are fanned out (a 0.5 mm via
      // straight out from a pin at 0.65 mm pitch leaves 0.4 mm outputs on either side their way).
      let size: { size: number; drill: number } | undefined;
      const small = smallVia(rules, cls);
      if (!b && small) {
        b = viaBeside(board, pad, stub, rules, net, others, freeFor(small), board.copperLayers, 1.5, 48, holesOk);
        if (b) size = small;
      }
      // Else further out, past the other pins' ways out (a supply pin between two wide outputs leaves
      // no room for a via between them), with the track to it kept out of them too.
      const clearOfLanes = (a: Point, z: Point) => {
        if (!holesOk(a, z)) return false;
        const half = width / 2, n = Math.max(2, Math.ceil(Math.hypot(z.x - a.x, z.y - a.y) / 0.05));
        const copper = copperBox(pad);
        for (let k = 0; k <= n; k++) {
          const q = { x: a.x + ((z.x - a.x) * k) / n, y: a.y + ((z.y - a.y) * k) / n };
          if (circleHitsBox(q, 1e-6, copper)) continue; // on the pin itself
          if (lanes.some((ln) => circleHitsBox(q, half, ln))) return false;
        }
        return true;
      };
      b ??= viaBeside(board, pad, stub, rules, net, others, free, board.copperLayers, 3, 48, clearOfLanes);
      // Else along the pin's own way out (from anywhere across its width) until past the others' and then
      // aside, where a part in front of the pin (a sense resistor) takes the straight line from its middle.
      if (!b && layer) {
        const u = outward(fp, pad);
        const box = copperBox(pad);
        const half = u.x ? (box.x1 - box.x0) / 2 : (box.y1 - box.y0) / 2;
        const side = Math.max(0, (u.x ? box.y1 - box.y0 : box.x1 - box.x0) / 2 - width / 2);
        const clear = (a: Point, z: Point) => clearOfLanes(a, z) && !trackConflicts(others, rules, { a, b: z, width: width, layer, net }).length;
        for (const o of [0, 0.05, -0.05, 0.1, -0.1, 0.15, -0.15, 0.2, -0.2].filter((o) => Math.abs(o) <= side + 1e-9)) {
          const start = { x: pad.at.x + (u.x ? 0 : o), y: pad.at.y + (u.x ? o : 0) };
          for (let t = half; t <= half + 3 && t < (b?.d ?? Infinity); t += 0.1) {
            const e = { x: start.x + u.x * t, y: start.y + u.y * t };
            if (!clear(start, e)) break;
            for (let k = 0; k < 16; k++) {
              const a = (k * Math.PI) / 8;
              for (let d = 0.1; d <= 1.5 && t + d < (b?.d ?? Infinity); d += 0.1) {
                const v = { x: e.x + Math.cos(a) * d, y: e.y + Math.sin(a) * d };
                if (padHas(pad, v) || !free(v, layer) || !clear(e, v)) continue;
                b = { points: o ? [pad.at, start, e, v] : [pad.at, e, v], via: v, layer, d: t + d };
                break;
              }
            }
          }
        }
      }
      if (!b) {
        // No such spot: a pin of its net beside it is better than a via in a way out. One with no way
        // of its own yet takes the via for both, so this pin doesn't count as fanned out.
        if (mates.some((q) => join(q.at, fanned.has(q)))) continue;
        // Else in the way of one pin only, not of both beside it: the one with the shortest way to
        // the rest of its net, which has the most ways round.
        const reach = (q: Pad) => Math.min(...board.footprints.flatMap((o) => (o === fp ? [] : o.pads.filter((p) => p.net === q.net).map((p) => Math.hypot(p.at.x - q.at.x, p.at.y - q.at.y)))));
        const near = lanes.filter((ln) => Math.hypot(ln.pad.at.x - pad.at.x, ln.pad.at.y - pad.at.y) < 1.5).sort((p, q) => reach(p.pad) - reach(q.pad));
        for (const give of near) {
          b = viaBeside(board, pad, stub, rules, net, others, (v, l) => ok(v, l) && lanes.every((ln) => ln === give || !circleHitsBox(v, r, ln)), board.copperLayers, 1.5, 48, holesOk);
          if (b) break;
        }
        b ??= viaBeside(board, pad, stub, rules, net, others, ok, board.copperLayers, 1.5, 16, holesOk);
      }
      if (!b) continue;
      const add = (b: { points: Point[]; via: Point; layer: string }, size?: { size: number; drill: number }) => {
        out.push({ runs: [{ layer: b.layer, points: b.points, ...(width < cls.trackWidth - 1e-9 ? { width } : {}) }], vias: [b.via], ...(size ? { via: size } : {}) });
        const vr = size ? size.size / 2 : r;
        placed.push({ shapes: [{ kind: "seg", a: b.via, b: b.via, r: vr }], layers: new Set(board.copperLayers), item: { kind: "via", net, description: `Via [${net}]` }, box: { x0: b.via.x - vr, y0: b.via.y - vr, x1: b.via.x + vr, y1: b.via.y + vr } });
        placed.push(itemOf(net, b.layer, b.points, width));
      };
      add(b, size);
      fanned.add(pad);
      // More vias for a current (perPad), side by side, where the pad is at least a via wide and has no
      // pin beside it (a bulk capacitor, a wide supply pad): never round a fine-pitch pin's neighbours.
      const wideAlone = Math.min(pad.size.x, pad.size.y) >= cls.viaDiameter - 1e-9 && !fp.pads.some((q) => q !== pad && Math.hypot(q.at.x - pad.at.x, q.at.y - pad.at.y) < 1);
      for (let k = 1; k < perPad && wideAlone && !size; k++) {
        const more = viaBeside(board, pad, stub, rules, net, [...items, ...placed], free, board.copperLayers, 1.5, 48, holesOk);
        if (!more) break;
        add(more);
      }
    }
  }
  return out;
}

/**
 * The smallest via the board's rules allow (Board Setup's minimum via diameter, and its minimum hole
 * with the minimum annular ring round it), with the net's drill where that fits: undefined when it is
 * no smaller than the net class's.
 */
function smallVia(rules: DesignRules, cls: { viaDiameter: number; viaDrill: number }): { size: number; drill: number } | undefined {
  const ring = rules.minViaAnnular ?? 0.1;
  const hole = rules.minHoleSize ?? 0.3;
  const size = Math.max(rules.minViaDiameter ?? 0.5, hole + 2 * ring);
  if (size >= cls.viaDiameter - 1e-9) return undefined;
  return { size, drill: Math.max(hole, Math.min(cls.viaDrill, size - 2 * ring)) };
}

/** A ball grid array as fanoutBga sees it: its balls on a grid of `cols` × `rows` at `pitch`. */
export interface BgaGrid {
  reference: string;
  pitch: number;
  cols: number;
  rows: number;
  /** The grid's centre, board coordinates. */
  centre: Point;
  /** Each ball: its column and row (from the footprint's own top-left), its ring (0 is the outermost) and quadrant. */
  balls: Array<{ pad: Pad; col: number; row: number; ring: number; quadrant: BgaQuadrant }>;
  /** A point of the grid in board coordinates (half steps are the gaps between balls). */
  toBoard(col: number, row: number): Point;
}
/** Which of the four triangles a ball is in when the grid is cut along its diagonals: the edge it is nearest. */
export type BgaQuadrant = "top" | "right" | "bottom" | "left";

/**
 * A footprint whose pads are round SMD pads on a regular grid (a BGA's balls), at least 4 × 4, or
 * undefined. Gaps in the grid (depopulated balls) are allowed.
 */
export function bgaGrid(fp: Board["footprints"][number]): BgaGrid | undefined {
  const pads = fp.pads.filter((p) => p.type === "smd");
  if (pads.length < 16 || pads.length !== fp.pads.filter((p) => p.type !== "np_thru_hole").length) return undefined;
  if (pads.some((p) => p.shape !== "circle")) return undefined;
  let pitch = Infinity;
  for (let i = 0; i < pads.length; i++)
    for (let j = i + 1; j < pads.length; j++) {
      const d = Math.hypot(pads[i]!.at.x - pads[j]!.at.x, pads[i]!.at.y - pads[j]!.at.y);
      if (d > 1e-6 && d < pitch) pitch = d;
    }
  if (!Number.isFinite(pitch)) return undefined;
  // In the footprint's own frame (KiCad's rotation is counter-clockwise, y down).
  for (const sign of [1, -1]) {
    const a = (sign * fp.rotation * Math.PI) / 180;
    const local = pads.map((p) => {
      const dx = p.at.x - fp.at.x, dy = p.at.y - fp.at.y;
      return { x: dx * Math.cos(a) - dy * Math.sin(a), y: dx * Math.sin(a) + dy * Math.cos(a) };
    });
    const x0 = Math.min(...local.map((p) => p.x)), y0 = Math.min(...local.map((p) => p.y));
    const idx = local.map((p) => ({ c: (p.x - x0) / pitch, r: (p.y - y0) / pitch }));
    if (idx.some((q) => Math.abs(q.c - Math.round(q.c)) > 0.02 || Math.abs(q.r - Math.round(q.r)) > 0.02)) continue;
    const cols = Math.max(...idx.map((q) => Math.round(q.c))) + 1, rows = Math.max(...idx.map((q) => Math.round(q.r))) + 1;
    if (cols < 4 || rows < 4 || pads.length < 0.5 * cols * rows) return undefined;
    const toBoard = (c: number, r: number): Point => {
      const lx = x0 + c * pitch, ly = y0 + r * pitch;
      return { x: fp.at.x + lx * Math.cos(a) + ly * Math.sin(a), y: fp.at.y - lx * Math.sin(a) + ly * Math.cos(a) };
    };
    const balls = pads.map((pad, k) => {
      const col = Math.round(idx[k]!.c), row = Math.round(idx[k]!.r);
      // The nearest edge; a tie (a corner, the diagonals) goes to the left or right side.
      const edges: Array<[BgaQuadrant, number]> = [["left", col], ["right", cols - 1 - col], ["top", row], ["bottom", rows - 1 - row]];
      const [quadrant, ring] = edges.reduce((m, e) => (e[1] < m[1] ? e : m));
      return { pad, col, row, ring, quadrant };
    });
    return { reference: fp.reference, pitch, cols, rows, centre: toBoard((cols - 1) / 2, (rows - 1) / 2), balls, toBoard };
  }
  return undefined;
}

/**
 * How far past the outer ring the escapes end, in pitches: past the row of vias one pitch out (an
 * outer ground ball's, when the gaps round it are taken), which would leave the router's grid no
 * room to start from an end beside one.
 */
const REACH = 2;

/** What fanoutBga reports to traceRouting, ball by ball. */
export interface FanoutEvent {
  /**
   * "escape": a ball of the outer two rings leaves on its own layer, out past the outer ring (no via).
   * "dogbone": a short 45° track from a ball to the gap between it and three others.
   * "via": the via at the end of a dogbone: into the net's plane (`plane`), or for a signal routed on from there.
   * "unused": after routing, fan-out copper the net's route didn't need (unusedFanout), taken up again.
   * "join": a track under the part from this ball's via to another via of its net (a supply with
   * several balls, routed like a signal).
   */
  kind: "escape" | "dogbone" | "via" | "unused" | "join";
  reference: string;
  pad: string;
  /** The board's net name, with its sheet path ("/PB4A", "GND"): a design spec's nets are named without it. */
  net: string;
  ring: number;
  quadrant: BgaQuadrant;
  /** The copper layer of the track (escape, dogbone, unused); for a via, the layer it starts on. */
  layer: string;
  /** The track, from the ball out (escape, dogbone); for a via, its centre alone. */
  points: Point[];
  /** For a via into a plane: the plane's layer. */
  plane?: string;
}

/**
 * Connections to route again from outside the BGAs' ball fields. The ratsnest joins two pieces of a
 * net by their nearest anchors, which are often balls inside one field (two supply balls of the same
 * net), with no way between them there; the pieces' copper outside the fields (escape ends, other
 * parts' pads) can still be joined round them. For each unconnected pair with an anchor inside a field,
 * the nearest pair of the two pieces' anchors outside every field. `skip`: nets left out (poured ones).
 */
export function connectionsOutsideBgas(board: Board, skip: (net: string) => boolean = () => false): Array<{ from: Point; to: Point; net: string }> {
  const fields = board.footprints.flatMap((fp) => {
    const g = bgaGrid(fp);
    if (!g) return [];
    const c = [g.toBoard(-0.5, -0.5), g.toBoard(g.cols - 0.5, -0.5), g.toBoard(-0.5, g.rows - 0.5), g.toBoard(g.cols - 0.5, g.rows - 0.5)];
    return [{ x0: Math.min(...c.map((q) => q.x)), y0: Math.min(...c.map((q) => q.y)), x1: Math.max(...c.map((q) => q.x)), y1: Math.max(...c.map((q) => q.y)) }];
  });
  if (!fields.length) return [];
  const outside = (q: Point) => !fields.some((f) => q.x > f.x0 && q.x < f.x1 && q.y > f.y0 && q.y < f.y1);
  const out: Array<{ from: Point; to: Point; net: string }> = [];
  for (const u of findUnconnected(board)) {
    if (skip(u.net) || (outside(u.a.at) && outside(u.b.at))) continue;
    const islands = netIslands(board, u.net);
    const of = (q: Point) => islands.find((isl) => isl.some((x) => Math.hypot(x.at.x - q.x, x.at.y - q.y) < 1e-6)) ?? [];
    const A = of(u.a.at).map((x) => x.at).filter(outside);
    const B = of(u.b.at).map((x) => x.at).filter(outside);
    let best: { from: Point; to: Point; d: number } | undefined;
    for (const a of A) for (const c of B) {
      const d = Math.hypot(a.x - c.x, a.y - c.y);
      if (!best || d < best.d) best = { from: a, to: c, d };
    }
    if (best) out.push({ from: best.from, to: best.to, net: u.net });
  }
  return out;
}

/** One net's fan-out copper (tracks from balls, vias), for the caller to put on the board. */
export interface BgaFanout {
  net: string;
  route: MultiLayerRoute;
}

/**
 * Before routing, as designers fan a BGA out (dogbone fan-out): for each footprint that is a grid of
 * round SMD balls (bgaGrid), the balls of the outer two rings leave on their own layer, the outermost
 * straight out and the second ring between two of the outermost; every other ball gets a short 45°
 * track to a via in the gap between it and three neighbours (not in a pad), pointing away from the
 * grid's centre, so the vias line up in rows with room between them for tracks on the layers below.
 * A ball of a net poured on another layer (ground, a power plane) gets that via whatever its ring,
 * in one of its gaps over the plane (not where another net's zone of higher priority takes the layer:
 * a split plane): it lands in the plane and takes no track. Balls of no net, of a net with no other pad, or with
 * copper on them already are left alone, as is anything that would not clear what is on the board
 * (it is listed in `skipped`). `references` limits it to those parts. With `alone`, a ball whose net
 * has no other pad is fanned out too (a breakout: what it connects to comes later), though not a pin
 * left open (KiCad's "unconnected-(…)" nets). A plane ball with no gap of its own left shares a
 * neighbour's via of its net.
 *
 * The vias are the net class's (a 0.8 mm pitch takes a 0.45/0.2 mm via or smaller, and a clearance
 * under 0.15 mm). Route all then routes the balls on from the vias and the escapes' ends.
 */
export function fanoutBga(board: Board, rules: DesignRules, references?: string[], options: { alone?: boolean } = {}): { fanouts: BgaFanout[]; skipped: Array<{ reference: string; pad: string; why: string }> } {
  const items = copperItems(board).filter((it) => it.item.kind !== "zone");
  const placed: CopperItem[] = [];
  const made: Point[] = [];
  const out = new Map<string, MultiLayerRoute>();
  const skipped: Array<{ reference: string; pad: string; why: string }> = [];
  const padsOf = new Map<string, number>();
  for (const fp of board.footprints) for (const p of fp.pads) if (p.net) padsOf.set(p.net, (padsOf.get(p.net) ?? 0) + 1);
  const used = (net: string, p: Point) =>
    board.tracks.some((t) => t.net === net && (Math.hypot(t.start.x - p.x, t.start.y - p.y) < 1e-3 || Math.hypot(t.end.x - p.x, t.end.y - p.y) < 1e-3)) ||
    board.vias.some((v) => v.net === net && Math.hypot(v.at.x - p.x, v.at.y - p.y) < 1e-3);
  const viaItem = (net: string, v: Point, r: number): CopperItem => ({ shapes: [{ kind: "seg", a: v, b: v, r }], layers: new Set(board.copperLayers), item: { kind: "via", net, description: `Via [${net}]` }, box: { x0: v.x - r, y0: v.y - r, x1: v.x + r, y1: v.y + r } });
  const trackOk = (net: string, layer: string, pts: Point[], width: number) => {
    const others = [...items, ...placed];
    for (let k = 1; k < pts.length; k++) {
      if (trackConflicts(others, rules, { a: pts[k - 1]!, b: pts[k]!, width, layer, net }).length) return false;
      if (!trackClearsHoles(board, rules, pts[k - 1]!, pts[k]!, width, net, viaHoles(rules, placed)) || inNoTrackArea(board, pts[k - 1]!, pts[k]!, width, layer)) return false;
    }
    return true;
  };
  const viaOk = (net: string, v: Point, via: { size: number; drill: number }) => {
    const others = [...items, ...placed];
    return (
      !inNoViaArea(board, v, via.size / 2) &&
      holesClear(board, rules, v, via, made) &&
      holeClearOfCopper(others, rules, v, via.drill, net) &&
      viaOffPads(others, v, via.size / 2) &&
      !board.copperLayers.some((l) => trackConflicts(others, rules, { a: v, b: v, width: via.size, layer: l, net }).length)
    );
  };
  const add = (net: string, layer: string, pts: Point[], width: number, via?: Point, viaR = 0) => {
    const r = out.get(net) ?? { runs: [], vias: [] };
    out.set(net, r);
    r.runs.push({ layer, points: pts, width });
    placed.push(itemOf(net, layer, pts, width));
    if (via) {
      r.vias.push(via);
      made.push(via);
      placed.push(viaItem(net, via, viaR));
    }
  };
  /**
   * The layer of a plane of `net` (a zone on another copper layer than `layer`) at `v`, unless a zone
   * of another net with a higher priority takes that spot there (a split plane's island).
   */
  const planeAt = (net: string, layer: string, v: Point): string | undefined => {
    for (const z of board.zones) {
      if (z.keepout || z.net !== net || !insidePolygon(z.outline, v)) continue;
      const l = z.layers.find((q) => q !== layer && board.copperLayers.includes(q));
      if (l && !board.zones.some((o) => !o.keepout && o.net !== net && o.priority > z.priority && o.layers.includes(l) && insidePolygon(o.outline, v))) return l;
    }
    return undefined;
  };
  for (const fp of board.footprints) {
    if (references && !references.includes(fp.reference)) continue;
    const grid = bgaGrid(fp);
    if (!grid) continue;
    const cc = (grid.cols - 1) / 2, rc = (grid.rows - 1) / 2;
    const plan = grid.balls.flatMap((b) => {
      const net = b.pad.net;
      if (!net || (padsOf.get(net) ?? 0) < (options.alone && !net.startsWith("unconnected-(") ? 1 : 2) || used(net, b.pad.at)) return [];
      const layer = b.pad.layers.find((l) => board.copperLayers.includes(l));
      if (!layer) return [];
      // Away from the centre (a ball on a centre line goes the same way as those right of or below it).
      const sx = b.col < cc ? -1 : 1, sy = b.row < rc ? -1 : 1;
      const corner = (dx: number, dy: number) => grid.toBoard(b.col + dx / 2, b.row + dy / 2);
      // Its gaps over a plane of its net (one gap is enough; the one away from the centre first).
      const gaps = [[sx, sy], [-sx, sy], [sx, -sy], [-sx, -sy]].map(([dx, dy]) => corner(dx!, dy!));
      const overPlane = gaps.filter((v) => planeAt(net, layer, v));
      const planeLayer = overPlane.length ? planeAt(net, layer, overPlane[0]!) : undefined;
      // A ball as near (or, under the outer two rings, nearly as near) another edge leaves by the one
      // that faces where its net goes: the other pads of its net, off this part.
      let quadrant = b.quadrant;
      const elsewhere = board.footprints.filter((f) => f !== fp).flatMap((f) => f.pads.filter((p) => p.net === net));
      if (!planeLayer && elsewhere.length) {
        const to = { x: elsewhere.reduce((s, p) => s + p.at.x, 0) / elsewhere.length - b.pad.at.x, y: elsewhere.reduce((s, p) => s + p.at.y, 0) / elsewhere.length - b.pad.at.y };
        const edges: Array<[BgaQuadrant, number, number, number]> = [["left", b.col, -1, 0], ["right", grid.cols - 1 - b.col, 1, 0], ["top", b.row, 0, -1], ["bottom", grid.rows - 1 - b.row, 0, 1]];
        const near = edges.filter((e) => e[1] <= b.ring + (b.ring >= 2 ? 1 : 0));
        const facing = (e: (typeof edges)[number]) => {
          const p = grid.toBoard(b.col + e[2], b.row + e[3]);
          return (p.x - b.pad.at.x) * to.x + (p.y - b.pad.at.y) * to.y;
        };
        if (near.length > 1) quadrant = near.reduce((m, e) => (facing(e) > facing(m) ? e : m))[0];
      }
      return [{ ...b, quadrant, net, layer, sx, sy, corner, planeLayer, overPlane }];
    });
    type Ball = (typeof plan)[number];
    /** Which way a ball of the outer two rings leaves: `along` the edge to its gap, then out. */
    const outward = (b: Ball) => {
      const corner = b.ring === 0 && [b.col, grid.cols - 1 - b.col].includes(0) && [b.row, grid.rows - 1 - b.row].includes(0);
      const o = corner ? { x: b.sx, y: b.sy } : { x: b.quadrant === "left" ? -1 : b.quadrant === "right" ? 1 : 0, y: b.quadrant === "top" ? -1 : b.quadrant === "bottom" ? 1 : 0 };
      return { ...o, along: o.x && !corner ? { x: 0, y: b.sy } : { x: b.sx, y: 0 } };
    };
    /** The track from a ball of the outer two rings out to `end`. */
    const escapeOf = (b: Ball, end: Point): Point[] => {
      if (b.ring === 0) return [b.pad.at, end];
      const o = outward(b);
      return [b.pad.at, grid.toBoard(b.col + (o.along.x + o.x) / 2, b.row + (o.along.y + o.y) / 2), end];
    };
    const emit = (b: Ball, kind: FanoutEvent["kind"], points: Point[], plane?: string, layer = b.layer) =>
      trace?.fanout?.({ kind, reference: grid.reference, pad: b.pad.number, net: b.net, ring: b.ring, quadrant: b.quadrant, layer, points, ...(plane ? { plane } : {}) });
    const dogbones: Array<{ b: Ball; via: Point }> = [];
    trace?.bga?.({ reference: grid.reference, pitch: grid.pitch, cols: grid.cols, rows: grid.rows, centre: grid.centre });
    // Signals first, outer rings first (their escapes have one way out each), then the planes'
    // vias, which may take whichever gap round their ball is still free.
    const order = [...plan].sort((p, q) => (p.planeLayer ? 1 : 0) - (q.planeLayer ? 1 : 0) || p.ring - q.ring);
    for (const b of order) {
      const cls = netClassOf(rules, b.net);
      const via = { size: cls.viaDiameter, drill: cls.viaDrill };
      const width = Math.min(cls.trackWidth, b.pad.size.x, b.pad.size.y);
      if (!b.planeLayer && b.ring <= 1) {
        // Straight out (diagonally at a corner); the second ring first to the gap on its side
        // between two of the outermost, then out through it.
        const o = outward(b);
        const pts = escapeOf(b, b.ring === 0 ? grid.toBoard(b.col + o.x * REACH, b.row + o.y * REACH) : grid.toBoard(b.col + o.along.x / 2 + o.x * (REACH + 1), b.row + o.along.y / 2 + o.y * (REACH + 1)));
        if (!trackOk(b.net, b.layer, pts, width)) {
          skipped.push({ reference: grid.reference, pad: b.pad.number, why: "its escape between the outer balls does not clear them with its net class" });
          continue;
        }
        add(b.net, b.layer, pts, width);
        emit(b, "escape", pts);
        continue;
      }
      const spots = b.planeLayer ? [...b.overPlane] : [b.corner(b.sx, b.sy)];
      let straightOut: Point | undefined; // a plane ball's way straight out, past the ring
      // A plane ball of the outer two rings hemmed in by the escapes round it: out along the way its
      // own escape would have gone (no signal takes that).
      if (b.planeLayer && b.ring <= 1) {
        const o = outward(b);
        straightOut = b.ring === 0 ? grid.toBoard(b.col + o.x, b.row + o.y) : grid.toBoard(b.col + o.along.x / 2 + o.x * 2, b.row + o.along.y / 2 + o.y * 2);
        spots.push(straightOut);
      }
      const pathTo = (v: Point) => (v === straightOut ? escapeOf(b, v) : [b.pad.at, v]);
      const spot = spots.find((v) => trackOk(b.net, b.layer, pathTo(v), width) && viaOk(b.net, v, via));
      if (!spot) {
        // No gap of its own left: a via of its net in a gap round it already (a neighbour's) takes it too.
        const mine = out.get(b.net)?.vias ?? [];
        const shared = (b.planeLayer ? b.overPlane : [[b.sx, b.sy], [-b.sx, b.sy], [b.sx, -b.sy], [-b.sx, -b.sy]].map(([dx, dy]) => b.corner(dx!, dy!)))
          .find((v) => mine.some((m) => Math.hypot(m.x - v.x, m.y - v.y) < 1e-6) && trackOk(b.net, b.layer, [b.pad.at, v], width));
        if (shared) {
          add(b.net, b.layer, [b.pad.at, shared], width);
          emit(b, "dogbone", [b.pad.at, shared]);
          continue;
        }
        skipped.push({ reference: grid.reference, pad: b.pad.number, why: `a ${via.size}/${via.drill} mm via (its net class) does not fit in the gap between four balls, and no via of its net is in one` });
        continue;
      }
      add(b.net, b.layer, pathTo(spot), width, spot, via.size / 2);
      emit(b, "dogbone", pathTo(spot));
      emit(b, "via", [spot], b.planeLayer);
      if (!b.planeLayer) dogbones.push({ b, via: spot });
    }
    // Then each signal's via on out past the outer ring, on a layer below (outer rings first, inner
    // layers before the bottom). The router's grid keeps more room round a via than the exact rules do
    // and would not find the ways between the vias itself, so this is routed here, on a lattice of half
    // a pitch: the ball positions, the gaps between them and the points halfway (a track there passes
    // a via half a pitch away). A track takes a point no via or other track has, and a diagonal step
    // passes no via and crosses no other diagonal. The way found is checked exactly, as any track is.
    const Wd = 2 * (grid.cols - 1) + 4 * REACH + 1, Hd = 2 * (grid.rows - 1) + 4 * REACH + 1;
    const off = 2 * REACH; // doubled grid coordinates start at -2·REACH
    const key = (X: number, Y: number) => (Y + off) * Wd + (X + off);
    const inside = (X: number, Y: number) => X >= -off && Y >= -off && X + off < Wd && Y + off < Hd;
    // Doubled grid coordinates of a board point, when it lies on the lattice.
    const o0 = grid.toBoard(0, 0), ox = grid.toBoard(1, 0), oy = grid.toBoard(0, 1);
    const ex = { x: ox.x - o0.x, y: ox.y - o0.y }, ey = { x: oy.x - o0.x, y: oy.y - o0.y };
    const det = ex.x * ey.y - ex.y * ey.x;
    const onLattice = (p: Point): [number, number] | undefined => {
      const dx = p.x - o0.x, dy = p.y - o0.y;
      const c = (dx * ey.y - dy * ey.x) / det, r = (ex.x * dy - ex.y * dx) / det;
      const X = Math.round(2 * c), Y = Math.round(2 * r);
      return Math.abs(2 * c - X) < 0.05 && Math.abs(2 * r - Y) < 0.05 && inside(X, Y) ? [X, Y] : undefined;
    };
    const viaAt = new Uint8Array(Wd * Hd);
    for (const v of made) {
      const q = onLattice(v);
      if (q) viaAt[key(q[0], q[1])] = 1;
    }
    const taken = new Map<string, { points: Uint8Array; diagonals: Set<number> }>();
    const takenOn = (layer: string) => {
      let t = taken.get(layer);
      if (!t) taken.set(layer, (t = { points: new Uint8Array(Wd * Hd), diagonals: new Set() }));
      return t;
    };
    /**
     * A track's width between two vias a pitch apart: its class's, or necked down to what passes there
     * (a supply's wider track, inside the field only: it widens again where the route goes on), clear
     * of both vias' copper and of their holes by the rules.
     */
    const neck = (cls: { trackWidth: number; clearance: number; viaDiameter: number; viaDrill: number }) => {
      const copper = grid.pitch - cls.viaDiameter - 2 * Math.max(cls.clearance, rules.minClearance);
      const holes = grid.pitch - cls.viaDrill - 2 * (rules.holeClearance ?? 0);
      const fits = Math.floor(Math.min(copper, holes) * 1000 + 1e-6) / 1000;
      return cls.trackWidth <= fits || fits < Math.max(rules.minTrackWidth ?? 0, 0.05) ? cls.trackWidth : Math.max(fits, rules.minTrackWidth ?? 0);
    };
    const DIR8: Array<[number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    // To an edge (a quadrant's side), or to another via of the field ([X, Y], doubled coordinates).
    const escape = (from: [number, number], quadrant: BgaQuadrant | [number, number], t: { points: Uint8Array; diagonals: Set<number> }): Array<[number, number]> | undefined => {
      const target = Array.isArray(quadrant) ? key(quadrant[0], quadrant[1]) : -1;
      const goal = (X: number, Y: number) =>
        target >= 0 ? key(X, Y) === target : quadrant === "top" ? Y === -off : quadrant === "bottom" ? Y === 2 * (grid.rows - 1) + off : quadrant === "left" ? X === -off : X === 2 * (grid.cols - 1) + off;
      // Dijkstra over (point, direction): length, and a little for each turn.
      const cost = new Map<number, number>();
      const prev = new Map<number, number>();
      const state = (k: number, d: number) => k * 9 + d;
      const open: Array<[number, number]> = [[0, state(key(from[0], from[1]), 8)]];
      cost.set(open[0]![1], 0);
      while (open.length) {
        let bi = 0;
        for (let i = 1; i < open.length; i++) if (open[i]![0] < open[bi]![0]) bi = i;
        const [c, s] = open.splice(bi, 1)[0]!;
        if (c > (cost.get(s) ?? Infinity)) continue;
        const k = Math.floor(s / 9), d = s % 9;
        const X = (k % Wd) - off, Y = Math.floor(k / Wd) - off;
        if (goal(X, Y)) {
          const path: Array<[number, number]> = [];
          for (let at: number | undefined = s; at !== undefined; at = prev.get(at)) {
            const kk = Math.floor(at / 9);
            path.unshift([(kk % Wd) - off, Math.floor(kk / Wd) - off]);
          }
          return path;
        }
        DIR8.forEach(([dx, dy], nd) => {
          const nX = X + dx, nY = Y + dy;
          if (!inside(nX, nY)) return;
          const nk = key(nX, nY);
          if ((viaAt[nk] && nk !== target) || t.points[nk]) return;
          if (dx && dy && (viaAt[key(X + dx, Y)] || viaAt[key(X, Y + dy)] || t.diagonals.has(Math.min(key(X + dx, Y), key(X, Y + dy)) * Wd * Hd + Math.max(key(X + dx, Y), key(X, Y + dy))))) return;
          const nc = c + (dx && dy ? Math.SQRT2 : 1) + (d !== 8 && d !== nd ? 0.3 : 0);
          const ns = state(nk, nd);
          if (nc >= (cost.get(ns) ?? Infinity)) return;
          cost.set(ns, nc);
          prev.set(ns, s);
          open.push([nc, ns]);
        });
      }
      return undefined;
    };
    const mark = (path: Array<[number, number]>, t: { points: Uint8Array; diagonals: Set<number> }) => {
      path.forEach(([X, Y], i) => {
        if (i) t.points[key(X, Y)] = 1;
        const p = path[i - 1];
        if (p && p[0] !== X && p[1] !== Y) {
          const a = key(X, p[1]), b = key(p[0], Y);
          t.diagonals.add(Math.min(a, b) * Wd * Hd + Math.max(a, b));
        }
      });
    };
    // A net with several balls here (a supply routed like a signal, such as a filtered aux rail) takes
    // its lanes first: it is one of few, and the straight way out matters more to it than to an I/O.
    const balls = new Map<string, number>();
    for (const { b } of dogbones) balls.set(b.net, (balls.get(b.net) ?? 0) + 1);
    const several = (n: string) => ((balls.get(n) ?? 0) > 1 ? 0 : 1);
    for (const { b, via } of dogbones.sort((p, q) => several(p.b.net) - several(q.b.net) || p.b.ring - q.b.ring)) {
      const cls = netClassOf(rules, b.net);
      // Its class's width, or necked down to what passes between two vias a pitch apart (a supply's
      // wider track, inside the field only: it widens again where the route goes on from the escape).
      const width = neck(cls);
      const from = onLattice(via);
      if (!from) continue;
      const layers = [...routingLayers(board, b.net)].filter((l) => l !== b.layer).sort((p, q) => (p.startsWith("In") ? 0 : 1) - (q.startsWith("In") ? 0 : 1));
      // Its own side first, on every layer; then the other sides, nearest edge first (a side walled
      // in by the vias of a field of ground balls has no way out).
      const edge: Record<BgaQuadrant, number> = { left: b.col, right: grid.cols - 1 - b.col, top: b.row, bottom: grid.rows - 1 - b.row };
      const sides = [b.quadrant, ...(Object.keys(edge) as BgaQuadrant[]).filter((q) => q !== b.quadrant).sort((p, q) => edge[p] - edge[q])];
      escaping: for (const side of sides)
        for (const layer of layers) {
          const t = takenOn(layer);
          const path = escape(from, side, t);
          if (!path) continue;
          // Its corners, in board coordinates.
          const corners = path.filter((q, i) => {
            const p = path[i - 1], n = path[i + 1];
            return !p || !n || q[0] - p[0] !== n[0] - q[0] || q[1] - p[1] !== n[1] - q[1];
          });
          const pts = corners.map(([X, Y], i) => (i ? grid.toBoard(X / 2, Y / 2) : via));
          if (!trackOk(b.net, layer, pts, width)) continue;
          mark(path, t);
          add(b.net, layer, pts, width);
          emit(b, "escape", pts, undefined, layer);
          break escaping;
        }
    }
    // A net with several balls here, routed like a signal (a supply with no plane): its vias are
    // joined to each other under the part as well, nearest first, on whichever layer has a way
    // between the vias (the router's grid would not find one), so the balls connect even where an
    // escape found no way out.
    const byNet = new Map<string, Array<{ b: Ball; via: Point }>>();
    for (const d of dogbones) if ((balls.get(d.b.net) ?? 0) > 1) (byNet.get(d.b.net) ?? byNet.set(d.b.net, []).get(d.b.net)!).push(d);
    for (const [net, list] of byNet) {
      const width = neck(netClassOf(rules, net));
      // Prim's: each via not yet joined to its nearest joined one.
      const joined = [list[0]!];
      const rest = list.slice(1);
      while (rest.length) {
        let best = { i: 0, from: joined[0]!, d: Infinity };
        rest.forEach((r, i) => joined.forEach((j) => {
          const d = Math.hypot(r.via.x - j.via.x, r.via.y - j.via.y);
          if (d < best.d) best = { i, from: j, d };
        }));
        const next = rest.splice(best.i, 1)[0]!;
        joined.push(next);
        const a = onLattice(best.from.via), z = onLattice(next.via);
        if (!a || !z) continue;
        for (const layer of [...routingLayers(board, net)].filter((l) => l !== next.b.layer)) {
          const t = takenOn(layer);
          const path = escape(a, z, t);
          if (!path) continue;
          const corners = path.filter((q, i) => {
            const p = path[i - 1], n = path[i + 1];
            return !p || !n || q[0] - p[0] !== n[0] - q[0] || q[1] - p[1] !== n[1] - q[1];
          });
          const pts = corners.map(([X, Y], i) => (i === 0 ? best.from.via : i === corners.length - 1 ? next.via : grid.toBoard(X / 2, Y / 2)));
          if (!trackOk(net, layer, pts, width)) continue;
          mark(path, t);
          add(net, layer, pts, width);
          emit(next.b, "join", pts, undefined, layer);
          break;
        }
      }
    }
  }
  return { fanouts: [...out].map(([net, route]) => ({ net, route })), skipped };
}

/**
 * After routing: the fan-out copper of the BGAs (`references`, else every one) that its net turned out
 * not to need, because the route went another way when the escape's end was crowded: tracks with an
 * end that touches nothing and vias joined on one layer only, over and over (KiCad's cleanup of
 * dangling tracks and vias). Only on nets now fully routed with no pour (a net still open keeps its
 * fan-out to be routed from), and only round the BGA. The uuids to delete; traceRouting hears each as
 * an "unused" fan-out event.
 */
export function unusedFanout(board: Board, references?: string[]): string[] {
  const out: string[] = [];
  for (const fp of board.footprints) {
    if (references && !references.includes(fp.reference)) continue;
    const grid = bgaGrid(fp);
    if (!grid) continue;
    const poured = new Set(board.zones.filter((z) => !z.keepout && z.net).map((z) => z.net));
    const nets = new Set(grid.balls.map((b) => b.pad.net).filter((n): n is string => !!n && !poured.has(n) && netIslands(board, n).length === 1));
    if (!nets.size) continue;
    // Round the BGA: its grid and as far out as its escapes reach.
    const pts = [grid.toBoard(-REACH - 1, -REACH - 1), grid.toBoard(grid.cols + REACH, -REACH - 1), grid.toBoard(-REACH - 1, grid.rows + REACH), grid.toBoard(grid.cols + REACH, grid.rows + REACH)];
    const box = { x0: Math.min(...pts.map((p) => p.x)), y0: Math.min(...pts.map((p) => p.y)), x1: Math.max(...pts.map((p) => p.x)), y1: Math.max(...pts.map((p) => p.y)) };
    const inBox = (p: Point) => p.x >= box.x0 && p.x <= box.x1 && p.y >= box.y0 && p.y <= box.y1;
    const mine = { ...board, tracks: board.tracks.filter((t) => nets.has(t.net)), vias: board.vias.filter((v) => nets.has(v.net)) };
    const plan = planCleanup(mine, { vias: false, merge: false, inPads: false, dangling: true, danglingVias: true });
    for (const it of plan.items) {
      if (!inBox(it.at)) continue;
      for (const uuid of it.uuids) {
        const t = board.tracks.find((x) => x.uuid === uuid);
        const v = t ? undefined : board.vias.find((x) => x.uuid === uuid);
        if ((t && !(inBox(t.start) && inBox(t.end))) || (!t && !v)) continue;
        out.push(uuid);
        const ball = grid.balls.find((b) => b.pad.net === it.net);
        if (ball) trace?.fanout?.({ kind: "unused", reference: grid.reference, pad: ball.pad.number, net: it.net, ring: ball.ring, quadrant: ball.quadrant, layer: t ? t.layer : board.copperLayers[0]!, points: t ? [t.start, t.end] : [v!.at] });
      }
    }
  }
  return out;
}

/**
 * A right-angle bend is cut across at 45° where the cut is clear: the search weighs length, not
 * the angle of a bend, so it leaves one wherever a straight run meets another or a pad's stub.
 */
function cutCorners(board: Board, rules: DesignRules, items: CopperItem[], solid: CopperItem[], run: { layer: string; points: Point[] }, width: number, net: string): void {
  const pts = run.points;
  // What the grid alone keeps a route from (copper text, the board edge, mask openings, keep-outs):
  // a cut must stay clear of it as the route's own runs do.
  const g = makeGrid(board, 0.1);
  const hard = g && cachedObstacles(g, board, rules, items, net, run.layer, width / 2).hard;
  const shut = (a: Point, b: Point) => {
    if (!g || !hard) return false;
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (g.pitch / 2)));
    for (let k = 0; k <= n; k++) {
      const c = cellOf(g, { x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
      if (c < 0 || hard[c]) return true;
    }
    return false;
  };
  const same = (m: Point, n: Point) => Math.hypot(m.x - n.x, m.y - n.y) < 1e-6;
  const made = viaHoles(rules, items);
  for (let k = 1; k < pts.length - 1; k++) {
    const p = pts[k - 1]!, q = pts[k]!, r = pts[k + 1]!;
    const u = { x: p.x - q.x, y: p.y - q.y }, v = { x: r.x - q.x, y: r.y - q.y };
    const lu = Math.hypot(u.x, u.y), lv = Math.hypot(v.x, v.y);
    if (lu < 1e-6 || lv < 1e-6 || Math.abs(u.x * v.x + u.y * v.y) > 1e-6 * lu * lv) continue;
    // As far back along each leg as the shorter allows, up to 1 mm; an end point of the run stays where it is.
    // A bend usually goes round something, which is on the inside where the cut goes: then a smaller cut is tried.
    const room = Math.min(k === 1 ? lu / 2 : lu, k === pts.length - 2 ? lv / 2 : lv);
    for (const d of [1, 0.5, 0.25].map((x) => Math.min(x, room)).filter((x, n, all) => x >= 0.2 && all.indexOf(x) === n)) {
      const a = { x: q.x + (u.x / lu) * d, y: q.y + (u.y / lu) * d }, b = { x: q.x + (v.x / lv) * d, y: q.y + (v.y / lv) * d };
      if (trackConflicts(solid, rules, { a, b, width, layer: run.layer, net }).length || !trackClearsHoles(board, rules, a, b, width, net, made) || inNoTrackArea(board, a, b, width, run.layer) || shut(a, b)) continue;
      pts.splice(k, 1, ...(same(a, p) ? [] : [a]), ...(same(b, r) ? [] : [b]));
      if (!same(a, p)) k++;
      break;
    }
  }
}

/**
 * A track keeps the hole clearance from the holes of other nets and from unplated holes. The grid
 * already keeps routes away from them, but not the first and last stretch beside a pad, nor a pad's
 * fan-out stub: a USB-C contact next to the shell's locating hole.
 */
function trackClearsHoles(board: Board, rules: DesignRules, a: Point, b: Point, width: number, net: string, made: Array<{ at: Point; r: number; net: string }> = []): boolean {
  const hc = rules.holeClearance ?? 0;
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const dist = (p: Point) => {
    const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2)) : 0;
    return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
  };
  for (const fp of board.footprints)
    for (const pad of fp.pads) {
      const h = padHole(pad);
      const clr = holeClearanceOf(rules, pad, fp);
      if (!h || clr <= 0 || (pad.net && pad.net === net)) continue;
      const gap = h.to ? shapeDistance({ kind: "seg", a, b, r: width / 2 }, { kind: "seg", a: h.at, b: h.to, r: h.r }, clr + 1).dist : dist(h.at) - h.r - width / 2;
      if (gap < clr - 1e-6) return false;
    }
  if (hc > 0) for (const v of board.vias) if (!(v.net && v.net === net) && dist(v.at) - v.drill / 2 - width / 2 < hc - 1e-6) return false;
  if (hc > 0) for (const v of made) if (!(v.net && v.net === net) && dist(v.at) - v.r - width / 2 < hc - 1e-6) return false;
  return true;
}

/**
 * How far other nets' copper keeps from a pad's hole: the board's hole clearance, or for an unplated
 * hole its pad's (or footprint's) own clearance when that is more, as KiCad's DRC has it (a module's
 * mounting holes often ask for room round the screw head). An unplated slot keeps the board's edge
 * clearance too, as the outline does. A plated pad's own clearance is kept from its copper already.
 */
function holeClearanceOf(rules: DesignRules, pad: Pad, fp: Board["footprints"][number]): number {
  const hc = rules.holeClearance ?? 0;
  return pad.type === "np_thru_hole" ? Math.max(hc, pad.clearance ?? fp.clearance ?? 0, slotted(pad) ? (rules.copperEdgeClearance ?? 0) : 0) : hc;
}

/** A hole: round (radius r at `at`), or a slot whose middle line runs from `at` to `to`. */
interface Hole {
  at: Point;
  r: number;
  to?: Point;
}

/** A pad's hole, a slot along its longer side (an oval drill, a connector's shield tab), or none. */
function padHole(pad: Pad): Hole | undefined {
  const h = holeShape(pad);
  if (!h || h.kind !== "seg" || !h.r) return undefined;
  return { at: h.a, r: h.r, ...(Math.hypot(h.b.x - h.a.x, h.b.y - h.a.y) > 1e-9 ? { to: h.b } : {}) };
}

/** How far a point is from a hole's edge (negative inside it). */
function holeGap(p: Point, h: Hole): number {
  const b = h.to ?? h.at;
  const dx = b.x - h.at.x, dy = b.y - h.at.y, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p.x - h.at.x) * dx + (p.y - h.at.y) * dy) / L)) : 0;
  return Math.hypot(p.x - h.at.x - t * dx, p.y - h.at.y - t * dy) - h.r;
}

/** Every drilled pad hole on the board, of any net. */
function drilledHoles(board: Pick<Board, "footprints" | "vias">): Hole[] {
  const out: Hole[] = [];
  for (const fp of board.footprints)
    for (const pad of fp.pads) {
      const h = padHole(pad);
      if (h) out.push(h);
    }
  for (const v of board.vias) out.push({ at: v.at, r: v.drill / 2 });
  return out;
}

/** The holes of vias among copper items: routes made but not on the board yet. Their drill is their net class's. */
function viaHoles(rules: DesignRules, items: CopperItem[]): Array<{ at: Point; r: number; net: string }> {
  const out: Array<{ at: Point; r: number; net: string }> = [];
  for (const it of items) {
    const sh = it.shapes[0];
    // The board's own vias are its (board.vias, with their drill); a made one has no file uuid.
    if (it.item.kind === "via" && sh?.kind === "seg" && !it.item.uuid) out.push({ at: sh.a, r: netClassOf(rules, it.item.net ?? "").viaDrill / 2, net: it.item.net ?? "" });
  }
  return out;
}

/** A new via's hole keeps the board's hole clearance from other nets' copper (tracks, pads, vias; not zones, refilled round it). */
function holeClearOfCopper(items: CopperItem[], rules: DesignRules, v: Point, drill: number, net: string): boolean {
  const hc = rules.holeClearance ?? 0;
  if (hc <= 0) return true;
  const hole: Shape = { kind: "seg", a: v, b: v, r: drill / 2 };
  const reach = drill / 2 + hc;
  for (const it of items) {
    if (it.item.kind === "zone" || (net && it.item.net === net)) continue;
    if (it.box.x0 > v.x + reach || it.box.x1 < v.x - reach || it.box.y0 > v.y + reach || it.box.y1 < v.y - reach) continue;
    if (it.shapes.some((sh) => shapeDistance(hole, sh, hc).dist < hc - 1e-6)) return false;
  }
  return true;
}

/** A via's hole keeps the hole-to-hole distance from every other hole, and its copper the hole clearance from bare holes. */
function holesClear(board: Pick<Board, "footprints" | "vias">, rules: DesignRules, v: Point, via: { size: number; drill: number }, extra: Point[] = [], more: Array<{ at: Point; r: number }> = []): boolean {
  const h2h = rules.minHoleToHole ?? 0.25;
  for (const fp of board.footprints)
    for (const pad of fp.pads) {
      const h = padHole(pad);
      if (!h) continue;
      const gap = holeGap(v, h);
      if (gap - via.drill / 2 < h2h) return false;
      if (pad.type === "np_thru_hole" && gap - via.size / 2 < holeClearanceOf(rules, pad, fp)) return false;
    }
  for (const o of [...board.vias.map((x) => ({ at: x.at, r: x.drill / 2 })), ...extra.map((at) => ({ at, r: via.drill / 2 })), ...more])
    if (Math.hypot(o.at.x - v.x, o.at.y - v.y) - o.r - via.drill / 2 < h2h) return false;
  return true;
}

/** Is the point inside the pad's rectangle? */
function padHas(pad: { at: Point; size: Point; rotation: number }, p: Point): boolean {
  const r = (pad.rotation * Math.PI) / 180;
  const dx = p.x - pad.at.x;
  const dy = p.y - pad.at.y;
  // Into the pad's frame (KiCad angles are counter-clockwise on screen).
  const x = dx * Math.cos(r) - dy * Math.sin(r);
  const y = dx * Math.sin(r) + dy * Math.cos(r);
  return Math.abs(x) <= pad.size.x / 2 && Math.abs(y) <= pad.size.y / 2;
}

/** Whether a track of this width from `a` to `b` would reach into a rule area that keeps tracks off its layer. */
function inNoTrackArea(board: Board, a: Point, b: Point, width: number, layer: string): boolean {
  const cross = (p: Point, q: Point, c: Point, d: Point) => {
    const o = (u: Point, v: Point, w: Point) => Math.sign((v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x));
    return o(p, q, c) !== o(p, q, d) && o(c, d, p) !== o(c, d, q);
  };
  const near = (p: Point, c: Point, d: Point) => {
    const dx = d.x - c.x, dy = d.y - c.y, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((p.x - c.x) * dx + (p.y - c.y) * dy) / l2)) : 0;
    return Math.hypot(p.x - (c.x + t * dx), p.y - (c.y + t * dy));
  };
  return board.zones.some((z) => {
    if (!z.noTracks || z.outline.length < 3 || !onLayer(board, z.layers, layer)) return false;
    if (insidePolygon(z.outline, a) || insidePolygon(z.outline, b)) return true;
    return z.outline.some((c, k) => {
      const d = z.outline[(k + 1) % z.outline.length]!;
      // Crossing an edge, or running closer to one than half the track.
      return cross(a, b, c, d) || Math.min(near(a, c, d), near(b, c, d), near(c, a, b), near(d, a, b)) < width / 2 - 1e-6;
    });
  });
}

/** Whether a via of this radius at `v` would reach into a rule area that keeps vias out. */
function inNoViaArea(board: Board, v: Point, r: number): boolean {
  return board.zones.some(
    (z) =>
      z.noVias &&
      z.outline.length >= 3 &&
      (insidePolygon(z.outline, v) ||
        z.outline.some((p, k) => {
          const q = z.outline[(k + 1) % z.outline.length]!;
          const dx = q.x - p.x, dy = q.y - p.y, l2 = dx * dx + dy * dy;
          const t = l2 ? Math.max(0, Math.min(1, ((v.x - p.x) * dx + (v.y - p.y) * dy) / l2)) : 0;
          return Math.hypot(v.x - (p.x + t * dx), v.y - (p.y + t * dy)) < r;
        })),
  );
}

/** Whether a zone's layer list (which may hold "*.Cu" or "F&B.Cu") covers a copper layer. */
function onLayer(board: Board, layers: string[], layer: string): boolean {
  const outer = layer === board.copperLayers[0] || layer === board.copperLayers[board.copperLayers.length - 1];
  return layers.includes(layer) || layers.includes("*.Cu") || (outer && layers.includes("F&B.Cu"));
}

/** Mark the cells where a disc of radius `half` would reach into the polygon. */
function blockArea(g: Grid, cells: Uint8Array, poly: Point[], half: number): void {
  if (poly.length < 3) return;
  const at = (i: number, j: number) => ({ x: g.x0 + i * g.pitch, y: g.y0 + j * g.pitch });
  const xs = poly.map((p) => p.x), ys = poly.map((p) => p.y);
  const i0 = Math.max(0, Math.floor((Math.min(...xs) - half - g.x0) / g.pitch)), i1 = Math.min(g.W - 1, Math.ceil((Math.max(...xs) + half - g.x0) / g.pitch));
  const j0 = Math.max(0, Math.floor((Math.min(...ys) - half - g.y0) / g.pitch)), j1 = Math.min(g.H - 1, Math.ceil((Math.max(...ys) + half - g.y0) / g.pitch));
  const near = (p: Point) =>
    poly.some((a, k) => {
      const b = poly[(k + 1) % poly.length]!;
      const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)) < half;
    });
  for (let j = j0; j <= j1; j++)
    for (let i = i0; i <= i1; i++) {
      const p = at(i, j);
      if (insidePolygon(poly, p) || near(p)) cells[j * g.W + i] = 1;
    }
}

function insidePolygon(poly: Point[], p: Point): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

interface Stub {
  start: Point;
  end: Point;
  layer: string;
  /** A neck's width (narrower than the net's track). */
  width?: number;
}

/**
 * Stubs out of the pad of `net` at `at` at the widest width under `width` that fits (in 0.05 mm
 * steps, not below the board's minimum track width, nor 0.1 mm), out to where the full width clears
 * its neighbours. Only for a pad a track `width` wide can't leave for the other pads of its own
 * footprint: a neck is for a fine pitch, not for routes crowding a pad, which are routed round or
 * lifted instead.
 */
function padNecks(board: Board, rules: DesignRules, items: CopperItem[], at: Point, net: string, width: number): Stub[] {
  const fp = board.footprints.find((f) => f.pads.some((p) => p.net === net && Math.hypot(p.at.x - at.x, p.at.y - at.y) < 1e-6));
  if (!fp) return [];
  const own = items.filter((it) => it.logicalPad?.startsWith(`${fp.uuid}\0`));
  if (padStubs(board, rules, own, at, net, width).length) return [];
  const least = Math.max(rules.minTrackWidth ?? 0, 0.1);
  const widths: number[] = [];
  for (let w = Math.round((width - 0.05) * 100) / 100; w > least + 1e-9; w = Math.round((w - 0.05) * 100) / 100) widths.push(w);
  if (least < width - 1e-9) widths.push(least);
  for (const w of widths) {
    const stubs = padStubs(board, rules, items, at, net, w, width);
    if (stubs.length) return stubs.map((st) => ({ ...st, width: w }));
  }
  return [];
}

/**
 * Straight stubs out of the pad at `at` along its long side, clear of other nets: away from its
 * part first, then inwards (under a connector's body, where there is room behind the pad row).
 * Each is `width` wide and ends where a track `onward` wide clears the pad's neighbours.
 */
function padStubs(board: Board, rules: DesignRules, items: CopperItem[], at: Point, net: string, width: number, onward = width): Stub[] {
  const out: Stub[] = [];
  const solid = items.filter((it) => it.item.kind !== "zone");
  for (const fp of board.footprints)
    for (const pad of fp.pads) {
      if (pad.net !== net || Math.hypot(pad.at.x - at.x, pad.at.y - at.y) > 1e-6) continue;
      const r = (pad.rotation * Math.PI) / 180;
      const along = pad.size.x >= pad.size.y ? { x: Math.cos(r), y: -Math.sin(r) } : { x: Math.sin(r), y: Math.cos(r) };
      const k = along.x * (pad.at.x - fp.at.x) + along.y * (pad.at.y - fp.at.y);
      if (Math.abs(k) < 1e-6) continue;
      const len = Math.max(pad.size.x, pad.size.y) / 2 + netClassOf(rules, net).clearance + onward / 2 + 0.05;
      const layers = pad.layers.flatMap((l) => (board.copperLayers.includes(l) ? [l] : l === "*.Cu" || l === "F&B.Cu" ? [board.copperLayers[0]!] : []));
      for (const sign of k > 0 ? [1, -1] : [-1, 1]) {
        const end = { x: pad.at.x + sign * along.x * len, y: pad.at.y + sign * along.y * len };
        const layer = layers.find((l) => !trackConflicts(solid, rules, { a: pad.at, b: end, width, layer: l, net }).length);
        if (layer && trackClearsHoles(board, rules, pad.at, end, width, net, viaHoles(rules, items)) && !inNoTrackArea(board, pad.at, end, width, layer)) out.push({ start: pad.at, end, layer });
      }
    }
  return out;
}

/**
 * Walkaround for interactive routing: paths from the route's last corner to
 * the cursor on one layer, around other nets' copper. Obstacle maps are built
 * once per layer and kept for the whole route (the board doesn't change while
 * a route is being drawn), so each cursor move is just a bounded search.
 */
/** Tracks a shove moves: the runs it removes (by uuid) and their replacements. */
export interface ShoveResult {
  remove: string[];
  add: Array<{ net: string; layer: string; width: number; points: Point[] }>;
}

const ptKey = (p: Point) => `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)}`;

function itemOf(net: string, layer: string, points: Point[], width: number): CopperItem {
  const shapes: Shape[] = [];
  for (let i = 1; i < points.length; i++) shapes.push({ kind: "seg", a: points[i - 1]!, b: points[i]!, r: width / 2 });
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p.x - width / 2); y0 = Math.min(y0, p.y - width / 2); x1 = Math.max(x1, p.x + width / 2); y1 = Math.max(y1, p.y + width / 2);
  }
  return { shapes, layers: new Set([layer]), item: { kind: "track", net, description: `Track [${net}] on ${layer}` }, ruleLayer: layer, box: { x0, y0, x1, y1 } };
}

/**
 * An interactive router for one net at a time: walkaround (`path`) and shove
 * (`shove`). Obstacle maps are built once per layer and reused while the
 * cursor moves.
 */
export class InteractiveRouter {
  private grid: Grid | undefined;
  private maps = new Map<string, { blocked: Uint8Array; hard: Uint8Array }>();
  /** Why the last `shove` returned undefined, for the user. */
  failure: string | undefined;

  constructor(
    private board: Board,
    private rules: DesignRules,
    private items: CopperItem[],
    private net: string,
    private width: number,
    private pitch = 0.1,
  ) {
    this.grid = makeGrid(board, pitch);
  }

  /** Obstacles on `layer`; with `throughTracks`, other nets' tracks don't count (shove moves them). */
  private map(layer: string, throughTracks = false) {
    const key = `${layer}|${throughTracks}`;
    let m = this.maps.get(key);
    if (!m && this.grid) {
      const items = throughTracks ? this.items.filter((it) => it.item.kind !== "track" || it.item.net === this.net) : this.items;
      this.maps.set(key, (m = obstacles(this.grid, this.board, this.rules, items, this.net, layer, this.width / 2)));
    }
    return m;
  }

  /**
   * Corners of a clear path from `from` to `to` on `layer` (both included),
   * or undefined when there is none within the search budget. With
   * `throughTracks` the path may cross other nets' tracks (for shoving).
   */
  path(from: Point, to: Point, layer: string, opts: { throughTracks?: boolean; maxExpanded?: number } = {}): Point[] | undefined {
    const g = this.grid;
    const m = this.map(layer, opts.throughTracks);
    if (!g || !m) return undefined;
    const s = cellOf(g, from);
    const t = cellOf(g, to);
    if (s < 0 || t < 0) return undefined;
    if (s === t) return [from, to];
    // A copy, freed around both ends (they may sit on our own pads, inside neighbours' halos).
    const work = { blocked: m.blocked.slice(), hard: m.hard };
    freeAround(g, work, s, this.width / 2);
    freeAround(g, work, t, this.width / 2);
    const cells = search(g, [work.blocked], undefined, 0, { cell: s, layers: [0] }, { cell: t, layers: [0] }, opts.maxExpanded ?? 150_000);
    if (!cells) return undefined;
    return corners(g, cells.map(([, c]) => c), from, to);
  }

  /**
   * Push other nets' tracks out of the way of a new route: each run of tracks
   * the route would violate is rerouted between its fixed ends, close to where
   * it was, around the new route. Pads, vias and anything else are never
   * moved, and a run whose bends carry a via, a pad or a branch stays put.
   * Returns what to change ({remove: [], add: []} when nothing is in the way),
   * or undefined when the route can't be made clear this way.
   */
  shove(runs: Array<{ layer: string; points: Point[] }>): ShoveResult | undefined {
    this.failure = undefined;
    const fail = (why: string) => {
      this.failure = why;
      return undefined;
    };
    const ours = runs.filter((r) => r.points.length > 1).map((r) => itemOf(this.net, r.layer, r.points, this.width));
    const removed = new Set<string>();
    const added: CopperItem[] = [];
    const result: ShoveResult = { remove: [], add: [] };
    // Zones are refilled around the result, so they aren't in the way; nor is the route itself
    // (a route without a net would otherwise clash with its own segments).
    const own = new Set(ours.map((o) => o.item));
    const current = () => [...this.items.filter((it) => !removed.has(it.item.uuid ?? "") && it.item.kind !== "zone"), ...ours, ...added];

    for (const run of runs) {
      for (let i = 1; i < run.points.length; i++) {
        const hits = trackConflicts(current(), this.rules, { a: run.points[i - 1]!, b: run.points[i]!, width: this.width, layer: run.layer, net: this.net });
        for (const h of hits) {
          if (own.has(h.with)) continue;
          if (!h.with.uuid && h.with.kind === "track") return fail("no room: two pushed tracks would clash");
          if (h.with.kind !== "track" || !h.with.uuid) return fail(`${h.with.kind === "pad" ? `pad ${h.with.pad ?? ""} of ${h.with.reference ?? "?"}` : h.with.kind} is in the way`);
          if (this.board.tracks.find((t) => t.uuid === h.with.uuid)?.mid) return fail(`an arc of ${h.with.net} is in the way`);
          if (removed.has(h.with.uuid)) continue;
          const moved = this.pushRun(h.with.uuid, run.layer, ours, removed, added, 0);
          if (typeof moved === "string") return fail(moved);
          result.remove.push(...moved.remove);
          result.add.push(...moved.add);
        }
      }
    }
    // Everything changed must be clear of everything else.
    const all = current();
    for (const it of [...ours, ...added]) {
      const layer = [...it.layers][0]!;
      for (const sh of it.shapes) {
        if (sh.kind !== "seg") continue;
        const left = trackConflicts(all, this.rules, { a: sh.a, b: sh.b, width: sh.r * 2, layer, net: it.item.net }).filter((h) => h.with !== it.item && !(own.has(it.item) && own.has(h.with)));
        if (left.length) return fail(`no room: ${left[0]!.with.description} would be too close`);
      }
    }
    return result;
  }

  /**
   * Reroute the run of `net` tracks around track `uuid`, clear of `ours` and earlier shoves. When
   * other nets' tracks leave it no room, it may push those in turn (up to three deep), each
   * around everything moved before it; a branch that can't be made clear is undone.
   */
  private pushRun(uuid: string, layer: string, ours: CopperItem[], removed: Set<string>, added: CopperItem[], depth: number): ShoveResult | string {
    const first = this.board.tracks.find((t) => t.uuid === uuid);
    if (!first) return "track not found";
    const net = first.net;
    const width = first.width;
    const tracks = this.board.tracks.filter((t) => t.net === net && t.layer === layer && !t.mid && !removed.has(t.uuid ?? ""));
    // Degree of each vertex among this net's tracks on the layer, plus anything else of the net there.
    const degree = new Map<string, number>();
    for (const t of tracks) for (const p of [t.start, t.end]) degree.set(ptKey(p), (degree.get(ptKey(p)) ?? 0) + 1);
    const anchored = (p: Point) =>
      degree.get(ptKey(p)) !== 2 ||
      this.items.some((it) => it.item.net === net && (it.item.kind === "via" || it.item.kind === "pad") && it.layers.has(layer) && it.shapes.some((sh) => shapeDistance({ kind: "seg", a: p, b: p, r: 0 }, sh, 0.01).dist <= 1e-6));
    const tooClose = (p: Point) => {
      const probe = itemOf(net, layer, [p, p], width);
      return ours.some((o) => o.layers.has(layer) && o.shapes.some((s) => probe.shapes.some((q) => shapeDistance(q, s, 1).dist < Math.max(this.rules.minClearance, netClassOf(this.rules, net).clearance, netClassOf(this.rules, this.net).clearance) - 0.0005)));
    };
    // Grow the run from the hit track: through plain bends that are themselves in the way,
    // and through every bend that ours crosses between them.
    const run = new Set([first]);
    let ends = [first.start, first.end];
    for (let guard = 0; guard < 50; guard++) {
      let grew = false;
      ends = ends.map((e) => {
        if (anchored(e) || !tooClose(e)) return e;
        const next = tracks.find((t) => !run.has(t) && (ptKey(t.start) === ptKey(e) || ptKey(t.end) === ptKey(e)));
        if (!next) return e;
        run.add(next);
        grew = true;
        return ptKey(next.start) === ptKey(e) ? next.end : next.start;
      });
      if (!grew) break;
    }
    if (ends.some(tooClose)) return `${net} is held in place (a via, pad or branch) too close to the route`;
    const [a, b] = ends as [Point, Point];
    // Anything else of the net touching the run (a track ending on its middle, a pad it
    // passes over) must touch it at one of the fixed ends, or moving the run would cut it off.
    const runUuids = new Set([...run].map((t) => t.uuid));
    const runShapes = [...run].map((t): Shape => ({ kind: "seg", a: t.start, b: t.end, r: t.width / 2 }));
    const at = (p: Point): Shape => ({ kind: "seg", a: p, b: p, r: 0 });
    for (const it of this.items) {
      if (it.item.net !== net || !it.layers.has(layer) || it.item.kind === "zone" || runUuids.has(it.item.uuid ?? "")) continue;
      const touches = it.shapes.some((sh) => runShapes.some((r) => shapeDistance(r, sh, 0.01).dist <= 0));
      if (!touches) continue;
      if (!it.shapes.some((sh) => shapeDistance(at(a), sh, 0.01).dist <= 1e-6 || shapeDistance(at(b), sh, 0.01).dist <= 1e-6)) return `${net} has a connection along the track`;
    }

    // Reroute in a window around the run.
    const margin = 3;
    const pts = [...run].flatMap((t) => [t.start, t.end]);
    const g0 = this.grid;
    if (!g0) return "no board outline";
    const p = this.pitch;
    const wx0 = Math.max(g0.x0, Math.floor((Math.min(...pts.map((q) => q.x)) - margin - g0.x0) / p) * p + g0.x0);
    const wy0 = Math.max(g0.y0, Math.floor((Math.min(...pts.map((q) => q.y)) - margin - g0.y0) / p) * p + g0.y0);
    const wx1 = Math.max(...pts.map((q) => q.x)) + margin;
    const wy1 = Math.max(...pts.map((q) => q.y)) + margin;
    const win: Grid = { x0: wx0, y0: wy0, W: Math.ceil((wx1 - wx0) / p) + 1, H: Math.ceil((wy1 - wy0) / p) + 1, pitch: p, outline: g0.outline };
    for (const t of run) removed.add(t.uuid ?? "");
    const items = [...this.items.filter((it) => !removed.has(it.item.uuid ?? "") && it.item.kind !== "zone"), ...ours, ...added];
    const m = obstacles(win, this.board, this.rules, items, net, layer, width / 2);
    const s = cellOf(win, a);
    const t = cellOf(win, b);
    if (s < 0 || t < 0) return "off the board";
    freeAround(win, m, s, width / 2);
    freeAround(win, m, t, width / 2);
    const cells = search(win, [m.blocked], undefined, 0, { cell: s, layers: [0] }, { cell: t, layers: [0] }, 60_000);
    const mine = [...run].map((t) => t.uuid ?? "");
    if (cells) {
      const points = corners(win, cells.map(([, c]) => c), a, b);
      added.push(itemOf(net, layer, points, width));
      return { remove: mine, add: [{ net, layer, width, points }] };
    }
    if (depth >= 2) return `no room to move ${net}`;
    // No room among the other tracks: go through them, and push those that end up in the way.
    // Their ends stay where they are (that's where they connect), so those stay obstacles.
    const passable = (it: CopperItem) => it.item.kind === "track" && it.item.net !== net && !!it.item.uuid && !added.includes(it);
    const endsOf = items.filter(passable).flatMap((it) =>
      it.shapes.flatMap((sh): CopperItem[] => (sh.kind === "seg" ? [sh.a, sh.b].map((q) => ({ ...it, shapes: [{ kind: "seg" as const, a: q, b: q, r: sh.r }], box: { x0: q.x - sh.r, y0: q.y - sh.r, x1: q.x + sh.r, y1: q.y + sh.r } })) : [])),
    );
    const free = obstacles(win, this.board, this.rules, [...items.filter((it) => !passable(it)), ...endsOf], net, layer, width / 2);
    freeAround(win, free, s, width / 2);
    freeAround(win, free, t, width / 2);
    const through = search(win, [free.blocked], undefined, 0, { cell: s, layers: [0] }, { cell: t, layers: [0] }, 60_000);
    if (!through) return `no room to move ${net}`;
    const points = corners(win, through.map(([, c]) => c), a, b);
    const me = itemOf(net, layer, points, width);
    const keepRemoved = new Set(removed);
    const keepAdded = added.length;
    added.push(me);
    const out: ShoveResult = { remove: mine, add: [{ net, layer, width, points }] };
    const undo = (why: string) => {
      removed.clear();
      for (const u of keepRemoved) removed.add(u);
      added.length = keepAdded;
      return why;
    };
    for (let k = 1; k < points.length; k++) {
      const current = [...this.items.filter((it) => !removed.has(it.item.uuid ?? "") && it.item.kind !== "zone"), ...ours, ...added];
      for (const h of trackConflicts(current, this.rules, { a: points[k - 1]!, b: points[k]!, width, layer, net })) {
        if (h.with === me.item || h.with.net === net) continue;
        if (h.with.kind !== "track" || !h.with.uuid || removed.has(h.with.uuid)) return undo(`no room to move ${net}`);
        if (this.board.tracks.find((x) => x.uuid === h.with.uuid)?.mid) return undo(`an arc of ${h.with.net} is in the way`);
        const next = this.pushRun(h.with.uuid, layer, [...ours, me], removed, added, depth + 1);
        if (typeof next === "string") return undo(next);
        out.remove.push(...next.remove);
        out.add.push(...next.add);
      }
    }
    return out;
  }
}
