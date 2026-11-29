import { Spacer, type Component } from "@earendil-works/pi-tui";

type Container = Component & { children: Component[] };
type MouseEntry = { component: Component; height: number };
type MouseLayout = { width?: number; children?: MouseEntry[] };
type ChildLines = { width: number; children: readonly Component[]; parts: readonly (readonly string[])[]; lines: readonly string[] };
type CachedContainer = { childLines?: ChildLines; render: Component["render"]; handleMouse?: Component["handleMouse"]; [MOUSE_PATCH]?: MousePatch };
type MousePatch = { layout?: ChildLines };
const MOUSE_PATCH = Symbol.for("spider.tool-card-join.mouse");
type CardEdge = (row: string, edge: "top" | "bottom", width: number) => boolean;
type SpacerClass = abstract new (...args: never[]) => unknown;
type Kind = "tool" | "card" | "user";

export interface JoinToolCardOptions {
  /** The active host's Spacer class (bundled Pi has its own pi-tui copy). */
  Spacer?: SpacerClass;
  /** Spider custom messages, entries, and the compaction card. */
  isCard?: (component: Component) => boolean;
  /** A styled user message with half edges. */
  isUser?: (component: Component) => boolean;
  /** Invisible assistant turns between cards. */
  isBlank?: (component: Component, rows: string[]) => boolean;
}

// Pi owns the layout and hit map. Drop only a known spacer between recognized
// half edges, and keep the original local coordinates for mouse dispatch.
export function joinToolCards<T extends readonly string[]>(container: { children: Component[]; render: Component["render"]; handleMouse?: Component["handleMouse"] }, rows: T, width: number,
  isTool: (component: Component) => boolean, isEdge: CardEdge, options: JoinToolCardOptions = {}): T | string[] {
  const cached = container as CachedContainer;
  if (cached[MOUSE_PATCH]) cached[MOUSE_PATCH]!.layout = undefined;
  const kind = (component: Component): Kind | undefined => isTool(component) ? "tool"
    : options.isCard?.(component) ? "card" : options.isUser?.(component) ? "user" : undefined;
  if (width < 1 || !container.children?.some(child => {
    const value = kind(child);
    return value === "tool" || value === "card";
  })) return rows;
  const layout = (container as { mouseLayout?: MouseLayout }).mouseLayout;
  const childLines = cached.childLines;
  const entries = layout?.children ?? (childLines && childLines.parts.length === childLines.children.length
    ? childLines.children.map((component, i) => ({ component, height: childLines.parts[i].length })) : undefined);
  if ((layout?.width ?? childLines?.width) !== width || !Array.isArray(entries) || entries.length !== container.children.length ||
    entries.some((entry, i) => entry.component !== container.children[i] || !Number.isInteger(entry.height) || entry.height < 0) ||
    entries.reduce((sum, entry) => sum + entry.height, 0) !== rows.length) return rows;
  const SpacerType = options.Spacer ?? Spacer;
  const oneLineSpacer = (component: unknown) => component instanceof SpacerType &&
    (component as { lines: unknown }).lines === 1;
  const output: string[] = [];
  const mouseChildren: MouseEntry[] = [];
  let offset = 0;
  let previous: Kind | undefined;
  let joined = false;
  let pending: { row: number; mouse: number; spacer: boolean } | undefined;
  for (const entry of entries) {
    const part = rows.slice(offset, offset + entry.height);
    offset += entry.height;
    // Pi puts the compaction and user spacer beside the component, whereas
    // tools, messages, and entries own their leading spacer inside it.
    const externalSpacer = previous && !pending?.spacer && oneLineSpacer(entry.component) && part.length === 1 && part[0] === "";
    if (previous && (externalSpacer || options.isBlank?.(entry.component, part))) {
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
    const current = kind(entry.component);
    const leading = current && (entry.component as Container).children?.[0];
    const internalSpacer = oneLineSpacer(leading) && part.length > 1 && part[0] === "";
    const top = internalSpacer ? part[1] : part[0];
    const join = previous && current && (previous === "card" || current === "card" || previous === "tool" && current === "tool") &&
      (pending || internalSpacer) && top !== undefined && isEdge(top, "top", width);
    if (join && pending) {
      joined = true;
      output.length = pending.row;
      for (let i = pending.mouse; i < mouseChildren.length; i++) mouseChildren[i] = { ...mouseChildren[i]!, height: 0 };
    }
    if (join && internalSpacer) {
      joined = true;
      const component = entry.component;
      output.push(...part.slice(1));
      const mouse: Component = {
        render: w => component.render(w).slice(1),
        invalidate: () => component.invalidate?.(),
        handleMouse: event => component.handleMouse?.({ ...event, y: event.y + 1, height: event.height + 1 }),
      };
      mouseChildren.push({ component: mouse, height: entry.height - 1 });
    } else {
      output.push(...part);
      mouseChildren.push(entry);
    }
    if (part.length || pending) previous = current && part.length > 0 && isEdge(part[part.length - 1]!, "bottom", width) ? current : undefined;
    pending = undefined;
  }
  if (layout) layout.children = mouseChildren;
  else if (childLines && joined && cached.handleMouse) {
    let patch = cached[MOUSE_PATCH];
    if (!patch) {
      patch = {};
      const originalMouse = cached.handleMouse;
      const originalRender = cached.render;
      Object.defineProperty(cached, MOUSE_PATCH, { value: patch });
      cached.render = function (this: CachedContainer, width) {
        patch!.layout = undefined;
        return originalRender.call(this, width);
      };
      cached.handleMouse = function (this: CachedContainer, event) {
        const translated = patch!.layout;
        if (!translated || translated.width !== event.width) return originalMouse.call(this, event);
        // Leave Pi's cached render inputs intact. Swap only for mouse dispatch.
        const previous = cached.childLines;
        cached.childLines = translated;
        try { return originalMouse.call(this, event); }
        finally { if (cached.childLines === translated) cached.childLines = previous; }
      };
    }
    patch.layout = { width, children: mouseChildren.map(entry => entry.component),
      parts: mouseChildren.map(entry => Array<string>(entry.height).fill("")), lines: output };
  }
  return output;
}
