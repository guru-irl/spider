import { CustomEditor, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { accentFixtureTheme } from "../__tests__/fixtures/accent-theme.js";
import { installCacheMissNotice } from "./cache-miss.js";

it("uses the new cache-miss renderer when another wrapper survives reload", async () => {
  initTheme("dark", false);
  class Mode extends InteractiveMode {}
  const descriptor = Object.getOwnPropertyDescriptor(InteractiveMode.prototype, "addCacheMissNotice")!;
  Object.defineProperty(Mode.prototype, "addCacheMissNotice", descriptor);
  const prototype = Mode.prototype as unknown as { addCacheMissNotice(miss: unknown): void };
  const host = { CustomEditor, InteractiveMode: Mode, Spacer, Text };
  const options = { theme: accentFixtureTheme, iconStyle: () => "text" as const, model: () => undefined };
  const first = installCacheMissNotice(host, options);
  const previous = prototype.addCacheMissNotice;
  prototype.addCacheMissNotice = function (miss) { previous.call(this, miss); };
  first();
  vi.resetModules();
  vi.doMock("@spider/ui", async load => {
    const ui = await load<typeof import("@spider/ui")>();
    return { ...ui, icon: (...args: Parameters<typeof ui.icon>) => args[1] === "cacheMiss" ? "@" : ui.icon(...args) };
  });
  try {
    const next = await import("./cache-miss.js");
    const stop = next.installCacheMissNotice(host, options);
    try {
      const chat = new Container();
      const mode = Object.assign(Object.create(prototype), { chatContainer: chat });
      mode.addCacheMissNotice({ missedTokens: 240_000, missedCost: 1.23, idleMs: 0, modelChanged: false });
      expect(stripTerminalSequences(chat.render(100).join("\n"))).toContain("@ Cache miss");
    } finally { stop(); }
  } finally { vi.doUnmock("@spider/ui"); vi.resetModules(); }
});
