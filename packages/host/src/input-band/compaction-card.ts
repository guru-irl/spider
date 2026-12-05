import { estimateTokens, type Theme } from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type Container, type MarkdownOptions, type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { ACTIVITY_FRAMES, bindHalfBox, cardDetailIndent, cardMarker, type IconStyle } from "@spider/ui";
import { renderHighlightPill } from "./card-title.js";
import { formatAic } from "../usage/aic-display.js";
import { priceCall, summaryModelRef } from "../usage/price.js";
import type { UsageTokens } from "../usage/types.js";
import { renderCompactionBars, type CompactionBill } from "./compaction-metrics.js";
import type { InputBandHost } from "./index.js";
import type { HistoryRead } from "../session-history.js";

type CardConstructor = NonNullable<InputBandHost["CompactionSummaryMessageComponent"]>;
type Card = InstanceType<CardConstructor>;
type Message = ConstructorParameters<CardConstructor>[0];
type CardDetails = {
  entryId?: string;
  model?: string;
  billing: () => HistoryRead<{ model: unknown; timestamp: string } | undefined>;
};
type Options = {
  theme: () => Theme;
  iconStyle: () => IconStyle;
  describe: (id: string | undefined, message: Message) => CardDetails;
  open?: (id: string | undefined, message: Message, bill: CompactionBill | undefined) => void;
};
type Receipt = { before: number; summary: number; expanded: boolean; model?: string; key?: string; bill?: CompactionBill };
const OPEN_LABEL = "open ↗";
const OPEN_WIDTH = visibleWidth(OPEN_LABEL);
const PATCH = Symbol.for("spider.transcript.compaction-card");
type Surface = Pick<Container, "children">;
type Mode = { chatContainer?: Surface; addCompactionCostNotice: (notice: unknown) => void };
type Layout = { owner: Options; container: Surface; stock: Component[]; styled: Component[] };
type State = { layout?: Layout; key?: string; bill?: CompactionBill; usage?: unknown };
type Slot = {
  options?: Options; installed?: true; active?: { options: Options }; states?: WeakMap<Card, State>;
  render?: (card: Card, width: number, native: () => ReturnType<Card["render"]>) => ReturnType<Card["render"]>;
  notice?: (mode: Mode, notice: unknown, native: () => void) => void;
};

function fields(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function moon(style: IconStyle): string {
  return ACTIVITY_FRAMES[style].working[style === "nerd" ? 3 : 0];
}

function renderReceipt({ before, summary, model, key, expanded, bill }: Receipt, width: number, theme: Theme, style: IconStyle, canOpen: boolean) {
  const mark = moon(style);
  const indent = cardDetailIndent().slice(1);
  const dim = (text: string) => theme.fg("dim", text);
  const title = renderHighlightPill(theme, "accent", `${cardMarker(mark).slice(1)}compaction`, "solid", "customMessageBg", "");
  const hint = key ? `${key} ${expanded ? "collapse" : "expand"}` : "";
  const name = model ? ` ${dim(model)}` : "";
  const openX = width - OPEN_WIDTH;
  // Preserve the model and key hint when they fit. On narrow cards the action
  // keeps its own row rather than turning a clipped word into a hit target.
  const openY = !canOpen || openX < 0 ? undefined : openX >= visibleWidth(title) + 2 ? 0 : 1;
  const titleWidth = openY === 0 ? openX - 2 : width;
  const left = truncateToWidth(title + name, titleWidth, "…");
  const gap = titleWidth - visibleWidth(left) - visibleWidth(hint);
  const header = hint && gap >= 2 ? left + " ".repeat(gap) + dim(hint) : left;
  const action = theme.fg("accent", OPEN_LABEL);
  const rows = [openY === 0 ? header + " ".repeat(openX - visibleWidth(header)) + action : header];
  if (openY === 1) rows.push(" ".repeat(openX) + action);
  rows.push(...renderCompactionBars(before, summary, width - indent.length, theme).map(row => indent + row));
  if (bill) {
    const tokens = `${bill.tokens} tokens billed`;
    const line = indent + dim(tokens + (bill.cost ? ` · ${bill.cost}` : ""));
    if (bill.cost && visibleWidth(line) > width) rows.push(indent + dim(tokens), indent + dim(bill.cost));
    else rows.push(line);
  }
  return { rows: rows.map(row => truncateToWidth(row, width)), openY, openX };
}

function restore(layout: Layout | undefined): void {
  if (layout && layout.container.children === layout.styled) layout.container.children = layout.stock;
}

// Keep Pi's Box and MouseRegion. Only exchange the region's content, so Pi still
// handles click dispatch, global expansion, output padding, and invalidation.
export function installCompactionCard(host: InputBandHost, options: Options): () => void {
  const { CompactionSummaryMessageComponent: SummaryCard, Box, Markdown, Spacer, Text } = host;
  const mode = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  if (!SummaryCard || !mode || typeof mode.addCompactionCostNotice !== "function" || !Box || !Markdown || !Spacer || !Text) return () => {};
  const prototype = SummaryCard.prototype as Card & { [PATCH]?: Slot };
  if (!Object.hasOwn(prototype, PATCH)) Object.defineProperty(prototype, PATCH, { value: {} });
  const slot = prototype[PATCH]!;
  const states = slot.states ??= new WeakMap<Card, State>();
  if (!slot.installed) {
    const nativeRender = prototype.render;
    const nativeNotice = mode.addCompactionCostNotice;
    // Older wrappers read options from this slot; leave them inactive.
    slot.options = undefined;
    prototype.render = function (width) {
      return slot.render ? slot.render(this, width, () => nativeRender.call(this, width)) : nativeRender.call(this, width);
    };
    mode.addCompactionCostNotice = function (notice) {
      if (slot.notice) slot.notice(this, notice, () => nativeNotice.call(this, notice));
      else nativeNotice.call(this, notice);
    };
    slot.installed = true;
  }
  const prepare = (card: Card, container: Surface, state: State, opts: Options): Layout | undefined => {
    const box = fields(card);
    const message = fields(box?.message);
    const [label, blank, body] = container.children;
    if (!(card instanceof Box) || box?.paddingY !== 1 || typeof box.paddingX !== "number" || typeof box.expanded !== "boolean" ||
        message?.role !== "compactionSummary" || typeof message.summary !== "string" ||
        typeof message.tokensBefore !== "number" || !Number.isFinite(message.tokensBefore) || message.tokensBefore < 0 ||
        container.children.length !== 3 || !(label instanceof Text) || !(blank instanceof Spacer) || fields(blank)?.lines !== 1 ||
        stripTerminalSequences(label.render(32).join("")).trim() !== "[compaction]") return undefined;

    const { expanded } = box;
    const current = box.message as Message;
    let markdown: Component | undefined;
    if (expanded) {
      if (!(body instanceof Markdown)) return undefined;
      const native = fields(body) as { theme?: MarkdownTheme; options?: MarkdownOptions } | undefined;
      const transform = native?.options?.transform;
      if (!native?.theme || typeof transform !== "function") return undefined;
      const prefix = `**Compacted from ${current.tokensBefore.toLocaleString()} tokens**\n\n`;
      const indent = cardDetailIndent().length - 1;
      // Pi's transform runs extensions on the source, then adds a stock
      // heading. Remove just that heading, since the receipt has it.
      markdown = new Markdown(current.summary, indent, 0, native.theme, { color: text => opts.theme().fg("customMessageText", text) }, {
        ...native.options,
        transform: (source, cols) => {
          const text = transform(source, cols);
          return text.startsWith(prefix) ? text.slice(prefix.length) : text;
        },
      });
    } else {
      if (!(body instanceof Text)) return undefined;
      state.key = /\(([^()]*) to expand\)$/u.exec(stripTerminalSequences(body.render(240).join("")).trim())?.[1];
    }
    const id = typeof box.messageId === "string" ? box.messageId : undefined;
    const details = opts.describe(id, current);
    const receipt = { before: current.tokensBefore, summary: estimateTokens(current), expanded, key: state.key, model: details.model };
    const open = opts.open;
    let target: { x: number; y: number; width: number } | undefined;
    const header: Component = {
      render(cols) {
        let bill = state.bill;
        const billing = details.billing();
        if (bill && billing.kind === "unknown") bill = { tokens: bill.tokens };
        if (bill && billing.kind === "known" && billing.value) {
          const { model: ref, timestamp } = billing.value;
          const model = summaryModelRef(ref);
          // Copilot uses AIC, never Pi's dollar estimate.
          if (model?.provider === "github-copilot") {
            const price = fields(state.usage) ? priceCall(model, state.usage as UsageTokens, Date.parse(timestamp)) : undefined;
            bill = price?.status === "priced" ? { ...bill, cost: `~${formatAic(price.aic)} AIC` } : { tokens: bill.tokens };
          }
        }
        const { rows, openX, openY } = renderReceipt({ ...receipt, bill }, cols, opts.theme(), opts.iconStyle(), !!open);
        target = openY === undefined ? undefined : { x: openX, y: openY, width: cols };
        return rows;
      },
      handleMouse(event) {
        if (!open || !target || event.type !== "click" || event.button !== "left" || event.width !== target.width ||
            event.y !== target.y || event.x < target.x || event.x >= target.x + OPEN_WIDTH) return undefined;
        open(details.entryId ?? id, current, state.bill);
        return { handled: true };
      },
      invalidate() { target = undefined; },
    };
    return { owner: opts, container, stock: container.children, styled: markdown ? [header, blank, markdown] : [header] };
  };

  slot.render = (card, width, nativeRender) => {
    const opts = slot.active?.options;
    const state = states.get(card) ?? {};
    const region = card.children?.length === 1 ? fields(card.children[0]) : undefined;
    const child = typeof region?.onMouse === "function" ? fields(region.child) : undefined;
    const container = Array.isArray(child?.children) && typeof child?.render === "function" ? child as unknown as Surface : undefined;
    if (!opts || !container || state.layout?.container !== container || state.layout.owner !== opts ||
        (container.children !== state.layout.styled && container.children !== state.layout.stock)) {
      restore(state.layout);
      state.layout = undefined;
    }
    if (opts && container && !state.layout) state.layout = prepare(card, container, state, opts);
    if (state.layout) {
      states.set(card, state);
      state.layout.container.children = state.layout.styled;
      if (bindHalfBox(card, () => !!slot.active && states.get(card)?.layout?.owner === slot.active.options, glyph => opts!.theme().fg("accent", glyph), false, true)) return card.render(width);
    }
    return nativeRender();
  };

  slot.notice = (currentMode, notice, nativeNotice) => {
    const children = currentMode.chatContainer?.children;
    const tail = children?.length;
    const card = children?.at(-1);
    nativeNotice();
    // Let Pi decide if a notice exists, and use its formatted billing numbers.
    // Keep both native components so an unrecognized card never hides a bill.
    const candidate = fields(notice);
    if (!slot.active || candidate?.type !== "compaction_cost" || candidate.kind !== "compaction" || !(card instanceof SummaryCard) ||
        !children || tail === undefined || children !== currentMode.chatContainer?.children || children.length !== tail + 2) return;
    const [spacer, label] = children.slice(tail);
    if (!(spacer instanceof Spacer) || fields(spacer)?.lines !== 1 || !(label instanceof Text)) return;
    const match = /^(?:Compaction: )([\d.,]+[kM]?) tokens billed(?: \((~\$[\d.]+)\))?$/u
      .exec(stripTerminalSequences(label.render(120).join("")).trim());
    if (!match) return;
    const state = states.get(card) ?? {};
    state.bill = { tokens: match[1], cost: match[2] };
    state.usage = candidate.usage;
    states.set(card, state);
    for (const component of [spacer, label]) {
      const render = component.render;
      component.render = width => slot.active && state.layout?.owner === slot.active.options ? [] : render.call(component, width);
    }
  };
  const active = { options: { ...options } };
  slot.active = active;
  return () => { if (slot.active === active) slot.active = undefined; };
}
