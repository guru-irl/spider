import { visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";

export type DockLink = { id: "decisions" | "status"; label: string; shortcutHint?: string; open(): void };
type PaintedLink = { link: DockLink; text: string; width: number };
const GAP = "    ";

export class DecisionLinks implements Component {
  private hits: { link: DockLink; x: number; y: number; end: number }[] = [];
  private pressed: DockLink["id"] | undefined;

  constructor(private readonly theme: ThemeAdapter, private readonly links: () => readonly DockLink[]) {}

  invalidate(): void { this.hits = []; this.pressed = undefined; }

  private paint(link: DockLink): PaintedLink {
    const { theme } = this;
    const glyph = icon(theme.iconStyle, link.id === "status" ? "status" : "decision");
    const ageAt = link.id === "status" ? link.label.indexOf(" · ") : -1;
    const name = ageAt < 0 ? link.label : link.label.slice(0, ageAt);
    const text = theme.fg(link.id === "decisions" ? "accent" : "muted", `${glyph} ${name}`) +
      (ageAt < 0 ? "" : theme.fg("dim", link.label.slice(ageAt)));
    return { link, text, width: visibleWidth(text) };
  }

  /** The overflow row, if present, is part of the same local mouse rectangle. */
  render(width: number, overflow?: string): string[] {
    this.hits = [];
    const links = this.links();
    const decision = links.find(link => link.id === "decisions");
    const status = links.find(link => link.id === "status");
    const picked = [decision, status].flatMap(link => link ? [this.paint(link)] : []);
    const total = () => picked.reduce((sum, item) => sum + item.width, 0) + GAP.length * Math.max(0, picked.length - 1);
    const available = overflow === undefined ? width : width - visibleWidth(overflow) - 2;
    if (total() > available && status) picked.pop();
    if (!picked.length) return overflow === undefined ? [] : [overflow];
    if (total() > width) return overflow === undefined ? [] : [overflow];
    const shared = overflow !== undefined && total() <= available;
    const y = overflow !== undefined && !shared ? 1 : 0;
    const room = shared ? available : width;
    for (const item of picked) {
      if (!item.link.shortcutHint) continue;
      const hint = this.theme.fg("dim", ` (${item.link.shortcutHint})`);
      const size = visibleWidth(hint);
      if (total() + size <= room) { item.text += hint; item.width += size; }
    }
    let x = width - total();
    for (const { link, width: size } of picked) {
      this.hits.push({ link, x, y, end: x + size });
      x += size + GAP.length;
    }
    const leading = shared ? overflow! : "";
    const row = leading + " ".repeat(this.hits[0]!.x - visibleWidth(leading)) + picked.map(({ text }) => text).join(GAP);
    return y ? [overflow!, row] : [row];
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") this.pressed = undefined;
    if (event.button !== "left" || event.shift || event.alt || event.ctrl) return;
    const hit = this.hits.find(hit => hit.y === event.y && event.x >= hit.x && event.x < hit.end);
    if (event.type === "press" && hit) { this.pressed = hit.link.id; return { handled: true }; }
    if (event.type === "click") {
      const pressed = this.pressed;
      this.pressed = undefined;
      if (hit && hit.link.id === pressed) { hit.link.open(); return { handled: true }; }
    }
    return;
  }
}
