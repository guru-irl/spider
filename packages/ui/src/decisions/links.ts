import { visibleWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { ThemeAdapter } from "../agents/types.js";
import { icon } from "../icons.js";

export type DockLink = { id: "decisions" | "status"; label: string; shortcutHint?: string; open(): void };
type PaintedLink = { link: DockLink; text: string; width: number };
type Density = "original" | "full" | "age" | "tiny" | "decision";

export class DecisionLinks {
  private hits: { link: DockLink; x: number; end: number }[] = [];
  private pressed: DockLink["id"] | undefined;

  constructor(private readonly theme: ThemeAdapter) {}

  invalidate(): void { this.hits = []; this.pressed = undefined; }

  private paint(link: DockLink, density: Density): PaintedLink {
    const { theme } = this;
    const glyph = icon(theme.iconStyle, link.id === "status" ? "status" : "decision");
    const tiny = density === "tiny" || density === "decision";
    let label = link.label;
    let suffix = "";
    if (link.id === "decisions") {
      if (density !== "original") label = label.replace(/^(\d+) open (decisions?)$/u, "$1 $2");
      if (tiny) label = label.replace(/^(\d+) decisions?$/u, "$1");
    } else {
      const ageAt = label.indexOf(" · ");
      if (ageAt >= 0) {
        const age = label.slice(ageAt + 3);
        if (density === "age") label = age;
        else if (tiny) label = age === "just now" ? "now" : age.replace(/ ago$/u, "");
        else { suffix = label.slice(ageAt); label = label.slice(0, ageAt); }
      }
    }
    const text = theme.fg(link.id === "decisions" ? "accent" : "muted", `${glyph} ${label}`) +
      (suffix ? theme.fg("dim", suffix) : "");
    return { link, text, width: visibleWidth(text) };
  }

  /** Return right-aligned links, compressing them before asking the dock for more room. */
  layout(width: number, links: readonly DockLink[], beside?: number): { x: number; text: string } | undefined {
    this.hits = [];
    const decision = links.find(link => link.id === "decisions");
    const status = links.find(link => link.id === "status");
    const levels: Density[] = beside === undefined ? ["original", "decision"] : ["full", "age", "tiny", "decision"];
    const room = beside === undefined ? width : width - beside;
    for (const density of levels) {
      const kept = [decision, density === "decision" ? undefined : status];
      const painted = kept.flatMap(link => link ? [this.paint(link, beside === undefined ? "original" : density)] : []);
      if (!painted.length) continue;
      const gap = density === "age" || density === "tiny" ? "   " : "    ";
      const total = () => painted.reduce((sum, item) => sum + item.width, 0) + gap.length * (painted.length - 1);
      const limit = density === "decision" ? width : room;
      if (total() > limit) continue;
      for (const item of painted) {
        if (!item.link.shortcutHint) continue;
        const hint = this.theme.fg("dim", ` (${item.link.shortcutHint})`);
        const size = visibleWidth(hint);
        // A hint must never displace the summary or force its own link row.
        if (total() + size <= room) { item.text += hint; item.width += size; }
      }
      const x = width - total();
      let left = x;
      for (const { link, width: size } of painted) {
        this.hits.push({ link, x: left, end: left + size });
        left += size + gap.length;
      }
      return { x, text: painted.map(item => item.text).join(gap) };
    }
    return;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") this.pressed = undefined;
    if (event.button !== "left" || event.shift || event.alt || event.ctrl) return;
    const hit = this.hits.find(hit => event.y === 0 && event.x >= hit.x && event.x < hit.end);
    if (event.type === "press" && hit) { this.pressed = hit.link.id; return { handled: true }; }
    if (event.type === "click") {
      const pressed = this.pressed;
      this.pressed = undefined;
      if (hit && hit.link.id === pressed) { hit.link.open(); return { handled: true }; }
    }
    return;
  }
}
