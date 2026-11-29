import { Spacer, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { composeHalfEdges } from "./tool-card-edge.js";

type Container = Component & { children: Component[] };
type MouseEntry = { component: Component; height: number };
type MouseLayout = { width?: number; children?: MouseEntry[] };
type ChildLines = { width: number; children: readonly Component[]; parts: readonly (readonly string[])[]; lines: readonly string[] };
type CachedContainer = { childLines?: ChildLines; render: Component["render"]; handleMouse?: Component["handleMouse"]; [MOUSE_PATCH]?: MousePatch };
type MousePatch = { layout?: ChildLines };
const MOUSE_PATCH = Symbol.for("spider.tool-card-join.mouse");
type CardEdge = (row: string, edge: "top" | "bottom", width: number) => boolean;
type SpacerClass = abstract new (...args: never[]) => unknown;
type Kind = "tool" | "card" | "user" | "other" | "plain";

export interface JoinToolCardOptions {
  /** The active host's Spacer class (bundled Pi has its own pi-tui copy). */
  Spacer?: SpacerClass;
  /** Spider custom messages, entries, and the compaction card. */
  isCard?: (component: Component) => boolean;
  /** A styled user message with half edges. */
  isUser?: (component: Component) => boolean;
  /** Other boxed transcript cards eligible for plain-content spacing only. */
  isGapCard?: (component: Component) => boolean;
  /** Invisible assistant turns between cards. */
  isBlank?: (component: Component, rows: string[]) => boolean;
}

// Pi owns the layout and hit map. Drop only known spacers adjoining a
// recognized half edge, and keep the original local coordinates for mouse dispatch.
export function joinToolCards<T extends readonly string[]>(container: Container, rows: T, width: number,
  isTool: (component: Component) => boolean, isEdge: CardEdge, options: JoinToolCardOptions = {}): T | string[] {
  const cached = container as CachedContainer;
  if (cached[MOUSE_PATCH]) cached[MOUSE_PATCH]!.layout = undefined;
  const kind = (component: Component): Kind | undefined => isTool(component) ? "tool"
    : options.isCard?.(component) ? "card" : options.isUser?.(component) ? "user"
      : options.isGapCard?.(component) ? "other" : undefined;
  if (width < 1 || !container.children?.some(child => {
    const value = kind(child);
    return value === "tool" || value === "card" || value === "other" || value === "user";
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
  let pending: { row: number; mouse: number; spacer: boolean; spacerRow?: number; spacerMouse?: number } | undefined;
  for (const entry of entries) {
    const part = rows.slice(offset, offset + entry.height);
    offset += entry.height;
    // Pi puts the compaction and user spacer beside the component, whereas
    // tools, messages, and entries own their leading spacer inside it.
    const externalSpacer = previous && !pending?.spacer && oneLineSpacer(entry.component) && part.length === 1 && part[0] === "";
    if (previous && (externalSpacer || options.isBlank?.(entry.component, part))) {
      pending ??= { row: output.length, mouse: mouseChildren.length, spacer: false };
      if (externalSpacer) {
        pending.spacer = true;
        pending.spacerRow = output.length;
        pending.spacerMouse = mouseChildren.length;
      }
      output.push(...part);
      mouseChildren.push(entry);
      continue;
    }
    if (pending && part.length === 0) {
      mouseChildren.push(entry);
      continue;
    }
    const identified = kind(entry.component);
    const leading = (entry.component as Container).children?.[0];
    const nested = (leading as Container | undefined)?.children?.[0];
    const internalSpacer = (oneLineSpacer(leading) || oneLineSpacer(nested)) && part.length > 1 && stripTerminalSequences(part[0]!) === "";
    const top = internalSpacer ? part[1] : part[0];
    const boxed = identified && top !== undefined && isEdge(top, "top", width);
    const current: Kind | undefined = boxed ? identified : top !== undefined && isEdge(top, "top", width) ? undefined
      : part.some(row => stripTerminalSequences(row).trim() !== "") ? "plain" : undefined;
    const card = (value: Kind | undefined) => value === "card" || value === "tool" || value === "other" || value === "user";
    const cardJoin = card(previous) && card(current) && boxed && part.length > (internalSpacer ? 2 : 1);
    const plainJoin = previous && current && (card(previous) && current === "plain" || previous === "plain" && card(current));
    const join = cardJoin || (plainJoin && (pending || internalSpacer));
    if (join && pending && cardJoin) {
      output.length = pending.row;
      for (let i = pending.mouse; i < mouseChildren.length; i++) mouseChildren[i] = { ...mouseChildren[i]!, height: 0 };
    } else if (join && pending?.spacerRow !== undefined && pending.spacerMouse !== undefined) {
      output.splice(pending.spacerRow, 1);
      mouseChildren[pending.spacerMouse] = { ...mouseChildren[pending.spacerMouse]!, height: 0 };
    }
    if (cardJoin && output.length && top !== undefined) {
      const at = output.length - 1;
      output[at] = composeHalfEdges(output[at]!, top, width) ?? output[at]!;
    }
    const skipped = join ? (internalSpacer ? 1 : 0) + (cardJoin ? 1 : 0) : 0;
    if (skipped) {
      const component = entry.component;
      const remaining = part.slice(skipped);
      // Pi places OSC zone markers on rows that may be removed at the seam.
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
    if (part.length || pending) previous = current === "plain" ? current
      : current && part.length > 0 && isEdge(part[part.length - 1]!, "bottom", width) ? current : undefined;
    pending = undefined;
  }
  if (layout) layout.children = mouseChildren;
  else if (childLines && output.length !== rows.length && cached.handleMouse) {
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
