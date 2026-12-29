import { Spacer, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";

type Container = Component & { children: Component[] };
type MouseEntry = { component: Component; height: number };
type MouseLayout = { width?: number; children?: MouseEntry[] };
type ChildLines = { width: number; children: readonly Component[] } & (
  | { parts: readonly (readonly string[])[]; lines: readonly string[] }
  | { entries: readonly ({ kind: "lines"; lines: readonly string[] } | { kind: "nested"; childLines: { height: number } })[];
      height: number; joinLines: () => readonly string[] }
);
type CachedContainer = { childLines?: ChildLines; render: Component["render"]; handleMouse?: Component["handleMouse"]; [MOUSE_PATCH]?: MousePatch };
type MousePatch = {
  layout?: ChildLines; installed?: true;
  originalRender?: Component["render"]; originalMouse?: Component["handleMouse"];
  render?: Component["render"]; mouse?: Component["handleMouse"];
};
const MOUSE_PATCH = Symbol.for("spider.tool-card-join.mouse");
type CardEdge = (row: string, edge: "top" | "bottom", width: number) => boolean;
type SpacerClass = abstract new (...args: never[]) => unknown;

// Pi 1.11 stores nested layouts as entries; older versions store rendered parts.
function childEntries(layout: ChildLines | undefined): MouseEntry[] | undefined {
  if (!layout || !Array.isArray(layout.children)) return undefined;
  let heights: (number | undefined)[];
  if ("parts" in layout && Array.isArray(layout.parts) && Array.isArray(layout.lines) && layout.parts.every(Array.isArray)) {
    heights = layout.parts.map(part => part.length);
    if (heights.reduce((sum, height) => sum! + height!, 0) !== layout.lines.length) return undefined;
  } else if ("entries" in layout && Array.isArray(layout.entries) && typeof layout.joinLines === "function") {
    heights = layout.entries.map(entry => entry?.kind === "lines" && Array.isArray(entry.lines) ? entry.lines.length
      : entry?.kind === "nested" ? entry.childLines?.height : undefined);
    if (heights.some(height => !Number.isInteger(height) || height! < 0) ||
      heights.reduce((sum, height) => sum! + height!, 0) !== layout.height) return undefined;
  } else return undefined;
  return heights.length === layout.children.length
    ? layout.children.map((component, i) => ({ component, height: heights[i]! })) : undefined;
}

function translatedChildLines(layout: ChildLines, width: number, children: MouseEntry[], rows: string[]): ChildLines {
  const components = children.map(entry => entry.component);
  const parts = children.map(entry => Array<string>(entry.height).fill(""));
  return "entries" in layout
    ? { width, children: components, entries: parts.map(lines => ({ kind: "lines", lines })), height: rows.length, joinLines: () => rows }
    : { width, children: components, parts, lines: rows };
}

/** Read the painted child heights, including any removed spacer rows. */
export function paintedChildHeights(container: Container, width: number, rowCount: number): number[] | undefined {
  const cached = container as CachedContainer;
  const mouse = (container as { mouseLayout?: MouseLayout }).mouseLayout;
  const layout = cached[MOUSE_PATCH]?.layout ?? cached.childLines;
  const heights = mouse?.width === width ? (Array.isArray(mouse.children) ? mouse.children.map(child => child?.height) : undefined)
    : layout?.width === width ? childEntries(layout)?.map(child => child.height) : undefined;
  return heights?.length === container.children.length && heights.every(height => Number.isInteger(height) && height >= 0)
    && heights.reduce((total, height) => total + height, 0) === rowCount ? heights : undefined;
}

export interface JoinToolCardOptions {
  /** The active host's Spacer class (bundled Pi has its own pi-tui copy). */
  Spacer?: SpacerClass;
  /** Invisible assistant turns between cards. */
  isBlank?: (component: Component, rows: string[]) => boolean;
}

// Between two cards, keep both half edges and remove Pi's extra spacer.
// This leaves one row of terminal background and preserves local mouse coordinates.
export function joinToolCards<T extends readonly string[]>(container: Container, rows: T, width: number,
  isCard: (component: Component) => boolean, isEdge: CardEdge, options: JoinToolCardOptions = {}): T | string[] {
  const cached = container as CachedContainer;
  if (cached[MOUSE_PATCH]) cached[MOUSE_PATCH]!.layout = undefined;
  if (width < 1 || !container.children?.some(isCard)) return rows;
  const layout = (container as { mouseLayout?: MouseLayout }).mouseLayout;
  const childLines = cached.childLines;
  const entries = layout?.children ?? childEntries(childLines);
  if ((layout?.width ?? childLines?.width) !== width || !Array.isArray(entries) || entries.length !== container.children.length ||
    entries.some((entry, i) => !entry || entry.component !== container.children[i] || !Number.isInteger(entry.height) || entry.height < 0) ||
    entries.reduce((sum, entry) => sum + entry.height, 0) !== rows.length) return rows;
  const SpacerType = options.Spacer ?? Spacer;
  const oneLineSpacer = (component: unknown) => component instanceof SpacerType &&
    (component as { lines: unknown }).lines === 1;
  const output: string[] = [];
  const mouseChildren: MouseEntry[] = [];
  let offset = 0;
  let previousBoxed = false;
  let pending: { row: number; mouse: number; spacer: boolean } | undefined;
  for (const entry of entries) {
    const part = rows.slice(offset, offset + entry.height);
    offset += entry.height;
    // Pi puts the compaction and user spacer beside the component, whereas
    // tools, messages, and entries own their leading spacer inside it.
    const externalSpacer = !pending?.spacer && oneLineSpacer(entry.component) && part.length === 1 && part[0] === "";
    if (previousBoxed && (externalSpacer || options.isBlank?.(entry.component, part))) {
      pending ??= { row: output.length, mouse: mouseChildren.length, spacer: false };
      if (externalSpacer) pending.spacer = true;
      output.push(...part);
      mouseChildren.push(entry);
      continue;
    }
    if (pending && part.length === 0) {
      mouseChildren.push(entry);
      continue;
    }
    const leading = (entry.component as Container).children?.[0];
    const nested = (leading as Container | undefined)?.children?.[0];
    const internalSpacer = (oneLineSpacer(leading) || oneLineSpacer(nested)) && part.length > 1 && stripTerminalSequences(part[0]!) === "";
    const boxed = part.length > (internalSpacer ? 2 : 1) && isCard(entry.component) &&
      isEdge(part[internalSpacer ? 1 : 0]!, "top", width) && isEdge(part[part.length - 1]!, "bottom", width);
    const join = previousBoxed && boxed;
    if (join && pending) {
      output.length = pending.row;
      for (let i = pending.mouse; i < mouseChildren.length; i++) mouseChildren[i] = { ...mouseChildren[i]!, height: 0 };
    }
    const skipped = join && internalSpacer ? 1 : 0;
    if (skipped) {
      const component = entry.component;
      const remaining = part.slice(skipped);
      // Preserve any OSC zone markers on the removed spacer.
      const controls = part.slice(0, skipped).flatMap(row => row.match(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu) ?? []).join("");
      remaining[0] = controls + remaining[0]!;
      output.push(...remaining);
      const mouse: Component = {
        render: w => component.render(w).slice(skipped),
        invalidate: () => component.invalidate?.(),
        handleMouse: event => component.handleMouse?.({ ...event, y: event.y + skipped, height: event.height + skipped }),
      };
      mouseChildren.push({ component: mouse, height: entry.height - skipped });
    } else {
      output.push(...part);
      mouseChildren.push(entry);
    }
    if (part.length || pending) previousBoxed = boxed;
    pending = undefined;
  }
  if (layout) layout.children = mouseChildren;
  else if (childLines && output.length !== rows.length && cached.handleMouse) {
    let patch = cached[MOUSE_PATCH];
    if (!patch) {
      patch = {};
      Object.defineProperty(cached, MOUSE_PATCH, { value: patch });
    }
    const slot = patch;
    if (!slot.installed) {
      slot.originalMouse = cached.handleMouse;
      slot.originalRender = cached.render;
      cached.render = function (this: CachedContainer, width) { return slot.render!.call(this, width); };
      cached.handleMouse = function (this: CachedContainer, event) { return slot.mouse!.call(this, event); };
      slot.installed = true;
    }
    const originalMouse = slot.originalMouse!;
    const originalRender = slot.originalRender!;
    slot.render = function (this: CachedContainer, width) {
      slot.layout = undefined;
      return originalRender.call(this, width);
    };
    slot.mouse = function (this: CachedContainer, event) {
      const translated = slot.layout;
      if (!translated || translated.width !== event.width) return originalMouse.call(this, event);
      // Leave Pi's cached render inputs intact. Swap only for mouse dispatch.
      const previous = cached.childLines;
      cached.childLines = translated;
      // A prior release's wrapper also reads this slot; prevent double translation.
      slot.layout = undefined;
      try { return originalMouse.call(this, event); }
      finally {
        if (cached.childLines === translated) cached.childLines = previous;
        if (slot.layout === undefined) slot.layout = translated;
      }
    };
    patch.layout = translatedChildLines(childLines, width, mouseChildren, output);
  }
  return output;
}
