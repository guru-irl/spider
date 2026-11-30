import { stripTerminalSequences, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { BAND_GLYPHS } from "./icons.js";
import { foregroundFromBackground, hasOtherBackground, reopenBackground } from "./ansi.js";

const BG_RESET = "\x1b[49m";
const HALF_BOX = Symbol.for("spider.transcript.half-box");
type Bar = (glyph: string) => string;
type HalfBoxOptions = { enabled: () => boolean; bar?: Bar; titleGap: boolean; titleHighlight: boolean };
type HalfBoxCache = { rows: readonly string[]; output: string[]; bar: string; titleGap: boolean; titleHighlight: boolean; layout: MouseLayout };
type Binding = HalfBoxOptions & {
  installed?: true; code?: typeof bindHalfBox; cache?: HalfBoxCache;
  baseRender?: Component["render"]; baseMouse?: Component["handleMouse"];
  render?: Component["render"]; mouse?: Component["handleMouse"];
};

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

export function isImageRow(row: string): boolean {
  return row.includes("\x1b_G") || row.includes("\x1b]1337;File=");
}

export function isHalfEdge(row: string, edge: "top" | "bottom", width: number): boolean {
  const plain = stripTerminalSequences(row);
  const fill = BAND_GLYPHS[edge];
  if (plain === fill.repeat(width)) return true;
  if (width <= 0 || plain.length !== width) return false;
  const cap = edge === "top" ? BAND_GLYPHS.barTop : BAND_GLYPHS.barBottom;
  return plain[0] === cap && plain.slice(1) === fill.repeat(width - 1);
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

// Pi owns the tool shells. Only decorate known padded shells, including the
// native edit renderer's header, and leave other self-rendered tools alone.
export function bindToolCardShell(component: Component & { children: Component[] },
  padded: (value: unknown) => value is Component, enabled: () => boolean,
  { bar, titleGap = false, titleHighlight = titleGap }: { bar?: Bar; titleGap?: boolean; titleHighlight?: boolean } = {},
): void {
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
  if (padded(shell)) bindHalfBox(shell, () => enabled() && field(shell, "paddingY") === 1, bar, titleGap, titleHighlight);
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
  const existing = shell[HALF_BOX];
  const binding: Binding = existing ?? { enabled: () => false, bar, titleGap, titleHighlight };
  if (!existing) Object.defineProperty(shell, HALF_BOX, { value: binding });
  if (!binding.installed) {
    binding.baseRender = shell.render;
    binding.baseMouse = shell.handleMouse;
    // A previous release's wrapper reads this field. Keep it inactive.
    binding.enabled = () => false;
    shell.render = function (width) { return binding.render!.call(this, width); };
    if (binding.baseMouse) shell.handleMouse = function (event) { return binding.mouse!.call(this, event); };
    binding.installed = true;
  }
  if (binding.code !== bindHalfBox) binding.cache = undefined;
  binding.code = bindHalfBox;
  const options = { enabled, bar, titleGap, titleHighlight };
  const render = binding.baseRender!;
  const mouse = binding.baseMouse;
  binding.render = function (width) {
    const enabled = options.enabled();
    const padding = field(shell, "paddingX");
    const needed = padding === 0 ? 2 : 1;
    const bar = enabled && width > needed && typeof padding === "number" && padding >= 0 ? options.bar : undefined;
    const inset = bar ? needed : 0;
    const inner = width - inset;
    const rows = render.call(this, inner);
    const barKey = bar?.(BAND_GLYPHS.bar) ?? "";
    const cache = binding.cache;
    if (enabled && cache?.rows === rows && cache.layout.width === width && cache.bar === barKey && cache.titleGap === options.titleGap && cache.titleHighlight === options.titleHighlight) return cache.output;
    binding.cache = undefined;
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
    const gap = options.titleGap && body.length > 1 && !blank(body[1]!) ? 2 : undefined;
    if (gap) body.splice(gap - 1, 0, rows[0]!);
    const edgeWidth = bar ? width - 1 : width;
    const next = [(bar?.(BAND_GLYPHS.barTop) ?? "") + halfEdge(colors.ink, edgeWidth, "top"),
      ...body.map((row, i) => {
        const painted = stripRow(row, colors.bg, inner, inset === 2 ? " " : "");
        return barKey + (i === 0 && options.titleHighlight ? paintTitleGutter(painted, colors.bg) : painted);
      }),
      (bar?.(BAND_GLYPHS.barBottom) ?? "") + halfEdge(colors.ink, edgeWidth, "bottom")];
    binding.cache = { rows, output: next, bar: barKey, titleGap: options.titleGap, titleHighlight: options.titleHighlight,
      layout: { width, height: next.length, originalHeight: rows.length, skipped: first - 1, inset, gap } };
    return next;
  };
  if (mouse) binding.mouse = function (event) {
    const layout = binding.cache?.layout;
    if (!layout || !options.enabled() || layout.width !== event.width || layout.height !== event.height) return mouse.call(this, event);
    if (event.y === layout.gap) return undefined;
    const y = event.y === 0 ? 0 : event.y === layout.height - 1 ? layout.originalHeight - 1
      : event.y + layout.skipped - Number(layout.gap !== undefined && event.y > layout.gap);
    return mouse.call(this, { ...event, x: event.x - layout.inset, y, width: event.width - layout.inset, height: layout.originalHeight });
  };
  return !existing;
}
