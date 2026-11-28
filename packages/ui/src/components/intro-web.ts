import { parseColor } from "@earendil-works/pi-tui";
import { HINGE_RIG_HEIGHT, type ColorCells } from "./hinge.js";

// Braille gives two dots across and four down per terminal cell, so the web
// has about the same resolution on both axes with a 1:2 terminal font.
const WEB_WIDTH = 20;
const HUB = [19, 31] as const;
const FRAME_MS = 72;
const DOTS = [[1, 8], [2, 16], [4, 32], [64, 128]] as const;
const COLORS = ["#9a8ba9", "#9d7acb", "#bd93f9"].map(hex => parseColor(hex));
const SPIDER_INK = parseColor("#f8f8f2");
const SPIDER = ["⡵", "⢮"];

type Point = readonly [x: number, y: number];
type Strand = { from: Point; to: Point; ink: 0 | 1 | 2 }; // silk, web, rim
interface WebFrame {
  at: number;
  strands: readonly Strand[];
  spider?: Point;
}

// Eight spokes and three octagons, like the small web mark beside the title.
const OFFSETS: readonly Point[] = [[0, -18], [13, -13], [18, 0], [13, 13], [0, 18], [-13, 13], [-18, 0], [-13, -13]];
const ring = (scale: number): Point[] => OFFSETS.map(([x, y]) => [HUB[0] + Math.round(x * scale), HUB[1] + Math.round(y * scale)]);
const outer = ring(1);
const spokes: Strand[] = outer.map(to => ({ from: HUB, to, ink: 1 }));
const edges = (points: Point[], ink: Strand["ink"]): Strand[] => points.map((from, i) => ({ from, to: points[(i + 1) % points.length]!, ink }));
const rim = edges(outer, 2), middle = edges(ring(0.65), 1), inner = edges(ring(0.33), 1);
const finished = [...spokes, ...inner, ...middle, ...rim];

const pointAt = (from: Point, to: Point, fraction: number): Point => [
  Math.round(from[0] + (to[0] - from[0]) * fraction),
  Math.round(from[1] + (to[1] - from[1]) * fraction),
];
const silk = (to: Point): Strand => ({ from: [HUB[0], 0], to, ink: 0 });

function spinFrames(): WebFrame[] {
  const frames: WebFrame[] = [], strands: Strand[] = [];
  const hold = (spider: Point, loose?: Strand) => {
    frames.push({ at: frames.length * FRAME_MS, strands: loose ? [...strands, loose] : [...strands], spider });
  };
  for (const y of [3, 5, 9, 15, 23, HUB[1]]) {
    const spider = [HUB[0], y] as const;
    hold(spider, silk(spider));
  }
  // Come back up the dragline, turning it into the first spoke.
  const north = outer[0]!;
  const halfway = pointAt(HUB, north, 0.5);
  hold(halfway, { ...spokes[0]!, to: halfway });
  strands.push(spokes[0]!);
  hold(north);
  // Sew the outer rim clockwise, attaching each spoke at its rim joint.
  for (const [i, edge] of rim.entries()) {
    const mid = pointAt(edge.from, edge.to, 0.5);
    hold(mid, { ...edge, to: mid });
    strands.push(edge);
    if (i + 1 < spokes.length) strands.push(spokes[i + 1]!);
    hold(edge.to);
  }
  // Smallest ring: two short edges cover about as much ground as a middle edge.
  for (const [ring, step] of [[middle, 1], [inner, 2]] as const) {
    hold(ring[0]!.from);
    for (let i = 0; i < ring.length; i += step) {
      strands.push(...ring.slice(i, i + step));
      hold(ring[i + step - 1]!.to);
    }
  }
  for (const y of [north[1], 5, 1]) {
    const spider = [HUB[0], y] as const;
    hold(spider, silk(spider));
  }
  frames.push({ at: frames.length * FRAME_MS, strands: finished });
  return frames;
}

function weaveFrames(): WebFrame[] {
  const layers: Strand[][] = [[]];
  // Grow in both directions from the hub, then lace the two rings without a sprite.
  for (const fraction of [0.2, 0.4, 0.6, 0.8, 1]) {
    layers.push(spokes.map(strand => ({ ...strand, to: pointAt(strand.from, strand.to, fraction) })));
  }
  let foundation = spokes;
  for (const ring of [inner, middle, rim]) {
    for (let count = 1; count <= ring.length / 2; count++) {
      layers.push([...foundation, ...ring.slice(0, count), ...ring.slice(ring.length / 2, ring.length / 2 + count)]);
    }
    foundation = layers.at(-1)!;
  }
  return layers.map((strands, i) => ({ at: i * 120, strands }));
}

function drawFrame(theme: ColorCells, width: number, { strands, spider }: WebFrame): string[] {
  const cells = new Map<number, { mask: number; ink: Strand["ink"] }>();
  const left = Math.floor((width - WEB_WIDTH) / 2);
  for (const { from, to, ink } of strands) {
    let [x, y] = from;
    const dx = Math.abs(to[0] - x), sx = x < to[0] ? 1 : -1;
    const dy = -Math.abs(to[1] - y), sy = y < to[1] ? 1 : -1;
    let error = dx + dy;
    for (;;) {
      const index = Math.floor(y / 4) * WEB_WIDTH + Math.floor(x / 2);
      const cell = cells.get(index) ?? { mask: 0, ink };
      cell.mask |= DOTS[y % 4]![x % 2]!;
      // A brighter structural strand wins the color at a shared cell.
      if (ink > cell.ink) cell.ink = ink;
      cells.set(index, cell);
      if (x === to[0] && y === to[1]) break;
      const step = 2 * error;
      if (step >= dy) { error += dy; x += sx; }
      if (step <= dx) { error += dx; y += sy; }
    }
  }
  const spiderRow = spider ? Math.floor(spider[1] / 4) : -1;
  const spiderLeft = spider ? Math.floor((spider[0] - 1) / 2) : 0;
  return Array.from({ length: HINGE_RIG_HEIGHT }, (_, y) => {
    const row = Array.from({ length: WEB_WIDTH }, (_, x) => {
      const leg = y === spiderRow ? SPIDER[x - spiderLeft] : undefined;
      if (leg) return theme.style(leg, { fg: SPIDER_INK });
      const cell = cells.get(y * WEB_WIDTH + x);
      return cell ? theme.style(String.fromCodePoint(0x2800 + cell.mask), { fg: COLORS[cell.ink] }) : " ";
    }).join("");
    return " ".repeat(left) + row + " ".repeat(width - left - WEB_WIDTH);
  });
}

export interface IntroArt {
  frames: readonly { at: number }[];
  draw(theme: ColorCells, width: number, index: number): string[];
}

function webArt(frames: WebFrame[]): IntroArt {
  return { frames, draw: (theme, width, index) => drawFrame(theme, width, frames[index]!) };
}

export const SPIN: IntroArt = webArt(spinFrames());
export const WEAVE: IntroArt = webArt(weaveFrames());
