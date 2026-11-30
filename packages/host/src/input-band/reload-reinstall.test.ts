import { Theme } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { installReloadBand } from "./reload.js";
import type { InputBandHost } from "./index.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");

class Mode {
  session = { isStreaming: false, isCompacting: false };
  editorContainer = new Container();
  handleReloadCommand(): Promise<void> {
    this.editorContainer.addChild({
      children: Array(5).fill(null), invalidate() {},
      render: () => ["────", "", "Reloading keybindings, extensions", "", "────"],
    } as never);
    return Promise.resolve();
  }
}
const host = (mode: typeof Mode) => ({ InteractiveMode: mode } as unknown as InputBandHost);
const painted = (mode: Mode) => stripTerminalSequences(mode.editorContainer.render(80).join("\n"));

it("runs the new reload band after reinstalling under the same key", async () => {
  class Current extends Mode {}
  const first = installReloadBand(host(Current), () => theme, () => "text");
  const old = new Current();
  await old.handleReloadCommand();
  expect(painted(old)).toContain("○ Reloading keybindings");
  first();
  vi.resetModules();
  vi.doMock("@spider/ui", async load => {
    const ui = await load<typeof import("@spider/ui")>();
    return { ...ui, ACTIVITY_FRAMES: { ...ui.ACTIVITY_FRAMES, text: { ...ui.ACTIVITY_FRAMES.text, idle: "NEW" } } };
  });
  try {
    const next = await import("./reload.js");
    const stop = next.installReloadBand(host(Current), () => theme, () => "text");
    try {
      const reloaded = new Current();
      await reloaded.handleReloadCommand();
      expect(painted(reloaded)).toContain("NEW Reloading keybindings");
    } finally { stop(); }
  } finally { vi.doUnmock("@spider/ui"); vi.resetModules(); }
});

it("replaces a reload wrapper already installed by the previous release", async () => {
  class Current extends Mode {}
  const slot: { options?: object } = {};
  const native = Current.prototype.handleReloadCommand;
  Object.defineProperty(Current.prototype, Symbol.for("spider.reload.band"), { value: slot });
  Current.prototype.handleReloadCommand = function () {
    if (!slot.options) return native.call(this);
    this.editorContainer.addChild({ render: () => ["OLD"], invalidate() {} });
    return Promise.resolve();
  };
  const stop = installReloadBand(host(Current), () => theme, () => "text");
  try {
    const reloaded = new Current();
    await reloaded.handleReloadCommand();
    expect(painted(reloaded)).toContain("○ Reloading keybindings");
    expect(painted(reloaded)).not.toContain("OLD");
  } finally { stop(); }
});
