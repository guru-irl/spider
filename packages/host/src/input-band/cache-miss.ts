import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, type Container } from "@earendil-works/pi-tui";
import { icon, type IconStyle } from "@spider/ui";
import { formatAic } from "../usage/aic-display.js";
import { priceCall } from "../usage/price.js";
import type { ModelRef } from "../usage/types.js";
import type { InputBandHost } from "./index.js";

const PATCH = Symbol.for("spider.cache-miss.notice");
type Miss = { missedTokens: number };
type Binding = { active: boolean; run: (mode: Mode, miss: Miss, native: () => void) => void };
type Slot = { native: Mode["addCacheMissNotice"]; wrapped: Mode["addCacheMissNotice"]; current?: Binding };
type Mode = { chatContainer: Container; addCacheMissNotice(miss: Miss): void; [PATCH]?: Slot };
type Options = { theme(): Theme; iconStyle(): IconStyle; model(): ModelRef | undefined };
const STOCK_NOTICE = /^Cache miss(?: after (model switch|\d+m idle))?: (\S+ tokens re-billed)(?: \((~\$\d+\.\d{2})\))?$/u;

function missCost(model: ModelRef | undefined, tokens: number, dollars: string | undefined): string | undefined {
  if (!model?.provider) return;
  if (model.provider !== "github-copilot") return dollars;
  // Estimate the extra charge over a cache hit, not the total input charge.
  // Both calls have the same prompt length so priceCall applies the same tier.
  const at = Date.now();
  const uncached = priceCall(model, { input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 }, at);
  const cached = priceCall(model, { input: 0, cacheRead: tokens, cacheWrite: 0, output: 0 }, at);
  if (uncached.status === "priced" && cached.status === "priced") {
    return `~${formatAic(Math.max(0, uncached.aic - cached.aic))} AIC`;
  }
}

export function installCacheMissNotice(host: InputBandHost, options: Options): () => void {
  const mode = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  const { Spacer, Text } = host;
  if (!mode || !Spacer || !Text || typeof mode.addCacheMissNotice !== "function" ||
      !Object.getOwnPropertyDescriptor(mode, "addCacheMissNotice")?.writable) return () => {};
  let slot = Object.hasOwn(mode, PATCH) ? mode[PATCH] : undefined;
  if (!slot) {
    const native = mode.addCacheMissNotice;
    const source = Function.prototype.toString.call(native);
    if (!["formatTokens(miss.missedTokens)", "tokens re-billed", "this.chatContainer.addChild(new Spacer(1))",
      "this.chatContainer.addChild(new ThemedText", 'theme.fg("warning"'].every(part => source.includes(part))) return () => {};
    const next: Slot = { native, wrapped: function (this: Mode, miss) {
      const current = next.current;
      if (current) current.run(this, miss, () => native.call(this, miss));
      else native.call(this, miss);
    } };
    Object.defineProperty(mode, PATCH, { value: next, configurable: true });
    mode.addCacheMissNotice = next.wrapped;
    slot = next;
  }
  const current: Binding = { active: true, run: (instance, miss, native) => {
    const children = instance.chatContainer?.children;
    const before = children?.length;
    // Pi owns the emission threshold, idle threshold, and token formatting.
    native();
    if (!current.active || !children || before === undefined || instance.chatContainer.children !== children || children.length !== before + 2) return;
    const [spacer, notice] = [children[before], children[before + 1]];
    if (!(spacer instanceof Spacer) || spacer.render(1).length !== 1 || !(notice instanceof Text)) return;
    const nativeRender = notice.render;
    const nativeRows = nativeRender.call(notice, 200);
    if (nativeRows.length !== 1) return;
    const parsed = STOCK_NOTICE.exec(stripTerminalSequences(nativeRows[0]!).trim());
    if (!parsed) return;
    const [, reason, tokens, dollars] = parsed;
    const cost = missCost(options.model(), miss.missedTokens, dollars);
    const details = [reason, tokens, cost].filter(Boolean).join(" · ");
    const styled = new Text("", 1, 0);
    notice.render = width => {
      if (!current.active) return nativeRender.call(notice, width);
      if (width < 1) return [];
      const theme = options.theme();
      const title = theme.fg("warning", `${icon(options.iconStyle(), "cacheMiss")} Cache miss`);
      styled.setText(truncateToWidth(title + theme.fg("dim", ` · ${details}`), width > 2 ? width - 2 : width));
      return styled.render(width);
    };
  } };
  slot.current = current;
  const installed = slot;
  return () => {
    current.active = false;
    if (installed.current !== current) return;
    installed.current = undefined;
    if (mode.addCacheMissNotice === installed.wrapped) {
      mode.addCacheMissNotice = installed.native;
      delete mode[PATCH];
    }
  };
}
