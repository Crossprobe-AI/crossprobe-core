/**
 * Kelvin connections in a design spec (a part's "kelvin"): a sense line that leaves a current shunt's
 * pad on a net of its own, so that the amplifier measures the voltage across the shunt and not the
 * drop along the copper that carries the current. Each listed pin gets a net tie (KiCad's
 * Device:NetTie_2) beside its pad, joining the pin's net to the sense net there, and nowhere else.
 * The builder routes the tie's other pad to the shunt's pad before anything else and keeps the tie out
 * of the pours, so that the two nets meet at the pad.
 */
import type { DesignPart, DesignSpec } from "./design-spec.js";

/** The tie each Kelvin pin gets: KiCad's two-pad net tie, with 0.5 mm pads. */
export const KELVIN_TIE = { symbol: "Device:NetTie_2", footprint: "NetTie:NetTie-2_SMD_Pad0.5mm", value: "NetTie" } as const;

/**
 * The "why" of each tie the expansion adds, which also tells the builder which parts are Kelvin ties
 * (a repeat copies it, with the tie, to every channel; the pad is the one its place.near names).
 */
export const KELVIN_WHY = "Kelvin connection: the sense line (pin 2's net) meets the shunt pin's net (pin 1's) only here, at the pad its place.near names";

/** A net tie the expansion added: its reference, the shunt's reference and pin, and the two nets. */
export interface KelvinTie {
  ref: string;
  /** The shunt and the pin whose pad the tie sits at, "R1:2". */
  at: string;
  /** The pin's net (the tie's pad 1) and the sense net (its pad 2). */
  net: string;
  sense: string;
}

/**
 * The spec with each part's "kelvin" written out as net ties (and the key taken off), the ties added,
 * or the problems that stop that. A spec without "kelvin" comes back as it is.
 */
export function expandKelvin(spec: DesignSpec): { spec: DesignSpec; ties: KelvinTie[]; problems: string[] } {
  if (!spec.parts.some((p) => (p as { kelvin?: unknown }).kelvin !== undefined)) return { spec, ties: [], problems: [] };
  const problems: string[] = [];
  const ties: KelvinTie[] = [];
  const taken = new Set(spec.parts.map((p) => p.ref));
  let n = 0;
  const next = () => {
    do n++;
    while (taken.has(`NT${n}`));
    taken.add(`NT${n}`);
    return `NT${n}`;
  };
  const parts: DesignPart[] = [];
  const added: DesignPart[] = [];
  for (const part of spec.parts) {
    const { kelvin, ...rest } = part as DesignPart & { kelvin?: unknown };
    parts.push(rest);
    if (kelvin === undefined) continue;
    const at = `${part.ref}: "kelvin"`;
    if (!kelvin || typeof kelvin !== "object" || Array.isArray(kelvin) || !Object.keys(kelvin).length) {
      problems.push(`${at} maps a pin to the net of its sense line, e.g. {"2": "ISENSE_A"}`);
      continue;
    }
    for (const [pin, sense] of Object.entries(kelvin as Record<string, unknown>)) {
      const net = part.pins?.[pin];
      if (typeof sense !== "string" || !sense.trim()) problems.push(`${at}: pin ${pin} needs the name of its sense net`);
      else if (net === undefined) problems.push(`${at} names pin ${JSON.stringify(pin)}, which is not among its connected pins (${Object.keys(part.pins ?? {}).join(", ")})`);
      else if (sense === net) problems.push(`${at}: the sense net of pin ${pin} is the pin's own net ${net}; give the sense line a net of its own (what the amplifier's input connects to)`);
      else {
        const ref = next();
        ties.push({ ref, at: `${part.ref}:${pin}`, net, sense });
        added.push({
          ref,
          ...KELVIN_TIE,
          pins: { "1": net, "2": sense },
          place: { near: `${part.ref}:${pin}` },
          ...(part.group !== undefined ? { group: part.group } : {}),
          why: KELVIN_WHY,
        });
      }
    }
  }
  return problems.length ? { spec, ties: [], problems } : { spec: { ...spec, parts: [...parts, ...added] }, ties, problems };
}
