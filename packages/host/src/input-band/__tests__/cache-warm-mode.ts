import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { Container, Spacer as PiSpacer, Text } from "@earendil-works/pi-tui";

const Spacer = PiSpacer;

// Pi's native method uses a themed Text whose contents are rebuilt on render.
class ThemedText extends Text {
  constructor(private readonly build: () => string, x: number, y: number) { super("", x, y); }
  override render(width: number) { this.setText(this.build()); return super.render(width); }
}
const theme = { fg: (_role: string, text: string) => text };
const formatCacheWarmingUsage = (cost: number, note?: string) =>
  `Cache warmed${note ? ` (${note})` : ""}: $${cost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")}`;
type Entry = { note?: string; usage: { cost: { total: number } } };
type Mode = { settingsManager: { getNotices(): { cacheWarming: boolean } }; chatContainer: Container;
  cacheWarmingNotice?: { component: ThemedText; total: { cost: number }; note?: string } };

// Pi's native warming body with the modern notice getter.
function addCacheWarmingUsage(this: Mode, entry: Entry) {
  if (!this.settingsManager.getNotices().cacheWarming) return;
  const previous = this.cacheWarmingNotice;
  if (previous && this.chatContainer.children.at(-1) === previous.component && previous.note === entry.note) {
    previous.total.cost += entry.usage.cost.total;
    previous.component.invalidate();
    return;
  }
  const total = { cost: entry.usage.cost.total };
  const component = new ThemedText(() => theme.fg("dim", formatCacheWarmingUsage(total.cost, entry.note)), 1, 0);
  this.cacheWarmingNotice = { component, total, note: entry.note };
  this.chatContainer.addChild(new Spacer(1));
  this.chatContainer.addChild(component);
}

// `pi` runs a minified bundle, so the same method also exists without the space after `if`.
export function noticeMode(getter = "getNotices().cacheWarming", minified = false): typeof InteractiveMode {
  class NoticeMode extends InteractiveMode {}
  const source = String(addCacheWarmingUsage).replace("getNotices().cacheWarming", getter);
  const native = new Function("Spacer", "ThemedText", "theme", "formatCacheWarmingUsage",
    `return (${minified ? source.replaceAll("if (", "if(") : source})`)(Spacer, ThemedText, theme, formatCacheWarmingUsage);
  Object.defineProperty(NoticeMode.prototype, "addCacheWarmingUsage", { value: native, writable: true, configurable: true });
  return NoticeMode;
}
