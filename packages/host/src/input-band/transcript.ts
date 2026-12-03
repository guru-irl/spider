import type { AgentSessionEvent, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { BAND_GLYPHS, bindHalfBox, bindToolCardShell, edgeInk, halfEdge, icon, isHalfEdge, isImageRow, joinToolCards, statusIcon, stripRow, type IconStyle } from "@spider/ui";
import type { InputBandHost } from "./index.js";
import { piTheme } from "../agents/theme-adapter.js";
import { toolCardBarColor } from "../render-result.js";
import { isShippedToolCard, renderHighlightPill } from "./card-title.js";
import { isSpiderMessageOrEntry } from "./card-identity.js";

const PATCH = Symbol.for("spider.transcript.render");
const OSC_START = "\x1b]133;A\x07";
const OSC_END = "\x1b]133;B\x07\x1b]133;C\x07";
type Container = Component & { children: Component[] };
type Options = { inputBand: boolean; theme: () => Theme; iconStyle: () => IconStyle };
type Decorator = (this: Container, render: Component["render"], width: number, options: Options) => ReturnType<Component["render"]>;
type Slot = { options?: Options; decorate: Decorator };

function patch(prototype: Container | undefined, options: Options, decorate: Decorator): () => void {
  if (!prototype || typeof prototype.render !== "function") return () => {};
  const target = prototype as Container & { [PATCH]?: Slot };
  if (!Object.hasOwn(target, PATCH)) {
    const render = target.render;
    const slot: Slot = { options, decorate };
    Object.defineProperty(target, PATCH, { value: slot });
    target.render = function (this: Container, width) {
      return slot.options ? slot.decorate.call(this, render, width, slot.options) : render.call(this, width);
    };
  }
  const slot = target[PATCH]!;
  slot.options = options;
  slot.decorate = decorate;
  return () => { if (slot.options === options) slot.options = undefined; };
}

// The current host keeps these fields private in its declarations. Both the class
// and the painted padding rows have to match before we change any output.
function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

type NoticePill = { label: string; detail: string; color: "error" | "warning"; glyph: "noticeError" | "noticeTruncated" };
const errorPill = (detail: string): NoticePill => ({ label: "error", detail, color: "error", glyph: "noticeError" });

function renderNoticePill(theme: Theme, style: IconStyle, pill: NoticePill): string {
  const title = style === "nerd" ? `${icon(style, pill.glyph)} ${pill.label}` : pill.label;
  return renderHighlightPill(theme, pill.color, title) + " " + theme.fg("text", pill.detail);
}

function renderAbortNotice(theme: Theme, detail: string, style?: IconStyle): string {
  const prefix = style === undefined ? "" : statusIcon(piTheme(theme, style), "fail") + " ";
  return prefix + theme.fg("error", detail);
}

const COMPACTION_PATCH = Symbol.for("spider.transcript.compaction-notice");
type CompactionMode = {
  chatContainer?: Container;
  outputPad?: number;
  handleEvent(event: AgentSessionEvent): Promise<void>;
  [COMPACTION_PATCH]?: CompactionSlot;
};
type CompactionSlot = { current?: { options: Options } };

function installCompactionNotices(host: InputBandHost, options: Options): () => void {
  const prototype = host.InteractiveMode?.prototype as unknown as CompactionMode | undefined;
  const { Spacer, Text } = host;
  if (!prototype || !Spacer || !Text || typeof prototype.handleEvent !== "function" ||
    !Object.getOwnPropertyDescriptor(prototype, "handleEvent")?.writable) return () => {};
  if (!Object.hasOwn(prototype, COMPACTION_PATCH)) {
    const native = prototype.handleEvent;
    const slot: CompactionSlot = {};
    Object.defineProperty(prototype, COMPACTION_PATCH, { value: slot });
    prototype.handleEvent = function (event) {
      const current = slot.current;
      if (!current || event.type !== "compaction_end" || event.result !== undefined) return native.call(this, event);
      const children = this.chatContainer?.children;
      const manual = event.reason === "manual";
      const padding = manual ? this.outputPad : 1;
      if (!Array.isArray(children) || typeof padding !== "number" || !Number.isInteger(padding) || padding < 0) return native.call(this, event);
      let detail: string;
      if (event.aborted) {
        if (!manual || event.errorMessage !== undefined) return native.call(this, event);
        detail = "Compaction cancelled";
      } else {
        const prefix = manual ? "Compaction failed: " : event.reason === "threshold" ? "Auto-compaction failed: " :
          event.reason === "overflow" ? "Context overflow recovery failed: " : undefined;
        if (!prefix || typeof event.errorMessage !== "string" || !event.errorMessage.startsWith(prefix) ||
          !event.errorMessage.slice(prefix.length).trim()) return native.call(this, event);
        detail = event.errorMessage;
      }
      const pill = event.aborted ? undefined : errorPill(detail);
      const before = children.length;
      // Let Pi add the spacer and message, restore Escape, and flush its queue.
      // Only decorate the two children this event just appended.
      return Promise.resolve(native.call(this, event)).then(() => {
        if (slot.current !== current || this.chatContainer?.children !== children || children.length !== before + 2) return;
        const [spacer, notice] = [children[before], children[before + 1]];
        if (!(spacer instanceof Spacer) || field(spacer, "lines") !== 1 || !(notice instanceof Text) ||
          notice.constructor.name !== "ThemedText" || field(notice, "paddingX") !== padding || field(notice, "paddingY") !== 0 ||
          field(notice, "customBgFn") !== undefined || Object.hasOwn(notice, "render")) return;
        const build = field(notice, "build");
        if (typeof build !== "function") return;
        try {
          const original = build.call(notice);
          const expected = manual ? `Error: ${detail}` : detail;
          if (typeof original !== "string" || stripTerminalSequences(original) !== stripTerminalSequences(expected)) return;
          const stock = notice.render;
          const styled = new Text("", padding, 0);
          notice.render = width => {
            const opts = slot.current?.options;
            if (opts) {
              try {
                const theme = opts.theme(), style = opts.iconStyle();
                styled.setText(pill ? renderNoticePill(theme, style, pill) :
                  renderAbortNotice(theme, detail, style === "text" ? undefined : style));
                return styled.render(width);
              } catch { /* An unsupported theme keeps Pi's own line. */ }
            }
            return stock.call(notice, width);
          };
        } catch { /* An unsupported component keeps Pi's own line. */ }
      });
    };
  }
  const slot = prototype[COMPACTION_PATCH]!;
  const current = { options };
  slot.current = current;
  return () => { if (slot.current === current) slot.current = undefined; };
}

export function renderSentBand({ width, rows, colors, bar, caret, osc }: {
  width: number; rows: string[]; colors: { bg: string; ink: string };
  bar(glyph: string): string; caret: string; osc: boolean;
}): string[] {
  const caretWidth = visibleWidth(caret);
  const inner = width - 1 - caretWidth;
  const first = rows.findIndex(row => stripTerminalSequences(row).trim() !== "");
  const indent = " ".repeat(caretWidth);
  return [(osc ? OSC_START : "") + bar(BAND_GLYPHS.barTop) + halfEdge(colors.ink, width - 1, "top"),
    ...rows.map((row, i) => bar(BAND_GLYPHS.bar) + stripRow(row, colors.bg, inner, i === first ? caret : indent)),
    (osc ? OSC_END : "") + bar(BAND_GLYPHS.barBottom) + halfEdge(colors.ink, width - 1, "bottom")];
}

export function installTranscriptBands(host: InputBandHost, options: Options): () => void {
  const off: Array<() => void> = [installCompactionNotices(host, options)];
  off.push(patch(host.AssistantMessageComponent?.prototype, options, function (render, width, opts) {
    const message = field(this, "lastMessage") as { role?: string; content?: { type?: string }[]; stopReason?: string; errorMessage?: string } | undefined;
    const content = field(this, "contentContainer") as Container | undefined;
    const padding = field(this, "outputPad");
    if (!message || message.role !== "assistant" || !Array.isArray(message.content) || !content ||
      message.content.some(block => typeof field(block, "type") !== "string") ||
      (message.errorMessage !== undefined && typeof message.errorMessage !== "string") ||
      this.children?.length !== 1 || this.children[0] !== content || !Array.isArray(content.children) ||
      typeof padding !== "number" || !Number.isInteger(padding) || padding < 0 || !host.Spacer || !host.Text) return render.call(this, width);
    const hasTools = message.content.some(block => block.type === "toolCall");
    let original: string;
    let pill: NoticePill | undefined;
    if (message.stopReason === "length") {
      original = "Response was truncated before completion.";
      pill = { label: "truncated", detail: "The reply hit the length limit.", color: "warning", glyph: "noticeTruncated" };
    } else if (!hasTools && message.stopReason === "aborted") {
      original = message.errorMessage && message.errorMessage !== "Request was aborted" ? message.errorMessage : "Operation aborted";
    } else if (!hasTools && message.stopReason === "error") {
      const detail = message.errorMessage || "Unknown error";
      original = `Error: ${detail}`;
      pill = errorPill(detail);
    } else return render.call(this, width);
    const children = content.children;
    const notice = children.at(-1), spacer = children.at(-2);
    if (!(notice instanceof host.Text) || !(spacer instanceof host.Spacer) || field(spacer, "lines") !== 1 ||
      field(notice, "paddingX") !== padding || field(notice, "paddingY") !== 0 || field(notice, "customBgFn") !== undefined ||
      typeof field(notice, "text") !== "string" || stripTerminalSequences(field(notice, "text") as string) !== stripTerminalSequences(original)) return render.call(this, width);
    const current = opts.theme(), style = opts.iconStyle();
    const line = pill ? renderNoticePill(current, style, pill) : renderAbortNotice(current, original, style);
    children[children.length - 1] = new host.Text(line, padding, 0);
    try { return render.call(this, width); } finally { children[children.length - 1] = notice; }
  }));
  const padded = (component: unknown): component is Component => {
    const known = (host.Box && component instanceof host.Box) || (host.Text && component instanceof host.Text);
    return !!known && field(component, "paddingY") === 1 && typeof field(component, "paddingX") === "number";
  };
  const custom = host.CustomMessageComponent?.prototype;
  off.push(patch(custom, options, function (render, width) {
    const shell = field(this, "box");
    if (padded(shell) && this.children?.[1] === shell) bindHalfBox(shell, () => active(custom) && field(shell, "paddingY") === 1, glyph => options.theme().fg("dim", glyph));
    return render.call(this, width);
  }));
  // Older shims do not expose InteractiveMode, so keep their existing half-box.
  for (const prototype of [host.InteractiveMode ? undefined : host.CompactionSummaryMessageComponent?.prototype,
    host.BranchSummaryMessageComponent?.prototype, host.SkillInvocationMessageComponent?.prototype]) {
    off.push(patch(prototype, options, function (render, width) {
      if (host.Box && this instanceof host.Box && padded(this) &&
        bindHalfBox(this, () => active(prototype) && padded(this), glyph => options.theme().fg(prototype === host.CompactionSummaryMessageComponent?.prototype ? "accent" : "dim", glyph))) return this.render(width);
      return render.call(this, width);
    }));
  }
  const tool = host.ToolExecutionComponent?.prototype;
  off.push(patch(tool, options, function (render, width) {
    const name = field(this, "toolName");
    bindToolCardShell(this, padded, () => active(tool), {
      bar: glyph => options.theme().fg(toolCardBarColor(name, field(this, "args"), field(this, "result"), field(this, "isPartial")), glyph),
      titleGap: isShippedToolCard(name),
    });
    return render.call(this, width);
  }));
  // Pi's chat container owns the layout and its mouse hit map. Work on its
  // rendered children so hidden tools and self-rendered shells are handled in
  // the same way, without changing Pi's tool mouse handlers.
  const container = tool && Object.getPrototypeOf(tool) as Container | undefined;
  off.push(patch(container, options, function (render, width) {
    const rows = render.call(this, width);
    const Tool = host.ToolExecutionComponent;
    if (!Tool) return rows;
    const Assistant = host.AssistantMessageComponent;
    const User = host.UserMessageComponent;
    const isCard = (child: Component) => child instanceof Tool || !!(User && child instanceof User)
      || !!(host.CompactionSummaryMessageComponent && child instanceof host.CompactionSummaryMessageComponent)
      || !!(host.CustomMessageComponent && child instanceof host.CustomMessageComponent)
      || !!(host.BranchSummaryMessageComponent && child instanceof host.BranchSummaryMessageComponent)
      || !!(host.SkillInvocationMessageComponent && child instanceof host.SkillInvocationMessageComponent)
      || isSpiderMessageOrEntry(child);
    return joinToolCards(this, rows, width, isCard, isHalfEdge, {
      Spacer: host.Spacer,
      // Only reset sequences are stripped: colors, underlines and images draw.
      isBlank: Assistant ? (child, part) => child instanceof Assistant &&
        part.every(row => /^[ \t]*$/u.test(row.replace(/\x1b\[(?:(?:0|22|23|24|27|29|39|49)(?:;|(?=m)))*m/gu, ""))) : undefined,
    });
  }));
  // Older releases left these wrappers on Pi's prototype across /reload.
  // Disable their callbacks so rebuild and mouse dispatch fall through to Pi.
  const user = host.UserMessageComponent?.prototype as (Container & { [key: symbol]: { options?: unknown; mouse?: unknown } | undefined }) | undefined;
  const legacy = user?.[Symbol.for("spider.transcript.user-time")];
  if (legacy) { legacy.options = undefined; legacy.mouse = undefined; }
  const sentCache = new WeakMap<Container, { rows: readonly string[]; width: number; caret: string; output: string[] }>();
  const mouseKey = Symbol.for("spider.transcript.user-band-mouse");
  type UserMouse = NonNullable<Component["handleMouse"]>;
  type MouseSlot = { translate?: (self: Container, event: Parameters<UserMouse>[0]) => Parameters<UserMouse>[0] };
  const mouseUser = user as (Container & { [key: symbol]: MouseSlot | undefined }) | undefined;
  if (mouseUser && typeof mouseUser.handleMouse === "function") {
    if (!Object.hasOwn(mouseUser, mouseKey)) {
      const nativeMouse = mouseUser.handleMouse;
      const slot: MouseSlot = {};
      Object.defineProperty(mouseUser, mouseKey, { value: slot });
      mouseUser.handleMouse = function (event) {
        return nativeMouse.call(this, slot.translate?.(this as Container, event) ?? event);
      };
    }
    const slot = mouseUser[mouseKey]!;
    const translate: NonNullable<MouseSlot["translate"]> = (self, event) => {
      const cached = sentCache.get(self);
      return cached && cached.width === event.width && cached.output.length === event.height
        ? { ...event, x: event.x - 3, width: event.width - 3 } : event;
    };
    slot.translate = translate;
    off.push(() => { if (slot.translate === translate) slot.translate = undefined; });
  }
  off.push(patch(host.UserMessageComponent?.prototype, options, function (render, width, opts) {
    const markdown = this.children?.[0];
    const padding = field(markdown, "paddingX");
    const stock = () => { sentCache.delete(this); return render.call(this, width); };
    if (this.children?.length !== 1 || !host.Markdown || !(markdown instanceof host.Markdown)
      || field(markdown, "paddingY") !== 1 || typeof padding !== "number" || padding < 0) return stock();
    const outerWidth = width;
    if (!opts.inputBand || padding < 1) return stock();
    if (width < 2 * padding + 5) return stock().map(row => isImageRow(row) ? row : truncateToWidth(row, outerWidth, ""));
    const contentWidth = width - 3;
    // Pi's UserMessageComponent allocates an array for the OSC markers on every
    // render; the underlying Markdown returns a stable array until invalidated.
    const markdownRows = markdown.render(contentWidth);
    const caret = opts.theme().fg("accent", icon(opts.iconStyle(), "prompt"));
    const cached = sentCache.get(this);
    let output = cached?.rows === markdownRows && cached.width === width && cached.caret === caret ? cached.output : undefined;
    if (!output) {
      const rows = render.call(this, contentWidth);
      if (rows.length === 0) return rows;
      if (rows.length < 3 || !rows[0].startsWith(OSC_START) || !rows.at(-1)?.startsWith(OSC_END) || rows.some(isImageRow)) return stock();
      const top = rows[0].slice(OSC_START.length);
      const colors = edgeInk(top, contentWidth);
      if (!colors || rows.at(-1)?.slice(OSC_END.length) !== top) return stock();
      const bar = (glyph: string) => opts.theme().fg("accent", glyph);
      output = renderSentBand({ width, rows: rows.slice(1, -1), colors, bar, caret: ` ${caret}`, osc: true });
      sentCache.set(this, { rows: markdownRows, width, caret, output });
    }
    return output;
  }));
  return () => { for (const dispose of off) dispose(); };
}

function active(prototype: Container | undefined): boolean {
  return !!(prototype as (Container & { [PATCH]?: Slot }) | undefined)?.[PATCH]?.options;
}
