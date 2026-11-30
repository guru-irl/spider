import { InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { expect, it, vi } from "vitest";
import { installUpdateNotices } from "./update-notices.js";

it("uses the new update-notice code when another wrapper survives reload", async () => {
  initTheme("dark", false);
  class Shell {}
  const name = "showNewVersionNotification";
  Object.defineProperty(Shell.prototype, name, Object.getOwnPropertyDescriptor(InteractiveMode.prototype, name)!);
  const prototype = Shell.prototype as unknown as { showNewVersionNotification(input: unknown): void };
  const notices: unknown[] = [];
  const header = { showUpdateNotice: (notice: unknown) => notices.push(notice) };
  const mode = Object.assign(new Shell(), { customHeader: header, chatContainer: new Container(), ui: { requestRender() {} } }) as unknown as Shell & typeof prototype;
  const first = installUpdateNotices(Shell, () => header as never, false);
  mode.showNewVersionNotification({ version: "1.0" });
  expect(notices).toEqual([{ kind: "release", version: "1.0", changelog: "https://pi.dev/changelog" }]);
  const previous = prototype.showNewVersionNotification;
  prototype.showNewVersionNotification = function (input) { previous.call(this, input); };
  first();
  vi.resetModules();
  vi.doMock("@spider/ui", async load => ({ ...await load<typeof import("@spider/ui")>(), terminalOutput: (text: string) => `new-${text}` }));
  try {
    const next = await import("./update-notices.js");
    const stop = next.installUpdateNotices(Shell, () => header as never, false);
    try {
      mode.showNewVersionNotification({ version: "2.0" });
      expect(notices).toEqual([
        { kind: "release", version: "1.0", changelog: "https://pi.dev/changelog" },
        { kind: "release", version: "new-2.0", changelog: "https://pi.dev/changelog" },
      ]);
    } finally { stop(); }
  } finally { vi.doUnmock("@spider/ui"); vi.resetModules(); }
});
