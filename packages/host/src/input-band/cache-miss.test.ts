import { CustomEditor, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme.js";
import { registerInputBand } from "./index.js";

const copilot = { provider: "github-copilot", id: "gpt-5.3-codex" };
const theme = accentFixtureTheme();
const miss = { missedTokens: 240_000, missedCost: 1.23, idleMs: 90 * 60_000, modelChanged: false };
const modePrototype = (host: typeof InteractiveMode) =>
  host.prototype as unknown as { addCacheMissNotice(value: typeof miss): void };
let stop: (() => void) | undefined;
beforeEach(() => {
  initTheme("dark", false);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-20T12:15:00Z"));
});
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); });

function activate(model: { provider: string; id: string } | undefined, iconStyle = "nerd", HostMode = InteractiveMode) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  registerInputBand({ on: (event: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(event, fn) } as never,
    { CustomEditor, InteractiveMode: HostMode, Spacer, Text }, () => ({ "ui.inputBand": false, "ui.icons": iconStyle }));
  const ctx = { cwd: "/project", mode: "tui", hasUI: true, ui: { theme }, sessionManager: {}, model };
  handlers.get("session_start")?.({ reason: "startup" }, ctx);
  return { ctx, dispose: stop = () => handlers.get("session_shutdown")?.({ reason: "reload" }, ctx) };
}

function transcript(host = InteractiveMode) {
  const chat = new Container();
  const mode = Object.assign(Object.create(modePrototype(host)) as ReturnType<typeof modePrototype>, { chatContainer: chat });
  return { chat, mode };
}

const rows = (chat: Container) => chat.render(100).map(row => stripTerminalSequences(row).trimEnd());

it("shows the idle reason and estimates the extra Copilot cost over a cache hit", () => {
  activate(copilot);
  const { chat, mode } = transcript();
  mode.addCacheMissNotice(miss);
  // 240,000 tokens at the published $1.75 input rate minus $0.175 for a hit, per million.
  expect(rows(chat)).toEqual(["", " \u{F1640}  Cache miss · 90m idle · 240k tokens re-billed · ~38 AIC"]);
  expect(chat.render(100)[1]).toContain("\x1b[38;2;255;203;107m\u{F1640}  Cache miss");
  expect(chat.render(100)[1]).toContain("\x1b[38;2;155;155;156m · 90m idle");
});

it("uses the session's current model and keeps existing estimates when the model changes", () => {
  const { ctx } = activate({ ...copilot, id: "unlisted" }, "text");
  const { chat, mode } = transcript();
  ctx.model = copilot;
  mode.addCacheMissNotice({ ...miss, modelChanged: true });
  ctx.model = { ...copilot, id: "unlisted" };
  mode.addCacheMissNotice({ ...miss, idleMs: 0 });
  expect(rows(chat).filter(Boolean)).toEqual([
    " ! Cache miss · model switch · 240k tokens re-billed · ~38 AIC",
    " ! Cache miss · 240k tokens re-billed",
  ]);
});

it("keeps Pi's dollar estimate only for an attributed non-Copilot model", () => {
  activate({ provider: "anthropic", id: "demo" }, "text");
  const { chat, mode } = transcript();
  mode.addCacheMissNotice({ ...miss, idleMs: 4 * 60_000 });
  mode.addCacheMissNotice({ ...miss, idleMs: 0, missedCost: 0 });
  expect(rows(chat).filter(Boolean)).toEqual([
    " ! Cache miss · 240k tokens re-billed · ~$1.23",
    " ! Cache miss · 240k tokens re-billed",
  ]);
});

it("drops cost when the model is missing", () => {
  activate(undefined, "text");
  const { chat, mode } = transcript();
  mode.addCacheMissNotice({ ...miss, idleMs: 0 });
  expect(rows(chat)).toEqual(["", " ! Cache miss · 240k tokens re-billed"]);
});

it("honors Pi's threshold for small misses", () => {
  activate(copilot);
  const { chat, mode } = transcript();
  mode.addCacheMissNotice({ ...miss, missedTokens: 19_999, missedCost: 0.09 });
  expect(rows(chat)).toEqual([]);
});

it("keeps the notice on one line in a narrow terminal", () => {
  activate(copilot);
  const { chat, mode } = transcript();
  mode.addCacheMissNotice(miss);
  const narrow = chat.render(24);
  expect(narrow).toHaveLength(2);
  expect(narrow.every(row => visibleWidth(row) <= 24)).toBe(true);
  expect(stripTerminalSequences(narrow[1]!)).toContain("Cache miss");
});

it("leaves a changed Pi method alone", () => {
  class Changed extends InteractiveMode {}
  const native = function (this: { chatContainer: Container }) {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new Text("Cache miss: another host format", 1, 0));
  };
  Object.defineProperty(Changed.prototype, "addCacheMissNotice", { value: native, writable: true });
  activate(copilot, "text", Changed);
  const { chat, mode } = transcript(Changed);
  mode.addCacheMissNotice(miss);
  expect(mode.addCacheMissNotice).toBe(native);
  expect(rows(chat)).toEqual(["", " Cache miss: another host format"]);
});

it("restores Pi's method and an existing notice on unload", () => {
  const native = modePrototype(InteractiveMode).addCacheMissNotice;
  const { dispose } = activate(copilot);
  const { chat, mode } = transcript();
  mode.addCacheMissNotice(miss);
  expect(rows(chat)[1]).toContain("~38 AIC");
  dispose();
  expect(mode.addCacheMissNotice).toBe(native);
  expect(rows(chat)).toEqual(["", " Cache miss after 90m idle: 240k tokens re-billed (~$1.23)"]);
});
