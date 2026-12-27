import { CustomEditor, InteractiveMode, Theme, UserMessageComponent, getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it } from "vitest";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };
import { registerInputBand } from "./index.js";
import { noticeMode } from "./__tests__/cache-warm-mode.js";

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");
const host = { CustomEditor, InteractiveMode, UserMessageComponent, Spacer, Text };
const usage = { input: 10000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10000,
  cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } };
const warm = (id: string, model = "gpt-5.3-codex", note?: string) => ({
  type: "usage" as const, kind: "cache_warm", id, parentId: null, timestamp: "2026-11-20T12:15:00Z",
  provider: "github-copilot", model, usage, ...(note ? { note } : {}),
});
const user = { role: "user" as const, content: [{ type: "text" as const, text: "Next prompt" }], timestamp: 0 };
const assistant = { role: "assistant" as const, content: [{ type: "text" as const, text: "Assistant reply" }],
  api: "openai-completions" as const, provider: "test", model: "test", usage, stopReason: "stop" as const, timestamp: 0 };
const custom = { role: "custom" as const, customType: "test.notice", content: "Subagent finished", display: true, timestamp: 0 };
type Entry = ReturnType<typeof warm>;
type Mode = { addCacheWarmingUsage(entry: Entry): void; addMessageToChat(message: typeof user): void;
  renderSessionEntries(entries: unknown[]): void };
let stop: (() => void) | undefined;
beforeEach(() => initTheme("dark", false));
afterEach(() => { stop?.(); stop = undefined; });

function activate(Interactive = InteractiveMode) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  registerInputBand({ on: (event: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(event, fn) } as never,
    { ...host, InteractiveMode: Interactive }, () => ({ "ui.inputBand": false }));
  const ctx = { cwd: "/project", mode: "tui", hasUI: true, ui: { theme }, sessionManager: {} };
  handlers.get("session_start")?.({ reason: "startup" }, ctx);
  stop = () => handlers.get("session_shutdown")?.({ reason: "reload" }, ctx);
}
function transcript(show = true, Interactive = InteractiveMode) {
  const chat = new Container();
  const mode = Object.assign(Object.create(Interactive.prototype) as Mode, {
    runtimeHost: { session: { settingsManager: { getShowCacheMissNotices: () => show },
      sessionManager: { getEntries: () => [] }, modelRuntime: {},
      extensionRunner: { getMessageRenderer: () => () => new Text("Subagent finished", 0, 0) } } },
    chatContainer: chat, pendingTools: new Map(), ui: { requestRender() {} }, outputPad: 1,
    getMarkdownThemeWithSettings: getMarkdownTheme, getMarkdownTransformers: () => [],
  });
  return { chat, mode };
}
function modernTranscript(Interactive: typeof InteractiveMode, settings: { getNotices(): { cacheWarming: boolean; cacheMisses: boolean;
  compactionCosts: boolean; reasoningDrops: boolean; cacheWarmingExtra?: boolean };
  getShowCacheMissNotices(): boolean; getShowCacheMissNoticesExtra?(): boolean }) {
  const chat = new Container();
  const mode = Object.assign(Object.create(Interactive.prototype) as Mode, {
    runtimeHost: { session: { settingsManager: settings } }, chatContainer: chat,
  });
  return { chat, mode };
}
const rows = (chat: Container) => chat.render(100).map(row => stripTerminalSequences(row).trim());
const notices = (chat: Container) => rows(chat).filter(row => row.startsWith("Cache warmed"));

it("combines consecutive warms and counts them", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual(["Cache warmed ×2 · ~3.5 AIC"]);
});

it("moves a single summed notice after interleaved transcript content", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); chat.addChild(new Text("Subagent finished", 0, 0));
  mode.addCacheWarmingUsage(warm("two")); chat.addChild(new Text("Assistant replied", 0, 0));
  mode.addCacheWarmingUsage(warm("three", undefined, "extension override"));
  expect(notices(chat)).toEqual(["Cache warmed ×3 · ~5.3 AIC (extension override)"]);
  expect(rows(chat).at(-1)).toBe("Cache warmed ×3 · ~5.3 AIC (extension override)");
});

it("starts a new group at a user message", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); mode.addMessageToChat(user);
  mode.addCacheWarmingUsage(warm("two")); mode.addCacheWarmingUsage(warm("three"));
  expect(notices(chat)).toEqual(["Cache warmed · ~1.8 AIC", "Cache warmed ×2 · ~3.5 AIC"]);
});

it("starts a new group at an image-only user prompt", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one"));
  mode.addMessageToChat({ ...user, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] } as unknown as typeof user);
  mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual(["Cache warmed · ~1.8 AIC", "Cache warmed · ~1.8 AIC"]);
});

it("omits cost for an unpriced group", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one", "unknown")); mode.addCacheWarmingUsage(warm("two", "unknown"));
  expect(notices(chat)).toEqual(["Cache warmed ×2"]);
});

it("rebuilds the same groups as live transcript events", () => {
  activate(); const live = transcript();
  live.mode.addMessageToChat(user); live.mode.addCacheWarmingUsage(warm("one"));
  live.chat.addChild(new Text("interleaved", 0, 0)); live.mode.addCacheWarmingUsage(warm("two"));
  live.mode.addMessageToChat(user); live.mode.addCacheWarmingUsage(warm("three"));
  const rebuilt = transcript();
  rebuilt.mode.renderSessionEntries([
    { type: "message", id: "u1", timestamp: "2026-11-20T12:00:00Z", message: user }, warm("one"),
    { type: "message", id: "u2", timestamp: "2026-11-20T12:01:00Z", message: user }, warm("two"),
  ]);
  // The equivalent live transcript includes the same user boundary before the second warm.
  const equivalent = transcript(); equivalent.mode.addMessageToChat(user); equivalent.mode.addCacheWarmingUsage(warm("one"));
  equivalent.mode.addMessageToChat(user); equivalent.mode.addCacheWarmingUsage(warm("two"));
  expect(notices(rebuilt.chat)).toEqual(notices(equivalent.chat));
  expect(notices(live.chat)).toEqual(["Cache warmed ×2 · ~3.5 AIC", "Cache warmed · ~1.8 AIC"]);
});

it("replays interleaved assistant and custom messages in the same order as live", () => {
  activate(); const live = transcript();
  live.mode.addMessageToChat(user);
  live.mode.addCacheWarmingUsage(warm("one"));
  live.mode.addMessageToChat(custom as unknown as typeof user);
  live.mode.addCacheWarmingUsage(warm("two"));
  live.mode.addMessageToChat(assistant as unknown as typeof user);
  live.mode.addCacheWarmingUsage(warm("three"));
  live.mode.addMessageToChat(user);
  live.mode.addCacheWarmingUsage(warm("four"));
  const rebuilt = transcript();
  rebuilt.mode.renderSessionEntries([
    { type: "message", id: "u1", timestamp: "2026-11-20T12:00:00Z", message: user }, warm("one"),
    { type: "custom_message", id: "n", timestamp: "2026-11-20T12:00:01Z", customType: custom.customType, content: custom.content, display: true },
    warm("two"), { type: "message", id: "a", timestamp: "2026-11-20T12:00:02Z", message: assistant }, warm("three"),
    { type: "message", id: "u2", timestamp: "2026-11-20T12:00:03Z", message: user }, warm("four"),
  ]);
  const significant = (chat: Container) => rows(chat).filter(row => /Subagent finished|Assistant reply|Cache warmed/u.test(row));
  expect(significant(rebuilt.chat)).toEqual(significant(live.chat));
  expect(significant(live.chat)).toEqual(["Subagent finished", "Assistant reply", "Cache warmed ×3 · ~5.3 AIC", "Cache warmed · ~1.8 AIC"]);
});

it("honors Pi's disabled notice setting", () => {
  activate(); const { chat, mode } = transcript(false);
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual([]);
});

it("groups warms when warming is on and cache misses are off", () => {
  const Interactive = noticeMode();
  activate(Interactive);
  const { chat, mode } = modernTranscript(Interactive, {
    getNotices: () => ({ cacheWarming: true, cacheMisses: false, compactionCosts: false, reasoningDrops: false }), getShowCacheMissNotices: () => false,
  });
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual(["Cache warmed ×2 · ~3.5 AIC"]);
});

it("does not count warms while warming is off, even when cache misses are on", () => {
  const Interactive = noticeMode();
  activate(Interactive);
  let warming = false;
  const { chat, mode } = modernTranscript(Interactive, {
    getNotices: () => ({ cacheWarming: warming, cacheMisses: true, compactionCosts: false, reasoningDrops: false }), getShowCacheMissNotices: () => true,
  });
  mode.addCacheWarmingUsage(warm("hidden"));
  expect(notices(chat)).toEqual([]);
  warming = true; mode.addCacheWarmingUsage(warm("one"));
  warming = false; mode.addCacheWarmingUsage(warm("also hidden"));
  expect(notices(chat)).toEqual(["Cache warmed · ~1.8 AIC"]);
  warming = true; mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual(["Cache warmed ×2 · ~3.5 AIC"]);
});

it.each(["getNotices().cacheWarming", "getShowCacheMissNotices()"])("groups warms in Pi's minified bundle with %s", getter => {
  const Interactive = noticeMode(getter, true);
  activate(Interactive);
  const { chat, mode } = getter.startsWith("getNotices") ? modernTranscript(Interactive, {
    getNotices: () => ({ cacheWarming: true, cacheMisses: false, compactionCosts: false, reasoningDrops: false }), getShowCacheMissNotices: () => false,
  }) : transcript(true, Interactive);
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual(["Cache warmed ×2 · ~3.5 AIC"]);
});

it.each(["getNotices().cacheWarmingExtra", "getShowCacheMissNoticesExtra()"])("falls back to Pi for unknown getter %s", getter => {
  const Interactive = noticeMode(getter);
  const native = Reflect.get(Interactive.prototype, "addCacheWarmingUsage");
  activate(Interactive);
  const { chat, mode } = modernTranscript(Interactive, {
    getNotices: () => ({ cacheWarming: false, cacheWarmingExtra: true, cacheMisses: false, compactionCosts: false, reasoningDrops: false }),
    getShowCacheMissNotices: () => false, getShowCacheMissNoticesExtra: () => true,
  });
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two"));
  expect(Reflect.get(Interactive.prototype, "addCacheWarmingUsage")).toBe(native);
  expect(notices(chat)).toEqual(["Cache warmed: $0.200"]);
});

it("leaves an unknown Pi implementation untouched", () => {
  class Unknown extends InteractiveMode {}
  const native = () => {};
  Object.defineProperty(Unknown.prototype, "addCacheWarmingUsage", { value: native, writable: true });
  activate(Unknown);
  expect(Reflect.get(Unknown.prototype, "addCacheWarmingUsage")).toBe(native);
});

it("does not present a partial total as the full cost when one warm cannot be priced", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two", "unknown"));
  expect(notices(chat)).toEqual(["Cache warmed ×2"]);
});

it("does not resurrect detached notices when Pi clears the transcript before disposal", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); chat.addChild(new Text("interleaved", 0, 0));
  mode.addCacheWarmingUsage(warm("two")); chat.clear();
  stop?.(); stop = undefined;
  expect(rows(chat)).toEqual([]);
});

it("discards old detached notices when the same container is rebuilt", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); chat.addChild(new Text("old", 0, 0));
  mode.addCacheWarmingUsage(warm("two")); chat.clear();
  mode.addCacheWarmingUsage(warm("three"));
  expect(notices(chat)).toEqual(["Cache warmed · ~1.8 AIC"]);
  stop?.(); stop = undefined;
  expect(rows(chat).filter(Boolean)).toEqual(["Cache warmed: $0.100"]);
});

it("restores Pi's separate notices around interleaved content on disposal", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); chat.addChild(new Text("interleaved", 0, 0));
  mode.addCacheWarmingUsage(warm("two"));
  stop?.(); stop = undefined;
  expect(rows(chat).filter(Boolean)).toEqual(["Cache warmed: $0.100", "interleaved", "Cache warmed: $0.100"]);
});

it("restores consecutive stock notices in order when their notes differ", () => {
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one", undefined, "first"));
  mode.addCacheWarmingUsage(warm("two", undefined, "second"));
  mode.addCacheWarmingUsage(warm("three", undefined, "third"));
  expect(notices(chat)).toEqual(["Cache warmed ×3 · ~5.3 AIC (first; second; third)"]);
  stop?.(); stop = undefined;
  expect(notices(chat)).toEqual(["Cache warmed (first): $0.100", "Cache warmed (second): $0.100", "Cache warmed (third): $0.100"]);
});

it("restores Pi's method and stock rendering on disposal", () => {
  const native = Reflect.get(InteractiveMode.prototype, "addCacheWarmingUsage");
  activate(); const { chat, mode } = transcript();
  mode.addCacheWarmingUsage(warm("one")); mode.addCacheWarmingUsage(warm("two"));
  expect(notices(chat)).toEqual(["Cache warmed ×2 · ~3.5 AIC"]);
  stop?.(); stop = undefined;
  expect(Reflect.get(InteractiveMode.prototype, "addCacheWarmingUsage")).toBe(native);
  expect(notices(chat)).toEqual(["Cache warmed: $0.200"]);
});
