import { InteractiveMode, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Loader, stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { installMoonStatus } from "./status.js";
import type { InputBandHost } from "./index.js";
import glass from "../../../herdr/assets/themes/dracula-plus-glass.json" with { type: "json" };

const colors = Object.fromEntries(Object.entries(glass.colors).map(([role, value]) => [role, glass.vars[value as keyof typeof glass.vars] ?? value]));
const theme = new Theme(colors as ConstructorParameters<typeof Theme>[0], colors as ConstructorParameters<typeof Theme>[1], "truecolor");

it("runs the new status renderer after reinstalling under the same key", async () => {
  vi.useFakeTimers();
  class Mode extends InteractiveMode {}
  const host = { InteractiveMode: Mode } as InputBandHost;
  const view = Object.assign(Object.create(Mode.prototype), {
    defaultEditor: { setWorkingStatusIndicator() {} }, editor: {}, statusContainer: new Container(),
  });
  const paint = () => {
    const indicator = Object.assign(new Loader({ requestRender() {} } as any, (s: string) => s, (s: string) => s, "Status"), { kind: "retry", dispose(this: Loader) { this.stop(); } });
    view.showStatusIndicator(indicator);
    const output = stripTerminalSequences(view.statusContainer.render(40).join("\n"));
    indicator.stop();
    return output;
  };
  const stop = installMoonStatus(host, () => theme, () => "text");
  try { expect(paint()).toContain("◐ Status"); } finally { stop(); }
  vi.resetModules();
  vi.doMock("@spider/ui", async load => {
    const ui = await load<typeof import("@spider/ui")>();
    return { ...ui, ACTIVITY_FRAMES: { ...ui.ACTIVITY_FRAMES, text: { ...ui.ACTIVITY_FRAMES.text, working: ["NEW"] } } };
  });
  try {
    const next = await import("./status.js");
    const stopNext = next.installMoonStatus(host, () => theme, () => "text");
    try { expect(paint()).toContain("NEW Status"); } finally { stopNext(); }
  } finally {
    vi.doUnmock("@spider/ui");
    vi.resetModules();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it("replaces a status wrapper already installed by the previous release", () => {
  vi.useFakeTimers();
  class Mode extends InteractiveMode {}
  const prototype = Mode.prototype as unknown as { showStatusIndicator(indicator: Loader): void };
  const native = prototype.showStatusIndicator;
  const slot: { options?: object } = {};
  Object.defineProperty(prototype, Symbol.for("spider.status.moon"), { value: slot });
  prototype.showStatusIndicator = function (indicator) {
    native.call(this, indicator);
    if (slot.options) indicator.setIndicator({ frames: ["OLD"], intervalMs: 100 });
  };
  const host = { InteractiveMode: Mode } as InputBandHost;
  const view = Object.assign(Object.create(prototype), {
    defaultEditor: { setWorkingStatusIndicator() {} }, editor: {}, statusContainer: new Container(),
  });
  const indicator = Object.assign(new Loader({ requestRender() {} } as any, (s: string) => s, (s: string) => s, "Status"), { kind: "retry", dispose(this: Loader) { this.stop(); } });
  const stop = installMoonStatus(host, () => theme, () => "text");
  try {
    view.showStatusIndicator(indicator);
    expect(stripTerminalSequences(view.statusContainer.render(40).join("\n"))).toContain("◐ Status");
  } finally { stop(); indicator.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
});

it("keeps a newer activation when it replaces a legacy wrapper during status dispatch", () => {
  vi.useFakeTimers();
  class Mode extends InteractiveMode {}
  const prototype = Mode.prototype as unknown as { showStatusIndicator(indicator: Loader): void };
  const native = prototype.showStatusIndicator;
  const slot: { options?: object } = {};
  Object.defineProperty(prototype, Symbol.for("spider.status.moon"), { value: slot });
  let reactivate: (() => void) | undefined;
  prototype.showStatusIndicator = function (indicator) {
    reactivate?.();
    native.call(this, indicator);
    if (slot.options) indicator.setIndicator({ frames: ["OLD"], intervalMs: 100 });
  };
  const host = { InteractiveMode: Mode } as InputBandHost;
  const view = Object.assign(Object.create(prototype), {
    defaultEditor: { setWorkingStatusIndicator() {} }, editor: {}, statusContainer: new Container(),
  });
  const indicator = Object.assign(new Loader({ requestRender() {} } as any, (s: string) => s, (s: string) => s, "Status"), { kind: "retry", dispose(this: Loader) { this.stop(); } });
  const first = installMoonStatus(host, () => theme, () => "text");
  const stops: Array<() => void> = [];
  reactivate = () => { reactivate = undefined; first(); stops.push(installMoonStatus(host, () => theme, () => "nerd")); };
  try {
    view.showStatusIndicator(indicator);
    expect(stripTerminalSequences(view.statusContainer.render(40).join("\n"))).toContain("\uE3E3 Status");
  } finally { stops.forEach(stop => stop()); first(); indicator.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
});

it("keeps one wrapper after 20 activations and restores Pi's spinner", () => {
  vi.useFakeTimers();
  class Mode extends InteractiveMode {}
  const host = { InteractiveMode: Mode } as InputBandHost;
  const view = Object.assign(Object.create(Mode.prototype), {
    defaultEditor: { setWorkingStatusIndicator() {} }, editor: {}, statusContainer: new Container(),
  });
  const prototype = Mode.prototype as unknown as { showStatusIndicator(indicator: Loader): void };
  let wrapped: typeof prototype.showStatusIndicator | undefined;
  for (let i = 0; i < 20; i++) {
    const stop = installMoonStatus(host, () => theme, () => "text");
    wrapped ??= prototype.showStatusIndicator;
    expect(prototype.showStatusIndicator).toBe(wrapped);
    stop();
  }
  const indicator = Object.assign(new Loader({ requestRender() {} } as any, (s: string) => s, (s: string) => s, "Status"), { kind: "retry", dispose(this: Loader) { this.stop(); } });
  try {
    view.showStatusIndicator(indicator);
    expect(stripTerminalSequences(view.statusContainer.render(40).join("\n"))).toContain("⠋ Status");
  } finally { indicator.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
});
