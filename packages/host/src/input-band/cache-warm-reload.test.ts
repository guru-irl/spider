import { CustomEditor, InteractiveMode, Theme, VERSION, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { installCacheWarmNotice } from "./cache-warm.js";
import { noticeMode } from "./__tests__/cache-warm-mode.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const warm = { type: "usage" as const, kind: "cache_warm", id: "one", parentId: null, timestamp: "2026-11-20T12:15:00Z",
  provider: "github-copilot", model: "gpt-5.3-codex", usage: { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10000,
    cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } } };

it("restores Pi's modern warming method once after reload", async () => {
  initTheme("dark", false);
  const Mode = noticeMode();
  const prototype = Mode.prototype as unknown as { addCacheWarmingUsage(entry: typeof warm): void };
  const native = prototype.addCacheWarmingUsage;
  const host = { CustomEditor, InteractiveMode: Mode, Spacer, Text };
  const first = installCacheWarmNotice(host, () => theme);
  try {
    first();
    expect(prototype.addCacheWarmingUsage).toBe(native);
    // Reloading the module is the behavior under test.
    vi.resetModules();
    const next = await import("./cache-warm.js");
    const second = next.installCacheWarmNotice(host, () => theme);
    try {
      first();
      const chat = new Container();
      const mode = Object.assign(Object.create(prototype), {
        chatContainer: chat, runtimeHost: { session: { settingsManager: {
          getNotices: () => ({ cacheWarming: true, cacheMisses: false, compactionCosts: false, reasoningDrops: false }),
        } } },
      });
      mode.addCacheWarmingUsage(warm); mode.addCacheWarmingUsage(warm);
      expect(stripTerminalSequences(chat.render(100).join("\n"))).toContain("Cache warmed ×2 · ~3.5 AIC");
      second(); second();
      expect(prototype.addCacheWarmingUsage).toBe(native);
      expect(stripTerminalSequences(chat.render(100).join("\n"))).toContain("Cache warmed: $0.200");
    } finally { second(); }
  } finally { first(); vi.resetModules(); }
});

it("uses the new warming renderer when other wrappers survive reload", async () => {
  initTheme("dark", false);
  class Mode extends InteractiveMode {}
  const prototype = Mode.prototype as unknown as { addCacheWarmingUsage(entry: typeof warm): void; addMessageToChat(message: unknown): void };
  const host = { CustomEditor, InteractiveMode: Mode, Spacer, Text };
  const first = installCacheWarmNotice(host, () => theme);
  const previousWarm = prototype.addCacheWarmingUsage, previousMessage = prototype.addMessageToChat;
  prototype.addCacheWarmingUsage = function (entry) { previousWarm.call(this, entry); };
  prototype.addMessageToChat = function (message) { previousMessage.call(this, message); };
  first();
  vi.resetModules();
  vi.doMock("../usage/aic-display.js", async load => ({ ...await load<typeof import("../usage/aic-display.js")>(), formatAic: () => "NEW" }));
  try {
    const next = await import("./cache-warm.js");
    const stop = next.installCacheWarmNotice(host, () => theme);
    try {
      const chat = new Container();
      const mode = Object.assign(Object.create(prototype), {
        chatContainer: chat, runtimeHost: { session: { settingsManager: VERSION === "1.6.0"
          ? { getShowCacheMissNotices: () => true }
          : { getNotices: () => ({ cacheWarming: true, cacheMisses: true, compactionCosts: true, reasoningDrops: true }) } } },
      });
      mode.addCacheWarmingUsage(warm);
      expect(stripTerminalSequences(chat.render(100).join("\n"))).toContain("Cache warmed · ~NEW AIC");
    } finally { stop(); }
  } finally { vi.doUnmock("../usage/aic-display.js"); vi.resetModules(); }
});
