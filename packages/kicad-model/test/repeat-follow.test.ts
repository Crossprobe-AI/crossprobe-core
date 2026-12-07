/**
 * Repeated channels laid out alike (spec.repeat with a pitch): expandRepeats says which part each copy
 * copies, and the placer puts a copy where the part it copies went, moved by the pitch, keeping that
 * spot free when it places the first channel.
 */
import { describe, expect, it } from "vitest";
import { expandRepeats, placeParts, type DesignSpec, type PlaceItem } from "../src/index.js";

const spec = (pitch?: { x?: number; y?: number }): DesignSpec =>
  ({
    name: "bridge",
    board: { width: 80, height: 50 },
    parts: [
      { ref: "Q1", symbol: "Device:Q_NMOS", value: "BSC", footprint: "F:Q", group: "Phase A", pins: { G: "GH_A", D: "VBUS", S: "PH_A" } },
      { ref: "Q2", symbol: "Device:Q_NMOS", value: "BSC", footprint: "F:Q", group: "Phase A", pins: { G: "GL_A", D: "PH_A", S: "GND" }, place: { x: 10, y: 30 } },
      { ref: "U1", symbol: "D:DRV", value: "DRV", footprint: "F:U", pins: { "1": "GH_A", "2": "GL_A", "3": "GH_B", "4": "GL_B", "5": "GH_C", "6": "GL_C", "7": "PH_A", "8": "PH_B", "9": "PH_C" } },
    ],
    repeat: [{ group: "Phase A", count: 3, ...(pitch ? { pitch } : {}), rename: { A: ["B", "C"] } }],
  }) as DesignSpec;

describe("expandRepeats: what each copy copies", () => {
  it("names the part and the channel's offset, with a pitch", () => {
    const out = expandRepeats(spec({ x: 18 }));
    expect(out.problems).toEqual([]);
    expect(out.copies).toEqual({
      Q3: { from: "Q1", dx: 18, dy: 0 },
      Q4: { from: "Q2", dx: 18, dy: 0 },
      Q5: { from: "Q1", dx: 36, dy: 0 },
      Q6: { from: "Q2", dx: 36, dy: 0 },
    });
  });
  it("names none without a pitch", () => {
    expect(expandRepeats(spec()).copies).toBeUndefined();
  });
  it("numbers copies of a reference with a long run of digits at once", () => {
    // A reference like this made the old pattern for its number backtrack for minutes.
    const long = "Q" + "0".repeat(200_000) + "x";
    const s = spec({ x: 18 });
    s.parts[0] = { ...s.parts[0]!, ref: long };
    const t = Date.now();
    const out = expandRepeats(s);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(out.copies?.[`${long}1`]).toEqual({ from: long, dx: 18, dy: 0 });
  });
});

// A FET (two pads: in, out) and the driver it connects to; three channels 15 mm apart.
const fet = (ref: string, a: string, b: string, follow?: PlaceItem["follow"]): PlaceItem => ({
  reference: ref,
  extent: { x: -2.5, y: -2, w: 5, h: 4 },
  pads: [
    { x: -1.5, y: 0, net: a, number: "1", r: 0.6 },
    { x: 1.5, y: 0, net: b, number: "2", r: 0.6 },
  ],
  ...(follow ? { follow } : {}),
});
const AREA = { x: 0, y: 0, w: 60, h: 30 };

describe("placeParts: a copy follows the part it copies", () => {
  const items = (blocker?: PlaceItem): PlaceItem[] => [
    { reference: "U1", extent: { x: -3, y: -3, w: 6, h: 6 }, at: { x: 50, y: 15 }, pads: ["PH_A", "PH_B", "PH_C"].map((net, i) => ({ x: -2.5, y: i - 1, net, number: String(i + 1), r: 0.3 })) },
    fet("Q1", "VBUS", "PH_A"),
    fet("Q3", "VBUS", "PH_B", { ref: "Q1", dx: 0, dy: 8 }),
    fet("Q5", "VBUS", "PH_C", { ref: "Q1", dx: 0, dy: 16 }),
    { reference: "C1", extent: { x: -3, y: -3, w: 6, h: 6 }, at: { x: 10, y: 5 }, pads: [{ x: 0, y: 0, net: "VBUS", number: "1", r: 1 }] },
    ...(blocker ? [blocker] : []),
  ];
  it("goes where that part went, moved by the pitch, turned the same way", () => {
    const { placed, unplaced } = placeParts(items(), AREA);
    expect(unplaced).toEqual([]);
    const q1 = placed.Q1!;
    expect(placed.Q3).toEqual({ at: { x: q1.at.x, y: q1.at.y + 8 }, rotate: q1.rotate });
    expect(placed.Q5).toEqual({ at: { x: q1.at.x, y: q1.at.y + 16 }, rotate: q1.rotate });
  });
  it("the first channel goes where its copies have room", () => {
    // Without the copies, Q1 goes right beside the driver; there Q5's spot would be taken by a fixed part.
    const alone = placeParts(items().filter((i) => !i.follow), AREA).placed.Q1!;
    const blocker: PlaceItem = { reference: "H1", extent: { x: -3, y: -3, w: 6, h: 6 }, at: { x: alone.at.x, y: alone.at.y + 16 }, pads: [] };
    const { placed, unplaced } = placeParts(items(blocker), AREA);
    expect(unplaced).toEqual([]);
    const q1 = placed.Q1!;
    expect(q1.at).not.toEqual(alone.at);
    expect(placed.Q5).toEqual({ at: { x: q1.at.x, y: q1.at.y + 16 }, rotate: q1.rotate });
  });
  it("a copy whose spot is taken is placed like any other part", () => {
    // Every spot for Q1 leaves Q5's off the board: Q5 is placed on its own.
    const { placed, unplaced } = placeParts(items().map((i) => (i.reference === "Q5" ? { ...i, follow: { ref: "Q1", dx: 0, dy: 40 } } : i)), AREA);
    expect(unplaced).toEqual([]);
    expect(placed.Q5).toBeDefined();
    expect(placed.Q3!.at.y - placed.Q1!.at.y).toBe(8);
  });
});
