import { parseColor } from "@earendil-works/pi-tui";
import { HINGE_RIG_HEIGHT, type ColorCells } from "./hinge.js";

// Braille gives two dots across and four down per terminal cell, so the web
// has about the same resolution on both axes with a 1:2 terminal font.
const HUB = [0, 31] as const;
const WIDE_RADIUS = 23;
const COMPACT_RADIUS = 18;
const FRAME_MS = 72;
const DOTS = [[1, 8], [2, 16], [4, 32], [64, 128]] as const;
const COLORS = ["#8c8c96", "#d4d4dc", "#f8f8f2"].map(hex => parseColor(hex));
const SPIDER_INK = parseColor("#bd93f9");
const SPIDER = ["⡵", "⢮"];

type Point = readonly [x: number, y: number];
type Strand = { from: Point; to: Point; ink: 0 | 1 | 2 }; // silk, web, rim
type RingEdge = readonly [toBend: Strand, toJoint: Strand];
interface WebFrame {
  at: number;
  strands: readonly Strand[];
  spider?: Point;
}

const SPOKE_STEP = Math.PI / 6;
const ANGLES = Array.from({ length: 12 }, (_, i) => i * SPOKE_STEP);
const polarPoint = (angle: number, radius: number): Point => [
  Math.round(Math.sin(angle) * radius), HUB[1] - Math.round(Math.cos(angle) * radius),
];

function webGeometry(radius: number) {
  const ring = (scale: number, ink: Strand["ink"]): RingEdge[] => {
    const distance = radius * scale;
    const joints = ANGLES.map(angle => polarPoint(angle, distance));
    // Pull the chord midpoint toward the hub by 7% of the ring radius.
    const bendRadius = distance * (Math.cos(SPOKE_STEP / 2) - 0.07);
    return ANGLES.map((angle, i) => {
      const bend = polarPoint(angle + SPOKE_STEP / 2, bendRadius);
      return [{ from: joints[i]!, to: bend, ink }, { from: bend, to: joints[(i + 1) % joints.length]!, ink }];
    });
  };
  const innerRings = [0.36, 0.52, 0.68, 0.84].map(scale => ring(scale, 1));
  const rim = ring(1, 2);
  const spokes: Strand[] = rim.map(([edge]) => ({ from: HUB, to: edge.from, ink: 1 }));
  const finished = [...spokes, ...innerRings.flat(2), ...rim.flat()];
  return { spokes, innerRings, rim, finished };
}

type Web = ReturnType<typeof webGeometry>;
const pointAt = (from: Point, to: Point, fraction: number): Point => [
  Math.round(from[0] + (to[0] - from[0]) * fraction),
  Math.round(from[1] + (to[1] - from[1]) * fraction),
];
const silk = (to: Point): Strand => ({ from: [HUB[0], 0], to, ink: 0 });

type Animation = (web: Web) => WebFrame[];
const spinFrames: Animation = ({ spokes, innerRings, rim, finished }) => {
  const frames: WebFrame[] = [], strands: Strand[] = [];
  const hold = (spider: Point, loose?: Strand) => {
    frames.push({ at: frames.length * FRAME_MS, strands: loose ? [...strands, loose] : [...strands], spider });
  };
  // The lifted web hides dot rows 0-7, so the drop starts at row 9.
  for (const y of [9, 12, 15, 19, 23, HUB[1]]) {
    const spider = [HUB[0], y] as const;
    hold(spider, silk(spider));
  }
  // Come back up the dragline, turning it into the first spoke.
  const north = spokes[0]!.to;
  const halfway = pointAt(HUB, north, 0.5);
  hold(halfway, { ...spokes[0]!, to: halfway });
  strands.push(spokes[0]!);
  hold(north);
  // Sew the outer rim clockwise, attaching each spoke at its rim joint.
  for (const [i, edge] of rim.entries()) {
    strands.push(...edge);
    if (i + 1 < spokes.length) strands.push(spokes[i + 1]!);
    hold(edge[1].to);
  }
  // Sew several edges per pose to keep the runtime unchanged. The two
  // smallest rings have shorter edges, so group four instead of three.
  for (const [i, ring] of innerRings.toReversed().entries()) {
    hold(ring[0]![0].from);
    const batch = i < 2 ? 3 : 4;
    for (let j = 0; j < ring.length; j += batch) {
      const edges = ring.slice(j, j + batch);
      strands.push(...edges.flat());
      hold(edges.at(-1)![1].to);
    }
  }
  // Return down the north spoke before settling at the hub.
  for (const fraction of [0.25, 0.5, 0.75]) hold(pointAt(north, HUB, fraction));
  frames.push({ at: frames.length * FRAME_MS, strands: finished });
  return frames;
};

const weaveFrames: Animation = ({ spokes, innerRings, rim }) => {
  const layers: Strand[][] = [[]];
  // Grow from the hub, then lace the rings from opposite sides, without a sprite.
  for (const fraction of [0.2, 0.4, 0.6, 0.8, 1]) {
    layers.push(spokes.map(strand => ({ ...strand, to: pointAt(strand.from, strand.to, fraction) })));
  }
  let foundation = spokes;
  for (const [i, ring] of [...innerRings, rim].entries()) {
    const half = ring.length / 2, batch = i < 3 ? 3 : 2;
    for (let count = batch; count <= half; count += batch) {
      layers.push([...foundation, ...ring.slice(0, count).flat(), ...ring.slice(half, half + count).flat()]);
    }
    foundation = layers.at(-1)!;
  }
  return layers.map((strands, i) => ({ at: i * 120, strands }));
};

function drawFrame(theme: ColorCells, width: number, { strands, spider }: WebFrame,
  top = 0, bottom = HINGE_RIG_HEIGHT): string[] {
  const cells = new Map<number, { mask: number; ink: Strand["ink"] }>();
  const center = width - 1; // Middle of the rig in dot coordinates, not cells.
  for (const { from, to, ink } of strands) {
    let x = from[0] + center, y = from[1];
    const endX = to[0] + center, endY = to[1];
    const dx = Math.abs(endX - x), sx = x < endX ? 1 : -1;
    const dy = -Math.abs(endY - y), sy = y < endY ? 1 : -1;
    let error = dx + dy;
    for (;;) {
      const index = Math.floor(y / 4) * width + Math.floor(x / 2);
      const cell = cells.get(index) ?? { mask: 0, ink };
      cell.mask |= DOTS[y % 4]![x % 2]!;
      // A brighter structural strand wins the color at a shared cell.
      if (ink > cell.ink) cell.ink = ink;
      cells.set(index, cell);
      if (x === endX && y === endY) break;
      const step = 2 * error;
      if (step >= dy) { error += dy; x += sx; }
      if (step <= dx) { error += dx; y += sy; }
    }
  }
  // Keep the spider visible as it enters from above the first displayed row.
  const spiderRow = spider ? Math.max(top, Math.floor(spider[1] / 4)) : -1;
  const spiderLeft = spider ? Math.floor((spider[0] + center - 1) / 2) : 0;
  return Array.from({ length: bottom - top }, (_, row) => {
    const y = top + row;
    return Array.from({ length: width }, (_, x) => {
      const leg = y === spiderRow ? SPIDER[x - spiderLeft] : undefined;
      if (leg) return theme.style(leg, { fg: SPIDER_INK });
      const cell = cells.get(y * width + x);
      return cell ? theme.style(String.fromCodePoint(0x2800 + cell.mask), { fg: COLORS[cell.ink] }) : " ";
    }).join("");
  });
}

export interface IntroArt {
  frames: readonly { at: number }[];
  draw(theme: ColorCells, width: number, index: number, viewport?: { height: number; lift: number }): string[];
}

const wide = webGeometry(WIDE_RADIUS), compact = webGeometry(COMPACT_RADIUS);
function webArt(animation: Animation): IntroArt {
  const frames = animation(wide), compactFrames = animation(compact);
  return {
    frames,
    // The full 47-dot diameter needs 24 cells. Both sizes use the same timeline.
    draw: (theme, width, index, viewport) => {
      const fullSize = width > WIDE_RADIUS;
      const frame = (fullSize ? frames : compactFrames)[index]!;
      const pose = index === frames.length - 1 ? { ...frame, spider: HUB } : frame;
      if (!viewport) return drawFrame(theme, width, pose);
      const radius = fullSize ? WIDE_RADIUS : COMPACT_RADIUS;
      // If the web needs more room, trim the top instead of losing the lower rim.
      const rimBottom = Math.floor((HUB[1] + radius) / 4) + 1;
      const top = Math.max(viewport.lift, rimBottom - viewport.height);
      return drawFrame(theme, width, pose, top, Math.min(HINGE_RIG_HEIGHT, top + viewport.height));
    },
  };
}

export const SPIN: IntroArt = webArt(spinFrames);
export const WEAVE: IntroArt = webArt(weaveFrames);
