import {
  ScrollView, matchesKey, truncateToWidth, visibleWidth,
  type Component, type OverlayOptions, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

export const FULLSCREEN_READER_OVERLAY: { overlay: true; overlayOptions: OverlayOptions } = {
  overlay: true,
  overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
};

export interface ReaderTab {
  label: string;
  count?: number | string;
  content: Component;
}

export interface ReaderDocument {
  title: string;
  breadcrumb?: string;
  tabs: readonly [ReaderTab, ...ReaderTab[]];
  footerHint?: string;
}

type ReaderColor = "accent" | "borderMuted" | "dim" | "muted" | "text" | "scrollbarTrack" | "scrollbarThumb";
export interface ReaderEnvironment {
  theme: { fg(role: ReaderColor, text: string): string; bold(text: string): string };
  height(): number;
  requestRender(): void;
  close(): void;
}

type Hit = { x: number; y: number; width: number };

const fit = (text: string, width: number) => truncateToWidth(text, width, "…", true);

function splitRow(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  return rightWidth > 0 && rightWidth + 2 <= width ? fit(left, width - rightWidth - 1) + " " + right : fit(left, width);
}

const hits = (rect: Hit, { x, y }: TuiMouseEvent) => y === rect.y && x >= rect.x && x < rect.x + rect.width;

export interface ReaderAnchor { item: object; offset: number }
interface ReaderPaneOptions {
  followEnd?: boolean;
  anchor?: { at(row: number): ReaderAnchor | undefined; locate(anchor: ReaderAnchor): number | undefined };
}

/** Scrollable content in an already-positioned rectangle. Mouse coordinates are local to the pane. */
export class ReaderPane {
  private readonly scroll: ScrollView;
  private content: { width: number; lines: readonly string[] } | undefined;
  private grabOffset: number | undefined;
  private width = 0;
  private paintedTop = 0;

  constructor(content: Component, private readonly env: Pick<ReaderEnvironment, "theme" | "requestRender">,
    private readonly options: ReaderPaneOptions = {}) {
    this.scroll = new ScrollView(content, {
      follow: options.followEnd ? "end" : "none",
      scrollbar: "auto",
      scrollbarTrackStyle: text => this.env.theme.fg("scrollbarTrack", text),
      scrollbarThumbStyle: text => this.env.theme.fg("scrollbarThumb", text),
    });
  }

  invalidate(): void {
    this.scroll.invalidate();
    this.content = undefined;
  }

  dispose(): void { this.scroll.setScrollbar("hidden"); }

  reset(): void {
    this.grabOffset = undefined;
    this.scroll.updateLayout(0, 0, this.env.requestRender);
    this.scroll.setScrollbarActive(false);
    this.content = undefined;
  }

  page(delta: -1 | 1): void { this.scroll.scrollBy(delta * Math.max(1, this.scroll.viewportHeight - 4)); }
  scrollBy(delta: number): void { this.scroll.scrollBy(delta); }
  start(): void { this.scroll.scrollToStart(); }
  end(): void { this.scroll.scrollToEnd(); }

  reveal(row: number): void {
    const { scrollTop, viewportHeight } = this.scroll;
    if (!viewportHeight) return;
    if (row < scrollTop) this.scroll.scrollTo(row);
    else if (row >= scrollTop + viewportHeight) this.scroll.scrollTo(row - viewportHeight + 1);
  }

  rowAt(y: number): number | undefined {
    return y >= 0 && y < this.scroll.viewportHeight ? this.paintedTop + y : undefined;
  }

  private get maxScrollTop(): number {
    return Math.max(0, (this.content?.lines.length ?? 0) - this.scroll.viewportHeight);
  }

  get canScroll(): boolean { return this.maxScrollTop > 0; }
  get following(): boolean { return this.scroll.isFollowingEnd; }

  get progress(): number {
    return this.maxScrollTop ? Math.round(100 * this.scroll.scrollTop / this.maxScrollTop) : 0;
  }

  private thumb() {
    // Pi paints scroll layout nodes only in the main tree, not in overlays.
    // Keep its geometry here; ScrollView owns clamping and the auto-hide timer.
    const height = this.scroll.viewportHeight;
    const size = Math.max(Math.min(2, height), Math.round(height * height / (height + this.maxScrollTop)));
    const travel = height - size;
    const offset = Math.round(travel * this.scroll.scrollTop / this.maxScrollTop);
    return { offset, size, travel };
  }

  private scrollToPointer(y: number, travel: number, grabOffset: number): void {
    const offset = Math.max(0, Math.min(travel, y - grabOffset));
    this.scroll.scrollTo(travel ? Math.round((offset / travel) * this.maxScrollTop) : 0);
  }

  render(width: number, height: number): string[] {
    this.width = width;
    const contentWidth = Math.max(0, width - 1);
    const replacesRows = this.content?.width !== contentWidth;
    const top = this.scroll.scrollTop;
    const preserveTop = this.options.followEnd && !this.following && (replacesRows || height !== this.scroll.viewportHeight);
    const anchor = preserveTop ? this.options.anchor?.at(top) : undefined;
    if (!this.content || replacesRows) {
      this.content = { width: contentWidth, lines: contentWidth > 0 ? this.scroll.render(contentWidth) : [] };
    }
    this.scroll.updateLayout(this.content.lines.length, height, this.env.requestRender);
    if (preserveTop) this.scroll.scrollTo(anchor ? this.options.anchor?.locate(anchor) ?? top : top, { disableFollow: true });
    this.paintedTop = this.scroll.scrollTop;
    const thumb = this.maxScrollTop > 0 && this.scroll.isScrollbarVisible ? this.thumb() : undefined;
    return Array.from({ length: height }, (_, row) => {
      if (!width) return "";
      const text = this.content?.lines[this.paintedTop + row] ?? "";
      const bar = !thumb ? " " : row >= thumb.offset && row < thumb.offset + thumb.size
        ? this.scroll.scrollbarThumbStyle(this.scroll.isScrollbarActive ? "█" : "┃")
        : this.scroll.scrollbarTrackStyle("│");
      return truncateToWidth(text, contentWidth, "", true) + bar;
    });
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.width) return;
    const onTrack = this.maxScrollTop > 0 && event.x === this.width - 1 && this.rowAt(event.y) !== undefined;
    if (event.type === "move" || event.type === "wheel") {
      // A buttonless move also ends a gesture if the terminal lost focus and
      // Pi cleared its capture before it could deliver the release.
      if (event.type === "move") this.grabOffset = undefined;
      this.scroll.setScrollbarActive(onTrack || this.grabOffset !== undefined);
      if (event.type === "wheel") {
        this.scroll.scrollBy(event.wheelDelta ?? 0);
        return { handled: true };
      }
      return;
    }
    if (event.type === "release" && this.grabOffset !== undefined) {
      this.grabOffset = undefined;
      this.scroll.setScrollbarActive(onTrack);
      return { handled: true };
    }
    if (event.type === "drag" && this.grabOffset !== undefined) {
      this.scrollToPointer(event.y, this.thumb().travel, this.grabOffset);
      return { handled: true };
    }
    if (event.type === "press" && event.button === "left") {
      this.grabOffset = undefined;
      const onVisibleTrack = onTrack && this.scroll.isScrollbarVisible;
      this.scroll.setScrollbarActive(onVisibleTrack);
      if (onVisibleTrack) {
        const { offset, size, travel } = this.thumb();
        const onThumb = event.y >= offset && event.y < offset + size;
        this.grabOffset = onThumb ? event.y - offset : Math.floor(size / 2);
        if (!onThumb) this.scrollToPointer(event.y, travel, this.grabOffset);
        return { handled: true, capture: true };
      }
    }
    return;
  }
}

export class TabbedReader implements Component {
  private tabIndex = 0;
  private readonly pane: ReaderPane;
  private viewport: { x: number; top: number; width: number; height: number } | undefined;
  private tabHits: (Hit & { index: number })[] = [];
  private closeHit: Hit | undefined;

  constructor(private readonly document: ReaderDocument, private readonly env: ReaderEnvironment) {
    this.pane = new ReaderPane({
      render: width => this.activeTab.content.render(width),
      invalidate: () => { for (const tab of this.document.tabs) tab.content.invalidate(); },
    }, env);
  }

  private get activeTab(): ReaderTab { return this.document.tabs[this.tabIndex]!; }

  invalidate(): void { this.pane.invalidate(); }
  dispose(): void { this.pane.dispose(); }

  private select(index: number): void {
    if (this.tabIndex === index) return;
    this.tabIndex = index;
    this.pane.reset();
    if (this.viewport) this.pane.render(this.viewport.width, this.viewport.height);
    this.env.requestRender();
  }

  handleInput(data: string): void {
    const tabs = this.document.tabs.length;
    if (matchesKey(data, "escape")) this.env.close();
    else if (matchesKey(data, "tab") || matchesKey(data, "right")) this.select((this.tabIndex + 1) % tabs);
    else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) this.select((this.tabIndex + tabs - 1) % tabs);
    else if (matchesKey(data, "up")) this.pane.scrollBy(-1);
    else if (matchesKey(data, "down")) this.pane.scrollBy(1);
    else if (matchesKey(data, "pageUp")) this.pane.page(-1);
    else if (matchesKey(data, "pageDown")) this.pane.page(1);
    else if (matchesKey(data, "home")) this.pane.start();
    else if (matchesKey(data, "end")) this.pane.end();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const view = this.viewport;
    if (!view) return;
    const handled = this.pane.handleMouse({ ...event, x: event.x - view.x, y: event.y - view.top, width: view.width, height: view.height });
    if (handled) return handled;
    if (event.button !== "left") return;
    const tab = this.tabHits.find(hit => hits(hit, event));
    const close = this.closeHit && hits(this.closeHit, event);
    // A handled press gives Pi a target for its synthesized click.
    if (event.type === "press" && (close || tab)) return { handled: true };
    if (event.type === "click") {
      if (close) { this.env.close(); return { handled: true }; }
      if (tab) { this.select(tab.index); return { handled: true }; }
    }
    return;
  }

  private tabLabel(index: number, width: number, bar: boolean): string {
    const { theme } = this.env;
    const tab = this.document.tabs[index]!;
    const active = this.tabIndex === index;
    const label = active ? theme.bold(theme.fg("text", tab.label)) : theme.fg("muted", tab.label);
    const count = tab.count === undefined ? "" : theme.fg(active ? "accent" : "dim", String(tab.count));
    const mark = !bar ? "" : active ? theme.fg("accent", "▏ ") : "  ";
    return mark + splitRow(label, count, Math.max(0, width - visibleWidth(mark)));
  }

  private compactTabs(width: number, y: number): string {
    const { tabs } = this.document;
    const { theme } = this.env;
    const side = width < 24 ? Math.min(2, Math.floor((width - 1) / 2)) : Math.floor(width / 4);
    const center = width - side * 2;
    const prev = (this.tabIndex + tabs.length - 1) % tabs.length;
    const next = (this.tabIndex + 1) % tabs.length;
    if (tabs.length > 1) {
      this.tabHits.push({ x: 0, y, width: side, index: prev }, { x: width - side, y, width: side, index: next });
    }
    const arrow = (glyph: string, label: string) => theme.fg("muted", glyph + (side >= 8 ? ` ${label}` : ""));
    return fit(tabs.length > 1 ? arrow("‹", tabs[prev]!.label) : "", side) +
      this.tabLabel(this.tabIndex, center, center >= 4) + fit(tabs.length > 1 ? arrow("›", tabs[next]!.label) : "", side);
  }

  render(width: number): string[] {
    const height = this.env.height();
    const { theme } = this.env;
    const { title, breadcrumb, tabs, footerHint } = this.document;
    this.tabHits = [];
    this.closeHit = undefined;
    if (width <= 0 || height <= 0) { this.viewport = undefined; return []; }
    const hasRules = height >= 6;
    const hasNavigationRow = height >= 4;
    const rail = width >= 64 && height >= 6 ? Math.min(28, Math.max(22, Math.floor(width / 5))) : 0;
    const margin = width >= 8 ? 2 : 0;
    const navY = hasRules ? 2 : 1;
    const top = navY + (hasNavigationRow ? 1 : 0);
    const bodyHeight = Math.max(0, height - top - (hasRules ? 2 : hasNavigationRow ? 1 : 0));
    const x = rail + margin;
    this.viewport = { top, x, height: bodyHeight, width: width - x };
    const content = this.pane.render(width - x, bodyHeight);

    const close = width >= 24 ? "Close esc" : "esc";
    const trail = [breadcrumb, this.activeTab.label].filter(Boolean).join(" / ");
    const heading = theme.bold(theme.fg("text", title)) + theme.fg("muted", ` / ${trail}`);
    const rule = theme.fg("borderMuted", "─".repeat(width));
    const rows = [splitRow(heading, theme.fg("muted", close), width)];
    if (width >= close.length + 2) this.closeHit = { x: width - close.length, y: 0, width: close.length };
    if (hasRules) rows.push(rule);
    const divider = theme.fg("borderMuted", "│");
    if (hasNavigationRow) rows.push(rail ? " ".repeat(rail - 1) + divider + " ".repeat(width - rail) : this.compactTabs(width, navY));

    const firstTab = Math.max(0, this.tabIndex - bodyHeight + 1);
    for (let row = 0; row < bodyHeight; row++) {
      const index = firstTab + row;
      let left = "";
      if (rail) {
        if (index < tabs.length) this.tabHits.push({ x: 0, y: top + row, width: rail - 1, index });
        left = (index < tabs.length ? this.tabLabel(index, rail - 2, true) : " ".repeat(rail - 2)) + " " + divider;
      }
      rows.push(left + " ".repeat(margin) + (content[row] ?? ""));
    }
    if (hasRules) rows.push(rule);
    if (hasNavigationRow) {
      const hint = footerHint ?? (width >= 60 ? "↑↓ scroll  PgUp/PgDn page  Tab sections  Esc close" : "↑↓ scroll  Tab sections");
      rows.push(splitRow(theme.fg("dim", hint), theme.fg("muted", `${this.pane.progress}% scrolled`), width));
    }
    return rows;
  }
}
