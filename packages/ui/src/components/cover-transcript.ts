import type { Component, TUI } from "@earendil-works/pi-tui";

// The same Pi renderer can survive a Spider reload. Keep one adapter per renderer.
const maskKey = Symbol.for("spider.cover-transcript-images");
type OverlayEntry = { component: Component };
type Composite = (this: PiCompositor, lines: string[], width: number, height: number) => string[];
type CoveringSet = WeakSet<Component> & { spiderAdapter?: { run: (self: PiCompositor, composite: Composite, lines: string[], width: number, height: number) => string[] } };
interface PiCompositor extends TUI {
  [maskKey]?: CoveringSet;
  overlayStack: OverlayEntry[];
  isOverlayVisible(entry: OverlayEntry): boolean;
  compositeOverlays(lines: string[], width: number, height: number): string[];
}

function maskViewportImages(lines: string[], height: number): string[] {
  const top = Math.max(0, lines.length - height);
  let masked: string[] | undefined;
  for (const [row, line] of lines.entries()) {
    if (!line.includes("\x1b_G") && !line.includes("\x1b]1337;File=")) continue;
    if (row < top) {
      // A regular-screen Kitty placement can reach down from above the viewport.
      // iTerm2 uses the last row of the image as its anchor instead.
      const controls = /\x1b_G([^;\x1b]*);/u.exec(line)?.[1];
      const rows = Number(/(?:^|,)r=(\d+)(?:,|$)/u.exec(controls ?? "")?.[1] ?? 1);
      if (row + rows <= top) continue;
    }
    masked ??= [...lines];
    masked[row] = line.replace(/\x1b_G[^\x1b]*\x1b\\|(?:\x1b\[\d+A)?\x1b\]1337;File=[^\x07]*\x07/gu, "");
  }
  return masked ?? lines;
}

/** Install before another adapter needs to wrap Pi's compositor (e.g. Agents geometry). */
export function prepareTranscriptCover(tui: TUI): void {
  coveringOverlays(tui);
}

function coveringOverlays(tui: TUI): WeakSet<Component> | undefined {
  // InteractiveMode passes a stable reference that forwards valueOf() to the current renderer.
  const raw = tui?.valueOf() as PiCompositor | undefined;
  if (!raw) return;
  let covering = raw[maskKey];
  if (!covering?.spiderAdapter) {
    if (!Object.isExtensible(raw) || !Array.isArray(raw.overlayStack) ||
        typeof raw.compositeOverlays !== "function" || typeof raw.isOverlayVisible !== "function") return covering;
    const descriptor = Object.getOwnPropertyDescriptor(raw, "compositeOverlays");
    if (descriptor && !descriptor.configurable) return covering;
    const legacy = covering;
    covering ??= new WeakSet<Component>();
    if (!Object.isExtensible(covering) || (legacy && Object.getOwnPropertyDescriptor(covering, "has")?.configurable === false)) return covering;
    const composite = raw.compositeOverlays;
    const adapter: NonNullable<CoveringSet["spiderAdapter"]> = { run: () => [] };
    covering.spiderAdapter = adapter;
    // An older wrapper still reads this set. Retire only that wrapper's test;
    // the current adapter uses the native WeakSet method on the same members.
    if (legacy) Object.defineProperty(covering, "has", { value: () => false, configurable: true });
    Object.defineProperty(raw, "compositeOverlays", {
      configurable: true, writable: true, enumerable: descriptor?.enumerable ?? false,
      value(this: PiCompositor, lines: string[], width: number, height: number) {
        return adapter.run(this, composite, lines, width, height);
      },
    });
    if (!legacy) Object.defineProperty(raw, maskKey, { value: covering });
  }
  const current = covering;
  current.spiderAdapter!.run = (self, composite, lines, width, height) => {
    if (self.overlayStack.some(entry => WeakSet.prototype.has.call(current, entry.component) && self.isOverlayVisible(entry))) {
      // Pi 1.5.2 passes image rows through overlays. Pi 1.6 clips intersections,
      // but an image beside an overlay can still suppress the text on its anchor row.
      // Leave the document intact and let Pi delete and restore placements in its frame diff.
      lines = maskViewportImages(lines, self.terminal.rows);
    }
    return composite.call(self, lines, width, height);
  };
  return current;
}

/** Mark a Pi overlay as covering the transcript. Hidden and removed overlays stop masking on the next frame. */
export function coverTranscript<T extends Component>(tui: TUI, overlay: T): T {
  coveringOverlays(tui)?.add(overlay);
  return overlay;
}
