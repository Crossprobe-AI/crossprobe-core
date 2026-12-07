/**
 * Repeated channels in a design spec (spec.repeat): a group of parts copied as many times as a board
 * has identical channels (a three-phase bridge, four stepper drivers, eight input stages), instead of
 * typing each one out. Each copy gets the next free reference numbers, its nets renamed by the channel
 * (PH_A → PH_B, PH_C), its fixed positions moved by a pitch, and the board's entries for the renamed
 * nets (currents, widths, net classes, pours, length matching, power flags) copied with it. Nets the
 * copy does not rename (a supply, ground) stay shared.
 */
import type { DesignPart, DesignPlane, DesignSpec, DesignStitch } from "./design-spec.js";

export interface DesignRepeat {
  /** The group to copy (the parts' "group"). */
  group: string;
  /** How many channels there are, the group included: 3 for a three-phase bridge. */
  count: number;
  /**
   * How far each copy is moved from the one before, mm: its fixed positions and edge "along". The
   * placer puts a copy's other parts where it put the group's, moved by the pitch, where there is room,
   * so every channel is laid out alike.
   */
  pitch?: { x?: number; y?: number };
  /**
   * Names in the group's nets (a whole net name, or a part of one between _ - . / or + signs) → the
   * name for each copy, in order: { "A": ["B", "C"] } makes PH_A PH_B and PH_C, and GH_A GH_B and GH_C.
   * The group's name is renamed the same way when it has one of them, and numbered otherwise.
   */
  rename: Record<string, string[]>;
  /** Nets only the group uses that every copy is to join as well (a supply or ground is taken as shared without it). */
  shared?: string[];
}

/** A copied part of a repeat with a pitch: the part it copies, and how far its channel is from that one, mm. */
export interface RepeatCopy {
  from: string;
  dx: number;
  dy: number;
}

/** A net named as a supply or ground, which channels share. */
const SUPPLY = /^\/?(\+|-)?(\d+V\d*|GND\w*|[ADP]GND|V(CC|DD|EE|SS|BAT|BUS|IN|M|MOT|SYS|PP|REF)\w*)$/i;

/** The most channels a repeat may have, and repeats a spec may have. */
export const REPEAT_LIMITS = { count: 16, repeats: 8 };

const SPLIT = /([_\-./+ ])/;

/** A name with every renamed part replaced by copy `k`'s (0-based among the copies), or undefined when none is. */
function renamed(name: string, rename: Record<string, string[]>, k: number): string | undefined {
  if (rename[name]) return rename[name]![k];
  let changed = false;
  const out = name
    .split(SPLIT)
    .map((part) => {
      const to = rename[part]?.[k];
      if (to === undefined) return part;
      changed = true;
      return to;
    })
    .join("");
  return changed ? out : undefined;
}

/**
 * The spec with its repeats written out (and "repeat" taken off), or the problems that stop that. A
 * spec without "repeat" comes back as it is.
 */
export function expandRepeats(spec: DesignSpec): { spec: DesignSpec; problems: string[]; copies?: Record<string, RepeatCopy> } {
  const repeats = (spec as { repeat?: unknown }).repeat;
  if (repeats === undefined) return { spec, problems: [] };
  const problems: string[] = [];
  if (!Array.isArray(repeats) || repeats.length > REPEAT_LIMITS.repeats) return { spec, problems: [`"repeat" is a list of at most ${REPEAT_LIMITS.repeats} groups to copy`] };
  if (!Array.isArray(spec.parts)) return { spec, problems: [] };
  const { repeat: _, ...rest } = spec as DesignSpec & { repeat?: unknown };
  let out: DesignSpec = { ...rest, parts: [...spec.parts], board: spec.board && { ...spec.board } };
  const copied: Record<string, RepeatCopy> = {};
  const used = new Set(spec.parts.map((p) => p?.ref));
  const nextRef = (ref: string) => {
    // The number at the end, found by a scan (a regular expression backtracks on long runs of digits).
    let i = ref.length;
    while (i > 0 && ref.charCodeAt(i - 1) >= 48 && ref.charCodeAt(i - 1) <= 57) i--;
    const prefix = ref.slice(0, i);
    let n = i < ref.length ? Number(ref.slice(i)) : 1;
    while (used.has(`${prefix}${n}`)) n++;
    used.add(`${prefix}${n}`);
    return `${prefix}${n}`;
  };
  repeats.forEach((r: DesignRepeat, i) => {
    const at = `"repeat[${i}]"`;
    if (!r || typeof r !== "object") return void problems.push(`${at} is {"group", "count", "rename", "pitch"}`);
    const group = spec.parts.filter((p) => p?.group === r.group);
    if (typeof r.group !== "string" || !group.length) return void problems.push(`${at}: "group" names the parts' group to copy${typeof r.group === "string" ? `; no part is in group ${JSON.stringify(r.group)}` : ""}`);
    if (!Number.isInteger(r.count) || r.count < 2 || r.count > REPEAT_LIMITS.count) return void problems.push(`${at}: "count" is how many channels there are, the group included: 2 to ${REPEAT_LIMITS.count}`);
    const copies = r.count - 1;
    const rename = r.rename;
    if (!rename || typeof rename !== "object" || Array.isArray(rename) || !Object.keys(rename).length) return void problems.push(`${at}: "rename" maps a name in the group's nets to the name for each copy, e.g. {"A": ["B", "C"]}`);
    const badRename = Object.entries(rename).filter(([k, v]) => !k || !Array.isArray(v) || v.length !== copies || v.some((s) => typeof s !== "string" || !s));
    if (badRename.length) return void problems.push(`${at}: "rename" needs ${copies} name(s) for each of ${badRename.map(([k]) => JSON.stringify(k)).join(", ")}, one for each copy`);
    const pitch = r.pitch ?? {};
    if (typeof pitch !== "object" || [pitch.x, pitch.y].some((v) => v !== undefined && !(typeof v === "number" && Number.isFinite(v)))) return void problems.push(`${at}: "pitch" is {"x", "y"} in mm`);

    // A net only the group uses that no rename changes would be one net across every channel.
    const outside = new Set(spec.parts.filter((p) => p?.group !== r.group).flatMap((p) => Object.values(p?.pins ?? {})));
    const inside = [...new Set(group.flatMap((p) => Object.values(p.pins ?? {})))];
    if (r.shared !== undefined && (!Array.isArray(r.shared) || r.shared.some((n) => typeof n !== "string"))) return void problems.push(`${at}: "shared" lists net names`);
    const shared = new Set(r.shared ?? []);
    const stuck = inside.filter((n) => !outside.has(n) && renamed(n, rename, 0) === undefined && !shared.has(n) && !SUPPLY.test(n));
    if (stuck.length) problems.push(`${at}: ${stuck.slice(0, 5).join(", ")}${stuck.length > 5 ? ", …" : ""} ${stuck.length === 1 ? "is" : "are"} used only in group ${JSON.stringify(r.group)} but no "rename" changes ${stuck.length === 1 ? "it" : "them"}, so every copy would join ${stuck.length === 1 ? "it" : "them"}: name ${stuck.length === 1 ? "it" : "them"} with the channel (GH_A) and rename that part, or list ${stuck.length === 1 ? "it" : "them"} in "shared"`);
    // A net of the group's own whose copy is already used elsewhere: that channel was typed out too.
    // (A net that leaves the group, PH_A to the motor connector, meets its copies there: that is meant.)
    const clash = inside.filter((n) => !outside.has(n)).flatMap((n) => Array.from({ length: copies }, (_, k) => renamed(n, rename, k))).filter((n): n is string => !!n && outside.has(n));
    if (clash.length) problems.push(`${at}: ${[...new Set(clash)].slice(0, 5).join(", ")} ${clash.length === 1 ? "is" : "are"} already used outside the group, so a copy would join ${clash.length === 1 ? "it" : "them"}; take that channel out of the spec, or rename to other names`);
    if (stuck.length || clash.length) return;

    const ours = new Set(inside);
    // Only the group's own nets are renamed, on its parts and in the board's entries.
    const ren = (net: string, k: number) => (ours.has(net) ? renamed(net, rename, k) : undefined);
    const netOf = (net: string, k: number) => ren(net, k) ?? net;
    for (let k = 0; k < copies; k++) {
      const refs = new Map(group.map((p) => [p.ref, nextRef(p.ref)]));
      const name = renamed(r.group, rename, k) ?? `${r.group} ${k + 2}`;
      const dx = (pitch.x ?? 0) * (k + 1), dy = (pitch.y ?? 0) * (k + 1);
      const refIn = (s: string) => {
        const [ref, pin] = s.split(":");
        return refs.has(ref!) ? `${refs.get(ref!)}${pin !== undefined ? `:${pin}` : ""}` : s;
      };
      for (const p of group) {
        const place = p.place && { ...p.place };
        if (place) {
          if (place.x !== undefined) place.x += dx;
          if (place.y !== undefined) place.y += dy;
          if (place.along !== undefined) place.along += place.edge === "left" || place.edge === "right" ? dy : dx;
          if (place.near) place.near = refIn(place.near);
        }
        const copy: DesignPart = { ...p, ref: refs.get(p.ref)!, group: name, pins: Object.fromEntries(Object.entries(p.pins ?? {}).map(([pin, net]) => [pin, netOf(net, k)])), ...(place ? { place } : {}) };
        out.parts.push(copy);
        if (dx || dy) copied[copy.ref] = { from: p.ref, dx, dy };
      }
      // The board's entries for the group's renamed nets.
      const b = out.board;
      if (!b) continue;
      const more = (nets: string[]) => [...new Set([...nets, ...nets.map((n) => ren(n, k)).filter((n): n is string => !!n)])];
      if (b.currents) b.currents = { ...b.currents, ...Object.fromEntries(Object.entries(b.currents).flatMap(([n, a]) => (ren(n, k) ? [[ren(n, k)!, a]] : []))) };
      if (b.trackWidths) b.trackWidths = b.trackWidths.map((t) => ({ ...t, nets: more(t.nets) }));
      if (b.netClasses) b.netClasses = b.netClasses.map((c) => ({ ...c, nets: more(c.nets) }));
      if (b.planes)
        b.planes = [
          ...b.planes,
          ...spec.board.planes!.flatMap((pl): DesignPlane[] => {
            const net = ren(pl.net, k);
            if (!net) return [];
            const a = pl.area;
            const area = !a ? undefined : "around" in a ? { ...a, around: Array.isArray(a.around) ? a.around.map(refIn) : refIn(a.around) } : { ...a, x: a.x + dx, y: a.y + dy };
            return [{ ...pl, net, ...(area ? { area } : {}) }];
          }),
        ];
      if (b.stitch)
        b.stitch = [
          ...b.stitch,
          ...spec.board.stitch!.flatMap((st): DesignStitch[] => {
            const net = ren(st.net, k);
            if (!net) return [];
            const a = st.area;
            const area = !a ? undefined : "around" in a ? { ...a, around: Array.isArray(a.around) ? a.around.map(refIn) : refIn(a.around) } : { ...a, x: a.x + dx, y: a.y + dy };
            return [{ ...st, net, ...(area ? { area } : {}) }];
          }),
        ];
      if (b.lengthMatch)
        b.lengthMatch = [
          ...b.lengthMatch,
          ...spec.board.lengthMatch!.filter((g) => g.nets.some((n) => ren(n, k))).map((g) => ({ ...g, nets: g.nets.map((n) => netOf(n, k)), ...(g.name ? { name: `${g.name} ${k + 2}` } : {}) })),
        ];
      if (out.powerFlags) out = { ...out, powerFlags: more(out.powerFlags) };
      // A copy keeps away from what its group does, and what keeps away from its group keeps away from it.
      if (out.groups) {
        const groups = { ...out.groups };
        if (groups[r.group]) groups[name] = { ...groups[r.group] };
        for (const [g, w] of Object.entries(groups)) if (w?.awayFrom?.includes(r.group) && !w.awayFrom.includes(name)) groups[g] = { ...w, awayFrom: [...w.awayFrom, name] };
        out = { ...out, groups };
      }
      // A signal chain wholly in the group: each copy has its own.
      if (out.chains) {
        const own = (spec.chains ?? []).filter((c) => Array.isArray(c) && c.length && c.every((ref) => refs.has(ref)));
        if (own.length) out = { ...out, chains: [...out.chains, ...own.map((c) => c.map((ref) => refs.get(ref)!))] };
      }
    }
  });
  if (problems.length) return { spec, problems };
  return Object.keys(copied).length ? { spec: out, problems: [], copies: copied } : { spec: out, problems: [] };
}
