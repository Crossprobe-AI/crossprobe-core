/**
 * KiCad 5 symbol libraries (`.lib`, "EESchema-LIBRARY Version 2.x") read into the current
 * `.kicad_sym` form, so that a part found only in an old library can be used. What a part needs to
 * connect is kept exactly: its pins (number, name, type, shape, place, orientation, length, unit
 * and body style), its fields and its footprint filters. Its drawing (rectangles, polylines,
 * circles, arcs, curves and texts) is carried over as drawn.
 *
 * The legacy format, in mils with Y up (as `.kicad_sym`, in mm):
 *   DEF name ref unused textOffset drawNumbers drawNames unitCount L|F N|P
 *   F<n> "text" x y size H|V V|I hjust vjust+italic+bold ["name"]
 *   $FPLIST … $ENDFPLIST, ALIAS a b …
 *   DRAW … ENDDRAW: S, P, C, A, T, B and X (pins), each with its unit and body style
 * Unit 0 and body style 0 mean "all": they go to the `Name_0_*` and `Name_*_0` drawings.
 */

const MIL = 0.0254;
const mm = (mils: string | number) => {
  const v = Math.round(Number(mils) * MIL * 1e4) / 1e4;
  return Object.is(v, -0) ? "0" : String(v);
};
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const PIN_TYPES: Record<string, string> = {
  I: "input",
  O: "output",
  B: "bidirectional",
  T: "tri_state",
  P: "passive",
  U: "unspecified",
  W: "power_in",
  w: "power_out",
  C: "open_collector",
  E: "open_emitter",
  N: "no_connect",
};
const PIN_SHAPES: Record<string, string> = {
  "": "line",
  I: "inverted",
  C: "clock",
  CI: "inverted_clock",
  IC: "inverted_clock",
  L: "input_low",
  CL: "clock_low",
  LC: "clock_low",
  V: "output_low",
  F: "edge_clock_high",
  X: "non_logic",
};
const ORIENTATION: Record<string, number> = { R: 0, U: 90, L: 180, D: 270 };
const FILL: Record<string, string> = { F: "outline", f: "background", N: "none" };
const FIELD_NAMES = ["Reference", "Value", "Footprint", "Datasheet"];

/** Whether the text is a KiCad 5 symbol library. */
export function isLegacySymbolLibrary(text: string): boolean {
  return /^EESchema-LIBRARY\b/.test(text.trimStart());
}

/** The names of the symbols (and their aliases) a KiCad 5 library holds. */
export function legacySymbolNames(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = tokens(line);
    if (t[0] === "DEF") names.push(t[1]!.replace(/^~/, ""));
    else if (t[0] === "ALIAS") names.push(...t.slice(1));
  }
  return names;
}

/** Splits a line into words; a quoted word keeps its spaces (with \" inside). */
function tokens(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i]!)) {
      i++;
      continue;
    }
    if (line[i] === '"') {
      let s = "";
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) i++;
        s += line[i++];
      }
      i++;
      out.push(s);
      continue;
    }
    let s = "";
    while (i < line.length && !/\s/.test(line[i]!)) s += line[i++];
    out.push(s);
  }
  return out;
}

function effects(size: string, opts: { hide?: boolean; justify?: string[]; italic?: boolean; bold?: boolean } = {}): string {
  const font = `(font (size ${mm(size)} ${mm(size)})${opts.italic ? " (italic yes)" : ""}${opts.bold ? " (bold yes)" : ""})`;
  return `(effects ${font}${opts.justify?.length ? ` (justify ${opts.justify.join(" ")})` : ""}${opts.hide ? " (hide yes)" : ""})`;
}

/** A field line (F0 … Fn) as a property. */
function property(t: string[]): { name: string; text: string } {
  const n = Number(t[0]!.slice(1));
  const [, text = "", x = "0", y = "0", size = "50", orient = "H", vis = "V", hj = "C", rest = "CNN"] = t;
  const name = n < FIELD_NAMES.length ? FIELD_NAMES[n]! : (t[9] ?? `Field${n}`);
  const justify = [hj === "L" ? "left" : hj === "R" ? "right" : "", rest[0] === "T" ? "top" : rest[0] === "B" ? "bottom" : ""].filter(Boolean);
  return {
    name,
    text: `(property ${quote(name)} ${quote(text)} (at ${mm(x)} ${mm(y)} ${orient === "V" ? 90 : 0}) ${effects(size, { hide: vis === "I", justify, italic: rest[1] === "I", bold: rest[2] === "B" })})`,
  };
}

const stroke = (width: string) => `(stroke (width ${mm(width)}) (type solid))`;
const fill = (f: string | undefined) => `(fill (type ${FILL[f ?? "N"] ?? "none"}))`;

/**
 * One drawing item, or undefined for one this reader doesn't know. Its unit and body style come
 * back beside it, to put it in the right drawing.
 */
function drawItem(t: string[]): { unit: number; style: number; text: string; pin?: boolean } | undefined {
  switch (t[0]) {
    case "S": {
      const [, x1, y1, x2, y2, unit, style, width, f] = t;
      return { unit: Number(unit), style: Number(style), text: `(rectangle (start ${mm(x1!)} ${mm(y1!)}) (end ${mm(x2!)} ${mm(y2!)}) ${stroke(width!)} ${fill(f)})` };
    }
    case "P":
    case "B": {
      const n = Number(t[1]);
      const [unit, style, width] = [t[2], t[3], t[4]];
      const pts: string[] = [];
      for (let k = 0; k < n; k++) pts.push(`(xy ${mm(t[5 + 2 * k]!)} ${mm(t[6 + 2 * k]!)})`);
      const f = t[5 + 2 * n];
      return { unit: Number(unit), style: Number(style), text: `(${t[0] === "P" ? "polyline" : "bezier"} (pts ${pts.join(" ")}) ${stroke(width!)} ${fill(f)})` };
    }
    case "C": {
      const [, x, y, r, unit, style, width, f] = t;
      return { unit: Number(unit), style: Number(style), text: `(circle (center ${mm(x!)} ${mm(y!)}) (radius ${mm(r!)}) ${stroke(width!)} ${fill(f)})` };
    }
    case "A": {
      // Centre, radius, start and end angles (tenths of a degree), then the end points themselves.
      const [, x, y, r, a1, a2, unit, style, width, f, sx, sy, ex, ey] = t;
      const cx = Number(x), cy = Number(y), rad = Number(r);
      const from = Number(a1) / 10, to = Number(a2) / 10;
      // The arc runs counter-clockwise from its start to its end, the shorter way (KiCad 5 kept arcs
      // under 180°, and stored the angles in either order).
      let span = to - from;
      while (span > 180) span -= 360;
      while (span < -180) span += 360;
      const mid = ((from + span / 2) * Math.PI) / 180;
      let start = sx !== undefined ? [Number(sx), Number(sy)] : [cx + rad * Math.cos((from * Math.PI) / 180), cy + rad * Math.sin((from * Math.PI) / 180)];
      let end = ex !== undefined ? [Number(ex), Number(ey)] : [cx + rad * Math.cos((to * Math.PI) / 180), cy + rad * Math.sin((to * Math.PI) / 180)];
      const m = [cx + rad * Math.cos(mid), cy + rad * Math.sin(mid)];
      // Written clockwise (in the file's Y-up coordinates), as KiCad writes arcs.
      if ((m[0]! - start[0]!) * (end[1]! - start[1]!) - (m[1]! - start[1]!) * (end[0]! - start[0]!) > 0) [start, end] = [end, start];
      return {
        unit: Number(unit),
        style: Number(style),
        text: `(arc (start ${mm(start[0]!)} ${mm(start[1]!)}) (mid ${mm(m[0]!)} ${mm(m[1]!)}) (end ${mm(end[0]!)} ${mm(end[1]!)}) ${stroke(width!)} ${fill(f)})`,
      };
    }
    case "T": {
      // T angle x y size hidden unit style text [italic bold hjust vjust]; ~ stands for a space in an unquoted text.
      const [, angle, x, y, size, hidden, unit, style, raw = "", italic, bold, hj = "C", vj = "C"] = t;
      const text = raw.replace(/~/g, " ");
      const justify = [hj === "L" ? "left" : hj === "R" ? "right" : "", vj === "T" ? "top" : vj === "B" ? "bottom" : ""].filter(Boolean);
      return {
        unit: Number(unit),
        style: Number(style),
        text: `(text ${quote(text)} (at ${mm(x!)} ${mm(y!)} ${Number(angle) / 10}) ${effects(size!, { hide: hidden === "1", justify, italic: italic === "Italic", bold: Number(bold) > 0 })})`,
      };
    }
    case "X": {
      // X name number x y length orientation numberSize nameSize unit style type [shape]; N in the shape hides the pin.
      const [, name = "~", number = "", x, y, length, orient = "R", numberSize, nameSize, unit, style, type = "U", shape = ""] = t;
      const hidden = shape.includes("N");
      const kind = PIN_SHAPES[shape.replace("N", "")] ?? "line";
      return {
        unit: Number(unit),
        style: Number(style),
        pin: true,
        text:
          `(pin ${PIN_TYPES[type] ?? "unspecified"} ${kind} (at ${mm(x!)} ${mm(y!)} ${ORIENTATION[orient] ?? 0}) (length ${mm(length!)})${hidden ? " (hide yes)" : ""} ` +
          `(name ${quote(name)} ${effects(nameSize!)}) (number ${quote(number)} ${effects(numberSize!)}))`,
      };
    }
  }
  return undefined;
}

/**
 * A KiCad 5 symbol library as the text of a `.kicad_sym` library (KiCad 6 and later). Throws if the
 * text is not one.
 */
export function legacySymbolLibrary(text: string): string {
  if (!isLegacySymbolLibrary(text)) throw new Error("not a KiCad 5 symbol library: it should start with EESchema-LIBRARY");
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const t = tokens(lines[i]!);
    if (t[0] !== "DEF") continue;
    const [, rawName = "", , , offset = "40", drawNumbers = "Y", drawNames = "Y", unitCount = "1", locked = "F", flag = "N"] = t;
    const name = rawName.replace(/^~/, "");
    const props: Array<{ name: string; text: string }> = [];
    const filters: string[] = [];
    const aliases: string[] = [];
    const parts = new Map<string, string[]>();
    let inFilters = false, inDraw = false;
    for (i++; i < lines.length; i++) {
      const line = lines[i]!;
      const w = tokens(line);
      if (w[0] === "ENDDEF") break;
      if (w[0] === "$FPLIST") inFilters = true;
      else if (w[0] === "$ENDFPLIST") inFilters = false;
      else if (inFilters) filters.push(...w);
      else if (w[0] === "ALIAS") aliases.push(...w.slice(1));
      else if (w[0] === "DRAW") inDraw = true;
      else if (w[0] === "ENDDRAW") inDraw = false;
      else if (inDraw) {
        const item = drawItem(w);
        if (!item) continue;
        const key = `${item.unit}_${item.style}`;
        if (!parts.has(key)) parts.set(key, []);
        parts.get(key)!.push(item.text);
      } else if (/^F\d+$/.test(w[0] ?? "")) props.push(property(w));
    }
    if (!props.some((p) => p.name === "Value")) props.push({ name: "Value", text: `(property "Value" ${quote(name)} (at 0 0 0) ${effects("50")})` });
    // KiCad's order: the four fixed fields, the description, the part's own fields, then the keys.
    const description = `(property "Description" "" (at 0 0 0) ${effects("50", { hide: true })})`;
    const fixed = props.filter((p) => FIELD_NAMES.includes(p.name)).map((p) => p.text);
    const own = props.filter((p) => !FIELD_NAMES.includes(p.name)).map((p) => p.text);
    const filtersProp = filters.length ? [`(property "ki_fp_filters" ${quote(filters.join(" "))} (at 0 0 0) ${effects("50", { hide: true })})`] : [];
    const lockedProp = locked === "L" && Number(unitCount) > 1 ? [`(property "ki_locked" "" (at 0 0 0) ${effects("50")})`] : [];
    const head =
      `(symbol ${quote(name)}${flag === "P" ? " (power)" : ""}` +
      `${drawNumbers === "N" ? " (pin_numbers (hide yes))" : ""}` +
      ` (pin_names (offset ${mm(offset)})${drawNames === "N" ? " (hide yes)" : ""})` +
      ` (exclude_from_sim no) (in_bom yes) (on_board yes)`;
    const units = [...parts.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })).map(([key, items]) => `    (symbol ${quote(`${name}_${key}`)}\n      ${items.join("\n      ")}\n    )`);
    out.push(`  ${head}\n    ${[...fixed, description, ...own, ...lockedProp, ...filtersProp].join("\n    ")}\n${units.join("\n")}\n  )`);
    // An alias is the same part under another name (KiCad 6 and later: a symbol that extends it).
    for (const a of aliases) {
      const named = fixed.map((p) => (p.startsWith('(property "Value" ') ? p.replace(/^\(property "Value" "(?:[^"\\]|\\.)*"/, `(property "Value" ${quote(a)}`) : p));
      out.push(`  (symbol ${quote(a)} (extends ${quote(name)})\n    ${[...named, description, ...filtersProp].join("\n    ")}\n  )`);
    }
  }
  return `(kicad_symbol_lib (version 20241209) (generator "crossprobe_legacy_lib")\n${out.join("\n")}\n)\n`;
}
