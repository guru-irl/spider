import { describe, expect, it } from "vitest";
import { stripTerminalSequences, styleText, visibleWidth } from "@earendil-works/pi-tui";
import { SPIN, WEAVE, type IntroArt } from "../components/intro-web.js";
import type { ColorCells } from "../components/hinge.js";

const theme: ColorCells = { style: (text, options) => styleText(text, options, "truecolor") };
const final = (art: IntroArt, width: number) => art.draw(theme, width, art.frames.length - 1);
const white = "248;248;242", web = "212;212;220", silk = "140;140;150", purple = "189;147;249";
const colors = (rows: string[]) => [...rows.join("").matchAll(/\x1b\[38;2;(\d+;\d+;\d+)m[\u2801-\u28ff]/gu)].map(match => match[1]);

type Dot = [x: number, y: number];
const key = (x: number, y: number) => `${x},${y}`;
function dots(rows: string[]): Dot[] {
  // Unicode numbers dots down each side first, then adds a fourth row.
  const positions: Dot[] = [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [0, 3], [1, 3]];
  return rows.flatMap((row, y) => Array.from(stripTerminalSequences(row)).flatMap((glyph, x) => {
    const mask = glyph.codePointAt(0)! - 0x2800;
    if (mask < 1 || mask > 255) return [];
    return positions.flatMap<Dot>(([dx, dy], bit) => mask & (1 << bit) ? [[2 * x + dx, 4 * y + dy]] : []);
  }));
}

function bounds(ink: Dot[]) {
  const xs = ink.map(([x]) => x), ys = ink.map(([, y]) => y);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

function wovenDots(width: number) {
  const frames = WEAVE.frames.map((_, i) => dots(WEAVE.draw(theme, width, i)));
  const { left, right, top, bottom } = bounds(frames.at(-1)!);
  const hub: Dot = [(left + right) / 2, (top + bottom) / 2];
  const firstFull = frames.findIndex(ink => ink.some(([, y]) => y === top) && ink.some(([, y]) => y === bottom));
  return { hub, radius: (bottom - top) / 2, spokes: frames[firstFull]!, woven: frames.slice(firstFull + 1) };
}

function diagonals(ink: Dot[], [x, y]: Dot, radius: number) {
  const painted = new Set(ink.map(([a, b]) => key(a, b)));
  // These rays go between the 30° and 60° spokes. Skip the shared hub.
  const quadrants: Dot[] = [[1, 1], [-1, 1], [1, -1], [-1, -1]];
  return quadrants.map(([dx, dy]) => Array.from({ length: radius - 2 }, (_, i) => i + 3)
    .filter(distance => painted.has(key(x + distance * dx, y + distance * dy))));
}

describe("Intro web artwork", () => {
  it("shows the spider dropping from the first spin frame when the web is lifted", () => {
    // The intro lifts the web two rows, hiding dot rows 0-7 above the header.
    const spiderRows = SPIN.frames.slice(0, 5).map((_, i) => SPIN.draw(theme, 30, i, { height: 12, lift: 2 })
      .findIndex(line => line.includes(`38;2;${purple}m`)));
    expect(spiderRows.every(row => row >= 0)).toBe(true);
    expect(spiderRows[1]).toBeGreaterThan(spiderRows[0]!);
    expect(spiderRows).toEqual([...spiderRows].sort((a, b) => a - b));
    expect(new Set(spiderRows).size).toBeGreaterThanOrEqual(4);
  });
  it("paints the spin sprite purple, with gray silk and a brighter white rim", () => {
    const start = SPIN.draw(theme, 30, 0).join("");
    expect(start).toContain(`\x1b[38;2;${purple}m⡵`);
    expect(start).toContain(`\x1b[38;2;${purple}m⢮`);
    const frames = SPIN.frames.flatMap((_, i) => SPIN.draw(theme, 30, i));
    expect(new Set(colors(frames))).toEqual(new Set([silk, web, white, purple]));
    expect(new Set(colors(final(SPIN, 30)))).toEqual(new Set([web, white, purple]));
  });

  it("weaves white strands without a spider or dragline before the final frame", () => {
    const frames = WEAVE.frames.slice(0, -1).flatMap((_, i) => WEAVE.draw(theme, 30, i));
    expect(new Set(colors(frames))).toEqual(new Set([web, white]));
  });

  it.each([[40, 19], [30, 14], [25, 11], [20, 9]])("rests the same spider at the hub of the %i-cell web", (width, left) => {
    const spin = final(SPIN, width);
    expect(final(WEAVE, width)).toEqual(spin);
    const sprite = spin.flatMap((row, y) =>
      [...row.matchAll(/\x1b\[38;2;189;147;249m([\u2801-\u28ff])/gu)].map(match =>
        [stripTerminalSequences(row.slice(0, match.index)).length, y, match[1]]));
    expect(sprite).toEqual([[left, 7, "⡵"], [left + 1, 7, "⢮"]]);
  });

  it.each([[40, 47], [30, 47], [25, 47], [24, 47], [23, 37], [20, 37]])(
    "fits a %i-cell rig with the largest web that fits (%i dots)", (width, diameter) => {
      for (const art of [SPIN, WEAVE]) {
        const rows = final(art, width);
        expect(rows).toHaveLength(15);
        expect(rows.every(row => visibleWidth(row) === width)).toBe(true);
        const { left, right, top, bottom } = bounds(dots(rows));
        expect(right - left + 1).toBe(diameter);
        expect(bottom - top + 1).toBe(diameter);
        expect(left).toBeGreaterThanOrEqual(0);
        expect(right).toBeLessThan(2 * width);
        expect(top).toBeGreaterThanOrEqual(0);
        expect(bottom).toBeLessThan(4 * rows.length);
      }
    });

  it("reaches the rim with twelve distinct spokes before weaving the rings", () => {
    const { spokes, hub: [cx, cy], radius } = wovenDots(30);
    const tips = spokes.filter(([x, y]) => Math.hypot(x - cx, y - cy) >= radius - 0.5);
    expect(tips).toHaveLength(12);
    for (const [i, [x, y]] of tips.entries()) {
      expect(tips.slice(i + 1).every(([a, b]) => Math.hypot(x - a, y - b) >= 2)).toBe(true);
    }
  });

  it("shows five distinct rings between the spokes in every quadrant", () => {
    const { hub, radius } = wovenDots(30);
    for (const hits of diagonals(dots(final(SPIN, 30)), hub, radius)) {
      expect(hits.filter((hit, i) => i === 0 || hit - hits[i - 1]! > 1)).toHaveLength(5);
    }
  });

  it.each([30, 20])("separates the two innermost rings by at least two dots at %i cells", width => {
    const { hub, radius, spokes, woven } = wovenDots(width);
    const radial = new Set(spokes.map(([x, y]) => key(x, y)));
    const rings = woven.map(ink => ink.filter(([x, y]) => !radial.has(key(x, y))));
    const reaches = (count: number) => rings.find(ink => diagonals(ink, hub, radius).every(hits => hits.length >= count));
    const first = reaches(1) ?? [], together = reaches(2) ?? [];
    expect(first.length, "the first ring crosses all four gaps between spokes").toBeGreaterThan(0);
    expect(together.length, "the second ring adds another crossing in every gap").toBeGreaterThan(first.length);
    const firstRing = new Set(first.map(([x, y]) => key(x, y)));
    const second = together.filter(([x, y]) => !firstRing.has(key(x, y)));
    const nearest = ([x, y]: Dot) => Math.min(...second.map(([a, b]) => Math.hypot(x - a, y - b)));
    expect(Math.min(...first.map(nearest))).toBeGreaterThanOrEqual(2);
  });
});
