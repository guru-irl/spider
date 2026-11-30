import { stripTerminalSequences, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { BAND_GLYPHS } from "./icons.js";
import { foregroundFromBackground, hasOtherBackground, reopenBackground } from "./ansi.js";

const BG_RESET = "\x1b[49m";
const HALF_BOX = Symbol.for("spider.transcript.half-box");
type Bar = (glyph: string) => string;
type Binding = { enabled: () => boolean; bar?: Bar; titleGap: boolean; titleHighlight: boolean };

export function edgeInk(padding: string, width: number): { bg: string; ink: string } | undefined {
  const bg = /^\x1b\[[0-9;]+m/u.exec(padding)?.[0];
  const ink = bg && foregroundFromBackground(bg);
  return ink && padding === bg + " ".repeat(width) + BG_RESET ? { bg, ink } : undefined;
}

export function halfEdge(ink: string, width: number, edge: "top" | "bottom"): string {
  return ink + BAND_GLYPHS[edge].repeat(width) + "\x1b[39m";
}

export function stripRow(row: string, bg: string, width: number, prefix = ""): string {
  if (row.startsWith(bg)) row = row.slice(bg.length);
  if (row.endsWith(BG_RESET)) row = row.slice(0, -BG_RESET.length);
  return bg + prefix + reopenBackground(truncateToWidth(row, width, "", true), bg) + BG_RESET;
}

const EDGE_INK = /\x1b\[(38;(?:2;\d+;\d+;\d+|5;\d+)|3[0-7]|9[0-7])m$/u;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu;

function paintedEdge(row: string, side: "top" | "bottom") {
  const at = row.indexOf(BAND_GLYPHS[side]);
  if (at < 0) return undefined;
  const ink = EDGE_INK.exec(row.slice(0, at));
  if (!ink) return undefined;
  const prefix = row.slice(0, ink.index);
  const cap = stripTerminalSequences(prefix);
  const bar = cap === "" ? undefined : prefix.replace(OSC, "");
  return { ink: ink[0], code: ink[1]!, cap, bar, controls: prefix.match(OSC)?.join("") ?? "" };
}

/** A top-half glyph inks the upper card; its background inks the lower half. */
export function composeHalfEdges(upper: string, lower: string, width: number): string | undefined {
  const bottom = paintedEdge(upper, "bottom"), top = paintedEdge(lower, "top");
  if (!bottom || !top) return undefined;
  const lowerBg = `\x1b[${top.code.startsWith("38;") ? `48${top.code.slice(2)}` : Number(top.code) + 10}m`;
  let bar = bottom.bar ?? top.bar;
  if (bottom.bar && top.bar) {
    // There is one foreground color per cell. Keep the upper bar's color at
    // the seam and use the lower card's color on its first full row.
    const upperLeft = bottom.cap === BAND_GLYPHS.barBottom;
    const lowerLeft = top.cap === BAND_GLYPHS.barTop;
    const glyph = upperLeft ? lowerLeft ? BAND_GLYPHS.bar : "▚" : lowerLeft ? "▞" : BAND_GLYPHS.barRight;
    bar = bottom.bar.replace(bottom.cap, glyph);
  }
  return bottom.controls + (bar ?? "") + bottom.ink + lowerBg + BAND_GLYPHS.bottom.repeat(width - Number(Boolean(bar))) + "\x1b[39m\x1b[49m";
}

export function isImageRow(row: string): boolean {
  return row.includes("\x1b_G") || row.includes("\x1b]1337;File=");
}

export function isHalfEdge(row: string, edge: "top" | "bottom", width: number): boolean {
  const plain = stripTerminalSequences(row);
  const fill = BAND_GLYPHS[edge];
  if (plain === fill.repeat(width)) return true;
  if (width <= 0 || plain.length !== width) return false;
  const top = edge === "top";
  const left = top ? BAND_GLYPHS.barTop : BAND_GLYPHS.barBottom;
  const right = top ? BAND_GLYPHS.barTopRight : BAND_GLYPHS.barBottomRight;
  return (plain[0] === left || plain[0] === right) && plain.slice(1) === fill.repeat(width - 1);
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

// Pi owns the tool shells. Only decorate known padded shells, including the
// native edit renderer's header, and leave other self-rendered tools alone.
export function bindToolCardShell(component: Component & { children: Component[] },
  padded: (value: unknown) => value is Component, enabled: () => boolean, bar?: Bar, titleGap = false): void {
  const box = field(component, "contentBox");
  const text = field(component, "contentText");
  const child = component.children?.[1];
  let shell: unknown;
  if (child === box) shell = box;
  else if (child === field(component, "contentTextRegion") && field(child, "child") === text) shell = text;
  else if (field(component, "toolName") === "edit" && field(field(component, "toolDefinition"), "renderShell") === "self"
    && child === field(component, "selfRenderContainer")) {
    const call = field(component, "callRendererComponent");
    const shellChildren = field(child, "children");
    if (Array.isArray(shellChildren) && shellChildren.some(region => field(region, "child") === call)) shell = call;
  }
  if (padded(shell)) bindHalfBox(shell, () => enabled() && field(shell, "paddingY") === 1, bar, titleGap);
}

/** Reuse the last existing gutter cell for the padding of an icon-first pill. */
function paintTitleGutter(row: string, bg: string): string {
  const content = row.slice(bg.length);
  const start = /^( +)((?:\x1b\[[0-9;:]*m)+)(?=[^\s\x1b])/u.exec(content);
  if (!start || !hasOtherBackground(start[2]!, bg)) return row;
  const [, gutter, paint] = start;
  return bg + gutter!.slice(1) + paint + " " + content.slice(start[0].length);
}

interface MouseLayout { width: number; height: number; originalHeight: number; skipped: number; inset: number; gap?: number }

export function bindHalfBox(component: Component, enabled: () => boolean, bar?: Bar, titleGap = false, titleHighlight: boolean = titleGap): boolean {
  const shell = component as Component & { [HALF_BOX]?: Binding };
  if (shell[HALF_BOX]) { Object.assign(shell[HALF_BOX], { enabled, bar, titleGap, titleHighlight }); return false; }
  const binding: Binding = { enabled, bar, titleGap, titleHighlight };
  Object.defineProperty(shell, HALF_BOX, { value: binding });
  const render = shell.render;
  const mouse = shell.handleMouse;
  let cache: { rows: readonly string[]; output: string[]; bar: string; titleGap: boolean; titleHighlight: boolean; layout: MouseLayout } | undefined;
  shell.render = function (width) {
    const enabled = binding.enabled();
    const padding = field(shell, "paddingX");
    const needed = padding === 0 ? 2 : 1;
    const bar = enabled && width > needed && typeof padding === "number" && padding >= 0 ? binding.bar : undefined;
    const inset = bar ? needed : 0;
    const inner = width - inset;
    const rows = render.call(this, inner);
    const barKey = bar?.(BAND_GLYPHS.bar) ?? "";
    if (enabled && cache?.rows === rows && cache.layout.width === width && cache.bar === barKey && cache.titleGap === binding.titleGap && cache.titleHighlight === binding.titleHighlight) return cache.output;
    cache = undefined;
    if (!enabled) return rows;
    const colors = rows.length >= 3 && edgeInk(rows[0], inner);
    if (!colors || rows.at(-1) !== rows[0] || rows.some(isImageRow)) return inset ? render.call(this, width) : rows;
    const blank = (row: string) => row === rows[0] ||
      (stripTerminalSequences(row).trim() === "" && !hasOtherBackground(row, colors.bg));
    let first = 1, end = rows.length - 1;
    while (first < end && blank(rows[first])) first++;
    while (first < end && blank(rows[end - 1])) end--;
    const body = rows.slice(first, end);
    // Trim only outer padding. Preserve existing interior breaks and counts.
    const gap = binding.titleGap && body.length > 1 && !blank(body[1]!) ? 2 : undefined;
    if (gap) body.splice(gap - 1, 0, rows[0]!);
    const next = bar ? [bar(BAND_GLYPHS.barTop) + halfEdge(colors.ink, width - 1, "top"),
      ...body.map((row, i) => {
        const painted = stripRow(row, colors.bg, inner, inset === 2 ? " " : "");
        return barKey + (i === 0 && binding.titleHighlight ? paintTitleGutter(painted, colors.bg) : painted);
      }),
      bar(BAND_GLYPHS.barBottom) + halfEdge(colors.ink, width - 1, "bottom")]
      : [halfEdge(colors.ink, inner, "top"), ...body.map(row => stripRow(row, colors.bg, inner)),
        halfEdge(colors.ink, inner, "bottom")];
    cache = { rows, output: next, bar: barKey, titleGap: binding.titleGap, titleHighlight: binding.titleHighlight,
      layout: { width, height: next.length, originalHeight: rows.length, skipped: first - 1, inset, gap } };
    return next;
  };
  if (mouse) shell.handleMouse = function (event) {
    const layout = cache?.layout;
    if (!layout || !binding.enabled() || layout.width !== event.width || layout.height !== event.height) return mouse.call(this, event);
    if (event.y === layout.gap) return undefined;
    const y = event.y === 0 ? 0 : event.y === layout.height - 1 ? layout.originalHeight - 1
      : event.y + layout.skipped - Number(layout.gap !== undefined && event.y > layout.gap);
    return mouse.call(this, { ...event, x: event.x - layout.inset, y, width: event.width - layout.inset, height: layout.originalHeight });
  };
  return true;
}
