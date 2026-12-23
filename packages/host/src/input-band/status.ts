import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { ACTIVITY_FRAMES, isIconStyle, MOON_CYCLE_MS, type IconStyle } from "@spider/ui";
import type { CompactionStatusState } from "../compaction/index.js";
import { createHalfBox } from "./box.js";
import type { InputBandHost } from "./index.js";

type Details = { label?: string; fallbackLabel?: string; fallback?: () => boolean; percent?: number; trigger?: CompactionStatusState["current"] };
const PATCH = Symbol.for("spider.status.moon");
type Options = { theme: () => Theme; iconStyle: () => IconStyle; details?: () => Details };
type Slot = { options?: Options; installed?: true; active?: { options: Options; decorate: (mode: Mode, indicator: Indicator, options: Options) => void } };
type Indicator = {
  kind?: unknown; message?: unknown; render?: Component["render"]; getRenderedIndicator?: () => string;
  setIndicator?: (options: { frames: string[]; intervalMs: number }) => void;
};
type Mode = { showStatusIndicator: (indicator: Indicator) => void; statusContainer?: { children?: unknown[] }; [PATCH]?: Slot };

const QUEUE_PATCH = Symbol.for("spider.status.quiet-compaction-queue");
const QUEUED_STATUS = "Queued message for after compaction";
type QueueMode = {
  queueCompactionMessage: (text: string, mode: string) => void;
  showStatus: (message: string) => void;
  [QUEUE_PATCH]?: QueueSlot;
};
type QueueSlot = {
  original: QueueMode["showStatus"]; wrapped: QueueMode["showStatus"]; active?: object; installed?: true;
  current?: { filter: (mode: QueueMode, message: string) => boolean };
};

// Pi has no hook for this transcript line. Filter it only for the known
// queue method shape, leaving all other status messages to Pi.
export function installQuietCompactionQueue(host: InputBandHost): () => void {
  const prototype = host.InteractiveMode?.prototype as unknown as QueueMode | undefined;
  if (!prototype || typeof prototype.queueCompactionMessage !== "function" || typeof prototype.showStatus !== "function") return () => {};
  const queue = prototype.queueCompactionMessage;
  const shape = Function.prototype.toString.call(queue).replace(/\s+/gu, " ").trim();
  const knownShape = [
    "queueCompactionMessage(text, mode) {",
    "this.compactionQueuedMessages.push({ text, mode });",
    "this.editor.addToHistory?.(text);",
    'this.editor.setText("");',
    "this.updatePendingMessagesDisplay();",
    `this.showStatus("${QUEUED_STATUS}");`,
    "}",
  ].join(" ");
  if (shape !== knownShape) return () => {};
  if (!Object.hasOwn(prototype, QUEUE_PATCH)) Object.defineProperty(prototype, QUEUE_PATCH, { value: {}, configurable: true });
  const slot = prototype[QUEUE_PATCH]!;
  if (!slot.installed) {
    const original = prototype.showStatus;
    // Older wrappers read active from this slot; leave them inactive.
    slot.active = undefined;
    slot.original = original;
    slot.wrapped = function (this: QueueMode, message: string) {
      if (slot.current?.filter(this, message)) return;
      return original.call(this, message);
    };
    prototype.showStatus = slot.wrapped;
    slot.installed = true;
  }
  const current = { filter: (mode: QueueMode, message: string) => mode.queueCompactionMessage === queue && message === QUEUED_STATUS };
  slot.current = current;
  return () => {
    if (slot.current !== current) return;
    slot.current = undefined;
    if (prototype.showStatus === slot.wrapped) {
      prototype.showStatus = slot.original;
      delete prototype[QUEUE_PATCH];
    }
  };
}

// Pi owns the indicator, its animation and Escape handler. Only replace its
// render while the known standalone indicator is present in the status container.
function decorateCompaction(indicator: Indicator, options: Options, slot: Slot): void {
  if (typeof indicator.message !== "string" || typeof indicator.render !== "function" ||
      typeof indicator.getRenderedIndicator !== "function" || !options.details) return;
  const match = /^(Compacting context\.\.\.|Auto-compacting\.\.\.|Context overflow detected, Auto-compacting\.\.\.) \((.+) to cancel\)$/u.exec(indicator.message);
  if (!match || !match[2].trim()) return;
  const details = options.details();
  const triggered = match[1] === "Compacting context..." ? details.trigger : undefined;
  const percent = triggered?.percent ?? details.percent;
  const description = () => [details.fallback?.() ? details.fallbackLabel : triggered?.label ?? details.label,
    typeof percent === "number" && Number.isFinite(percent) ? `${percent.toFixed(1)}% of context` : undefined,
    triggered ? `threshold ${triggered.threshold}%` : match[1].startsWith("Context overflow") ? "context overflow" : undefined].filter(Boolean).join(" · ");
  const hint = `${match[2]} to cancel`;
  const original = indicator.render;
  const spinner = indicator.getRenderedIndicator.bind(indicator);
  const box = compactionCard(options.theme, spinner, hint, description, "native");
  indicator.render = width => {
    if (slot.active?.options !== options) return original.call(indicator, width);
    try { return box.render(width); } catch { return original.call(indicator, width); }
  };
}

function compactionCard(getTheme: () => Theme, spinner: () => string, hint: string, description: string | (() => string), mode: "native" | "busy") {
  const box = createHalfBox(1, text => getTheme().bg("customMessageBg", text), glyph => getTheme().fg("dim", glyph));
  const content: Component = {
    invalidate() {},
    render(width) {
      const theme = getTheme();
      const mark = spinner();
      const title = mark + " " + theme.bold(theme.fg("customMessageText", "compacting"));
      const titleWidth = visibleWidth(title);
      const space = width - titleWidth - visibleWidth(hint);
      if (space < 2 && mode === "native") throw new Error("status card too narrow");
      if (width < titleWidth) return [truncateToWidth(title, width)];
      const heading = space < 2 ? title : title + " ".repeat(space) + theme.fg("dim", hint);
      const indent = " ".repeat(visibleWidth(mark) + 1);
      const detailWidth = width - visibleWidth(indent);
      const text = typeof description === "function" ? description() : description;
      const detail = space < 2 ? `${hint}\n${text}` : text;
      const rows = detail && detailWidth > 0
        ? wrapTextWithAnsi(theme.fg("dim", detail), detailWidth).map(row => indent + row) : [];
      return [heading, ...rows].map(row => truncateToWidth(row, width));
    },
  };
  box.addChild(content);
  return box;
}

// A turn boundary summary isn't a Pi compaction: no native loader or Escape binding.
export function showBusyCompaction(
  ctx: ExtensionContext, trigger: NonNullable<CompactionStatusState["current"]>, icons: unknown,
): (() => void) | undefined {
  const key = "spider-busy-compaction";
  const signal = ctx.signal;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  // Pi disposes a replaced component. Its old attempt must never clear the new one.
  function dispose() {
    disposed = true;
    clearInterval(timer);
    signal?.removeEventListener("abort", close);
  }
  function close() {
    if (disposed) return;
    dispose();
    try { ctx.ui.setWidget(key, undefined); } catch { /* UI already detached. */ }
  }
  try {
    if (ctx.mode !== "tui" || !ctx.hasUI || !ctx.ui.setWidget || signal?.aborted) return;
    const frames = ACTIVITY_FRAMES[isIconStyle(icons) ? icons : "text"].working;
    signal?.addEventListener("abort", close, { once: true });
    ctx.ui.setWidget(key, tui => {
      let frame = 0;
      const box = compactionCard(() => ctx.ui.theme, () => ctx.ui.theme.fg("accent", frames[frame]),
        `${trigger.percent.toFixed(1)}% of context`, `Crossed ${trigger.threshold}% · Work resumes automatically · ${trigger.label}`, "busy");
      timer = setInterval(() => {
        frame = (frame + 1) % frames.length;
        try { box.invalidate(); tui.requestRender(); } catch { close(); }
      }, MOON_CYCLE_MS / frames.length);
      timer.unref();
      return {
        dispose,
        invalidate: () => box.invalidate(),
        render(width) {
          try { return disposed ? [] : box.render(width); } catch { return []; }
        },
      };
    });
    return close;
  } catch { close(); }
}

export function installMoonStatus(host: InputBandHost, theme: () => Theme, iconStyle: () => IconStyle, details?: () => Details): () => void {
  const prototype = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  if (!prototype || typeof prototype.showStatusIndicator !== "function") return () => {};
  if (!Object.hasOwn(prototype, PATCH)) Object.defineProperty(prototype, PATCH, { value: {} });
  const slot = prototype[PATCH]!;
  if (!slot.installed) {
    const show = prototype.showStatusIndicator;
    // The retired wrapper reads options; leave it inactive across reactivation.
    slot.options = undefined;
    prototype.showStatusIndicator = function (indicator) {
      show.call(this, indicator);
      const active = slot.active;
      if (active) active.decorate(this, indicator, active.options);
    };
    slot.installed = true;
  }
  const options = { theme, iconStyle, details };
  const active: NonNullable<Slot["active"]> = { options, decorate: (mode, indicator, options) => {
    if (!indicator || typeof indicator.setIndicator !== "function" ||
        (indicator.kind !== "compaction" && indicator.kind !== "branchSummary" && indicator.kind !== "retry")) return;
    try {
      const current = options.theme();
      const frames = ACTIVITY_FRAMES[options.iconStyle()].working;
      const color = indicator.kind === "retry" ? "warning" : "accent";
      indicator.setIndicator({ frames: frames.map(frame => current.fg(color, frame)), intervalMs: MOON_CYCLE_MS / frames.length });
      if (indicator.kind === "compaction" && mode.statusContainer?.children?.length === 1 && mode.statusContainer.children[0] === indicator) {
        decorateCompaction(indicator, options, slot);
      }
    } catch { /* An unsupported host keeps Pi's own indicator. */ }
  } };
  slot.active = active;
  return () => { if (slot.active === active) slot.active = undefined; };
}
