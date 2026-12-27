import { stripTerminalSequences, type Component, type Container } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatAic } from "../usage/aic-display.js";
import { priceCall } from "../usage/price.js";
import type { UsageTokens } from "../usage/types.js";
import type { InputBandHost } from "./index.js";

type Entry = { type: "usage"; kind: "cache_warm"; provider: string; model: string; timestamp: string;
  usage: UsageTokens & { cost: { total: number } }; note?: string };
type Notice = { component: Component; total: { cost: number }; note?: string };
const PATCH = Symbol.for("spider.cache-warm.notice");
type Mode = { chatContainer: Container; settingsManager: { getShowCacheMissNotices?(): boolean; getNotices?(): { cacheWarming: boolean } };
  cacheWarmingNotice?: Notice; addCacheWarmingUsage(entry: Entry): void; addMessageToChat(message: { role: string }, options?: unknown): void; [PATCH]?: Slot };
type Slot = {
  nativeWarm: Mode["addCacheWarmingUsage"]; nativeMessage: Mode["addMessageToChat"];
  wrappedWarm: Mode["addCacheWarmingUsage"]; wrappedMessage: Mode["addMessageToChat"];
  warmAttached: boolean; messageAttached: boolean; modernNotices: boolean;
  current?: { warm: Mode["addCacheWarmingUsage"]; message: Mode["addMessageToChat"] };
};
type Group = { spacer: Component; component: Component; count: number; aic: number | undefined; notes: string[] };
type Detached = { spacer: Component; component: Component; next: Component | undefined };
type View = { container: Container; children: Component[]; group?: Group; detached: Detached[] };

// Pi has no public notice renderer. Guard the exact native behavior we depend on,
// then verify the actual spacer and label before changing any transcript rows.
export function installCacheWarmNotice(host: InputBandHost, theme: () => Theme): () => void {
  const mode = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  const { Spacer, Text } = host;
  if (!mode || !Spacer || !Text || typeof mode.addCacheWarmingUsage !== "function" || typeof mode.addMessageToChat !== "function") return () => {};
  let slot = Object.hasOwn(mode, PATCH) ? mode[PATCH] : undefined;
  if (!slot) {
    const nativeWarm = mode.addCacheWarmingUsage;
    const nativeMessage = mode.addMessageToChat;
    const source = Function.prototype.toString.call(nativeWarm);
    const modernNotices = source.includes("if (!this.settingsManager.getNotices().cacheWarming)");
    if (!(modernNotices || source.includes("if (!this.settingsManager.getShowCacheMissNotices())")) ||
      !["this.cacheWarmingNotice", "this.chatContainer.children.at(-1)",
      "formatCacheWarmingUsage", "new Spacer(1)", "this.chatContainer.addChild"].every(part => source.includes(part)) ||
      !Function.prototype.toString.call(nativeMessage).includes("UserMessageComponent")) return () => {};
    const next: Slot = {
      nativeWarm, nativeMessage, warmAttached: false, messageAttached: false, modernNotices,
      wrappedWarm: function (this: Mode, entry) {
        return (next.current?.warm ?? next.nativeWarm).call(this, entry);
      },
      wrappedMessage: function (this: Mode, message, options) {
        return (next.current?.message ?? next.nativeMessage).call(this, message, options);
      },
    };
    Object.defineProperty(mode, PATCH, { value: next, configurable: true });
    slot = next;
  }
  const installed = slot;
  if (!installed.warmAttached) {
    installed.nativeWarm = mode.addCacheWarmingUsage;
    mode.addCacheWarmingUsage = installed.wrappedWarm;
    installed.warmAttached = true;
  }
  if (!installed.messageAttached) {
    installed.nativeMessage = mode.addMessageToChat;
    mode.addMessageToChat = installed.wrappedMessage;
    installed.messageAttached = true;
  }
  const nativeWarm: Mode["addCacheWarmingUsage"] = function (this: Mode, entry) { return installed.nativeWarm.call(this, entry); };
  const nativeMessage: Mode["addMessageToChat"] = function (this: Mode, message, options) { return installed.nativeMessage.call(this, message, options); };
  let active = true;
  const views = new Map<Mode, View>();
  const originals = new WeakMap<Component, Component["render"]>();
  const wrapWarm: Mode["addCacheWarmingUsage"] = function (this: Mode, entry) {
    const container = this.chatContainer;
    const before = container?.children.length;
    nativeWarm.call(this, entry);
    if (!active || !container || !Array.isArray(container.children) || before === undefined ||
        !(installed.modernNotices ? this.settingsManager.getNotices!().cacheWarming : this.settingsManager.getShowCacheMissNotices!()) ||
        entry.type !== "usage" || entry.kind !== "cache_warm") return;

    const native = this.cacheWarmingNotice;
    const label = native?.component;
    const last = container.children.length - 1;
    const spacer = container.children[last - 1];
    if (!label || container.children[last] !== label || !(label instanceof Text) || !(spacer instanceof Spacer) ||
        (spacer as unknown as { lines: number }).lines !== 1 ||
        (container.children.length !== before && container.children.length !== before + 2)) return;
    const original = originals.get(label) ?? label.render;
    if (!/^Cache warmed(?: \([^\n]*\))?: \$[\d.]+$/u.test(stripTerminalSequences(original.call(label, 200).join("")).trim())) return;

    let view = views.get(this);
    if (!view || view.container !== container || view.children !== container.children) {
      view = { container, children: container.children, detached: [] };
      views.set(this, view);
    }
    let group = view.group;
    const oldIndex = group ? container.children.indexOf(group.component) : -1;
    if (group && (oldIndex < 1 || container.children[oldIndex - 1] !== group.spacer)) group = undefined;
    if (group && group.component !== label) {
      view.detached.push({ spacer: group.spacer, component: group.component, next: container.children[oldIndex + 1] });
      container.children.splice(oldIndex - 1, 2);
    }
    const priced = priceCall({ provider: entry.provider, id: entry.model }, entry.usage, Date.parse(entry.timestamp));
    const amount = priced.status === "priced" ? priced.aic : undefined;
    const notes = group?.notes ?? [];
    if (entry.note && !notes.includes(entry.note)) notes.push(entry.note);
    const next: Group = { spacer, component: label, count: (group?.count ?? 0) + 1,
      aic: group ? group.aic === undefined || amount === undefined ? undefined : group.aic + amount : amount, notes };
    view.group = next;
    if (!originals.has(label)) originals.set(label, original);
    label.render = width => {
      if (!active) return original.call(label, width);
      const count = next.count > 1 ? ` ×${next.count}` : "";
      const cost = next.aic === undefined ? "" : ` · ~${formatAic(next.aic)} AIC`;
      const note = next.notes.length ? ` (${next.notes.join("; ")})` : "";
      return new Text(theme().fg("dim", `Cache warmed${count}${cost}${note}`), 1, 0).render(width);
    };
  };
  const wrapMessage: Mode["addMessageToChat"] = function (this: Mode, message, options) {
    // Both live messages and session replay pass here, including skill prompts.
    if (message.role === "user") {
      const view = views.get(this);
      if (view?.group && this.cacheWarmingNotice?.component === view.group.component) this.cacheWarmingNotice = undefined;
      if (view) view.group = undefined;
    }
    return nativeMessage.call(this, message, options);
  };
  const current = { warm: wrapWarm, message: wrapMessage };
  installed.current = current;
  return () => {
    if (!active) return;
    active = false;
    if (installed.current === current) {
      installed.current = undefined;
      if (mode.addCacheWarmingUsage === installed.wrappedWarm) {
        mode.addCacheWarmingUsage = installed.nativeWarm;
        installed.warmAttached = false;
      }
      if (mode.addMessageToChat === installed.wrappedMessage) {
        mode.addMessageToChat = installed.nativeMessage;
        installed.messageAttached = false;
      }
      if (!installed.warmAttached && !installed.messageAttached) delete mode[PATCH];
    }
    // Restore the original stock rows in their original positions when possible.
    for (const { container, children, detached } of views.values()) {
      if (container.children !== children) continue;
      for (const row of detached.toReversed()) {
        const index = row.next ? container.children.indexOf(row.next) : -1;
        container.children.splice(index < 0 ? container.children.length : index, 0, row.spacer, row.component);
      }
    }
    views.clear();
  };
}
