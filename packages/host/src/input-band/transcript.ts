import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { BAND_GLYPHS, bindHalfBox, bindToolCardShell, edgeInk, halfEdge, icon, isHalfEdge, isImageRow, joinToolCards, stripRow, type IconStyle } from "@spider/ui";
import { foregroundTimedOut, isKnownFailureOutcome } from "@spider/context";
import type { InputBandHost } from "./index.js";
import { renderHighlightPill } from "../render-result.js";
import { isSpiderMessageOrEntry } from "./card-identity.js";

const PATCH = Symbol.for("spider.transcript.render");
const OSC_START = "\x1b]133;A\x07";
const OSC_END = "\x1b]133;B\x07\x1b]133;C\x07";
type Container = Component & { children: Component[] };
type Options = { inputBand: boolean; theme: () => Theme; iconStyle: () => IconStyle };
type Decorator = (this: Container, render: Component["render"], width: number, options: Options) => string[];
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

function toolBar(component: unknown): "dim" | "success" | "error" {
  const name = field(component, "toolName");
  const args = field(component, "args");
  const action = field(args, "action");
  if (name !== "bash" && (name !== "spider" || !["exec", "exec_file", "batch", "run"].includes(String(action)))) return "dim";
  const result = field(component, "result");
  const details = field(result, "details");
  if (field(component, "isPartial") === true) return "dim";
  if (name === "spider" && action === "run") {
    const listed = field(details, "runs");
    const single = field(details, "run");
    const runs = Array.isArray(listed) ? listed : single ? [single] : [];
    const statuses = runs.map(run => field(run, "status"));
    if (statuses.some(status => status === "failed" || status === "error")) return "error";
    if (statuses.some(status => status === "cancelled" || status === "killed")) return "dim";
    if (field(result, "isError") === true) return "error";
    const tasks = field(args, "tasks");
    const requested = [tasks, field(args, "chain"), field(args, "pipeline")].find(Array.isArray) as unknown[] | undefined;
    const count = requested === tasks ? requested?.reduce<number>((total, task) => {
      const n = field(task, "count");
      return total + (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 1);
    }, 0) : requested?.length;
    return runs.length > 0 && (count === undefined || runs.length >= count) && statuses.every(status => status === "done") ? "success" : "dim";
  }
  if (field(result, "isError") === true) return "error";
  if (name === "bash") return result ? "success" : "dim";
  const entries = action === "batch" ? (Array.isArray(details) ? details : []) : [details];
  const failed = entries.some(entry => {
    const exit = field(entry, "exitCode");
    const outcome = field(entry, "outcome");
    return (typeof exit === "number" && exit !== 0) || isKnownFailureOutcome(typeof outcome === "string" ? outcome : undefined)
      || foregroundTimedOut({ timedOut: field(entry, "timedOut") === true, backgrounded: field(entry, "backgrounded") === true, outcome: typeof outcome === "string" ? outcome : undefined });
  });
  if (failed) return "error";
  const commands = field(args, "commands");
  const complete = action !== "batch" || !Array.isArray(commands) || entries.length >= commands.length;
  return complete && entries.length > 0 && entries.every(entry => field(entry, "exitCode") === 0) ? "success" : "dim";
}

export function installTranscriptBands(host: InputBandHost, options: Options): () => void {
  const off: Array<() => void> = [];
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
    let original: string, label: string, detail: string, color: "dim" | "error" | "warning", glyph: "noticeStopped" | "noticeError" | "noticeTruncated";
    let dimDetail = false;
    if (message.stopReason === "length") {
      original = "Response was truncated before completion.";
      label = "truncated"; detail = "The reply hit the length limit."; color = "warning"; glyph = "noticeTruncated";
    } else if (!hasTools && message.stopReason === "aborted") {
      const custom = message.errorMessage && message.errorMessage !== "Request was aborted" ? message.errorMessage : undefined;
      original = custom ?? "Operation aborted";
      label = "stopped"; detail = custom ?? "by you"; color = "dim"; glyph = "noticeStopped"; dimDetail = !custom;
    } else if (!hasTools && message.stopReason === "error") {
      detail = message.errorMessage || "Unknown error";
      original = `Error: ${detail}`; label = "error"; color = "error"; glyph = "noticeError";
    } else return render.call(this, width);
    const children = content.children;
    const notice = children.at(-1), spacer = children.at(-2);
    if (!(notice instanceof host.Text) || !(spacer instanceof host.Spacer) || field(spacer, "lines") !== 1 ||
      field(notice, "paddingX") !== padding || field(notice, "paddingY") !== 0 || field(notice, "customBgFn") !== undefined ||
      typeof field(notice, "text") !== "string" || stripTerminalSequences(field(notice, "text") as string) !== stripTerminalSequences(original)) return render.call(this, width);
    const current = opts.theme(), style = opts.iconStyle();
    const title = style === "nerd" ? `${icon(style, glyph)} ${label}` : label;
    const line = renderHighlightPill(current, color, title) + " " + current.fg(dimDetail ? "dim" : "text", detail);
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
    bindToolCardShell(this, padded, () => active(tool), glyph => options.theme().fg(toolBar(this), glyph));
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
    const isCard = (child: Component) =>
      !!(host.CompactionSummaryMessageComponent && child instanceof host.CompactionSummaryMessageComponent) || isSpiderMessageOrEntry(child);
    const edge = (row: string, side: "top" | "bottom", cols: number) => isHalfEdge(row, side, cols) ||
      stripTerminalSequences(row) === (side === "top" ? BAND_GLYPHS.barTop : BAND_GLYPHS.barBottom) + BAND_GLYPHS[side].repeat(cols - 1);
    return joinToolCards(this, rows, width, child => child instanceof Tool, edge, {
      Spacer: host.Spacer,
      isCard,
      isUser: User ? child => child instanceof User : undefined,
      isGapCard: child => !!(host.CustomMessageComponent && child instanceof host.CustomMessageComponent)
        || !!(host.BranchSummaryMessageComponent && child instanceof host.BranchSummaryMessageComponent)
        || !!(host.SkillInvocationMessageComponent && child instanceof host.SkillInvocationMessageComponent),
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
  const sentCache = new WeakMap<Container, { rows: string[]; width: number; caret: string; output: string[] }>();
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
    const inner = width - 3;
    const contentWidth = inner;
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
      const text = rows.slice(1, -1);
      const first = text.findIndex(row => stripTerminalSequences(row).trim() !== "");
      const bar = (glyph: string) => opts.theme().fg("accent", glyph);
      output = [OSC_START + bar(BAND_GLYPHS.barTopRight) + halfEdge(colors.ink, width - 1, "top"),
        ...text.map((row, i) => bar(BAND_GLYPHS.barRight) + stripRow(row, colors.bg, inner, i === first ? ` ${caret}` : "  ")),
        OSC_END + bar(BAND_GLYPHS.barBottomRight) + halfEdge(colors.ink, width - 1, "bottom")];
      sentCache.set(this, { rows: markdownRows, width, caret, output });
    }
    return output;
  }));
  return () => { for (const dispose of off) dispose(); };
}

function active(prototype: Container | undefined): boolean {
  return !!(prototype as (Container & { [PATCH]?: Slot }) | undefined)?.[PATCH]?.options;
}
