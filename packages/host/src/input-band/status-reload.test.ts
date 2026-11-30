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
    const indicator = Object.assign(new Loader({ requestRender() {} } as any, (s: string) => s, (s: string) => s, "Status"), { kind: "retry", dispose() { this.stop(); } });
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
