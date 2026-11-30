import type { TUI } from "@earendil-works/pi-tui";

type PiFullscreen = TUI & {
  previousScreen: readonly string[];
  previousScreenWidth: number;
  previousScreenHeight: number;
  uploadedKittyImages: Map<number, unknown>;
  prepareKittyScreen(lines: string[]): unknown;
};

// DELETE AT PI 1.6 UPGRADE (todo 252): be2744d956dd skips ED2 when reusing Kitty uploads.
export function installKittyRedraw(tui: TUI, piVersion: string | undefined): () => void {
  if (!piVersion || !/^1\.5\.\d+(?:[-+].+)?$/u.test(piVersion) || tui.mode !== "fullscreen") return () => {};
  const raw = tui.valueOf() as PiFullscreen;
  const prepare = raw.prepareKittyScreen;
  if (typeof prepare !== "function" || !(raw.uploadedKittyImages instanceof Map) ||
    !Object.isExtensible(raw) || Object.hasOwn(raw, "prepareKittyScreen")) return () => {};

  const patched = function (this: PiFullscreen, lines: string[]) {
    // Pi 1.5 erases the entire display on a full redraw. Kitty and Ghostty
    // free the old uploads on ED2, so Pi must transmit the images again.
    if (this.previousScreen.length === 0 || this.previousScreenWidth !== Math.max(1, this.terminal.columns) ||
      this.previousScreenHeight !== Math.max(1, this.terminal.rows)) this.uploadedKittyImages.clear();
    return prepare.call(this, lines);
  };
  Object.defineProperty(raw, "prepareKittyScreen", { configurable: true, writable: true, value: patched });
  return () => {
    if (raw.prepareKittyScreen === patched) Reflect.deleteProperty(raw, "prepareKittyScreen");
  };
}
