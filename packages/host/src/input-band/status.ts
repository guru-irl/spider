import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { ACTIVITY_FRAMES, MOON_CYCLE_MS, type IconStyle } from "@spider/ui";
import type { CompactionStatusState } from "../compaction/index.js";
import { createHalfBox } from "./box.js";
import type { InputBandHost } from "./index.js";

type Details = { label?: string; percent?: number; trigger?: CompactionStatusState["current"] };
const PATCH = Symbol.for("spider.status.moon");
type Options = { theme: () => Theme; iconStyle: () => IconStyle; details?: () => Details };
type Slot = { options?: Options };
type Indicator = {
  kind?: unknown; message?: unknown; render?: (width: number) => string[]; getRenderedIndicator?: () => string;
  setIndicator?: (options: { frames: string[]; intervalMs: number }) => void;
};
type Mode = { showStatusIndicator: (indicator: Indicator) => void; statusContainer?: { children?: unknown[] }; [PATCH]?: Slot };

// Pi owns the indicator, its animation and Escape handler. Only replace its
// render while the known standalone indicator is present in the status container.
function decorateCompaction(indicator: Indicator, options: Options, slot: Slot): void {
  if (typeof indicator.message !== "string" || typeof indicator.render !== "function" ||
      typeof indicator.getRenderedIndicator !== "function" || !options.details) return;
  const match = /^(Compacting context\.\.\.|Auto-compacting\.\.\.|Context overflow detected, Auto-compacting\.\.\.) \((.+) to cancel\)$/u.exec(indicator.message);
  if (!match || !match[2].trim()) return;
  const details = options.details();
  const triggered = match[1] === "Compacting context..." ? details.trigger : undefined;
  const label = triggered?.label ?? details.label;
  const percent = triggered?.percent ?? details.percent;
  const parts = [label, typeof percent === "number" && Number.isFinite(percent) ? `${percent.toFixed(1)}% of context` : undefined,
    triggered ? `threshold ${triggered.threshold}%` : match[1].startsWith("Context overflow") ? "context overflow" : undefined].filter(Boolean);
  const hint = `${match[2]} to cancel`;
  const original = indicator.render;
  const spinner = indicator.getRenderedIndicator.bind(indicator);
  const box = createHalfBox(1, text => options.theme().bg("customMessageBg", text));
  const content: Component = {
    invalidate() {},
    render(width) {
      const theme = options.theme();
      const mark = spinner();
      const title = mark + " " + theme.bold(theme.fg("customMessageText", "compacting"));
      const space = width - visibleWidth(title) - visibleWidth(hint);
      if (space < 2) throw new Error("status card too narrow");
      const heading = title + " ".repeat(space) + theme.fg("dim", hint);
      const indent = " ".repeat(visibleWidth(mark) + 1);
      const detailWidth = width - visibleWidth(indent);
      const description = parts.join(" · ");
      const rows = description && detailWidth > 0 ? wrapTextWithAnsi(theme.fg("dim", description), detailWidth).map(row => indent + row) : [];
      return [heading, ...rows].map(row => truncateToWidth(row, width));
    },
  };
  box.addChild(content);
  indicator.render = width => {
    if (slot.options !== options) return original.call(indicator, width);
    try { return box.render(width); } catch { return original.call(indicator, width); }
  };
}

export function installMoonStatus(host: InputBandHost, theme: () => Theme, iconStyle: () => IconStyle, details?: () => Details): () => void {
  const prototype = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  if (!prototype || typeof prototype.showStatusIndicator !== "function") return () => {};
  if (!Object.hasOwn(prototype, PATCH)) {
    const show = prototype.showStatusIndicator;
    const slot: Slot = {};
    Object.defineProperty(prototype, PATCH, { value: slot });
    prototype.showStatusIndicator = function (indicator) {
      show.call(this, indicator);
      const options = slot.options;
      if (!options || !indicator || typeof indicator.setIndicator !== "function" ||
          (indicator.kind !== "compaction" && indicator.kind !== "branchSummary" && indicator.kind !== "retry")) return;
      try {
        const current = options.theme();
        const frames = ACTIVITY_FRAMES[options.iconStyle()].working;
        const color = indicator.kind === "retry" ? "warning" : "accent";
        indicator.setIndicator({ frames: frames.map(frame => current.fg(color, frame)), intervalMs: MOON_CYCLE_MS / frames.length });
        if (indicator.kind === "compaction" && this.statusContainer?.children?.length === 1 && this.statusContainer.children[0] === indicator) {
          decorateCompaction(indicator, options, slot);
        }
      } catch { /* An unsupported host keeps Pi's own indicator. */ }
    };
  }
  const slot = prototype[PATCH]!;
  const options = { theme, iconStyle, details };
  slot.options = options;
  return () => { if (slot.options === options) slot.options = undefined; };
}
