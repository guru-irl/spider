import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { ACTIVITY_FRAMES, type IconStyle } from "@spider/ui";
import { FOOTER_SNAPSHOT, type FooterSnapshot } from "../usage/footer-snapshot.js";
import { renderInputBand } from "./editor.js";
import type { InputBandHost } from "./index.js";

const PATCH = Symbol.for("spider.reload.band");
type Options = { theme: () => Theme; iconStyle: () => IconStyle };
type Slot = { options?: Options; installed?: true; active?: { run: (mode: Mode, reload: () => Promise<void>) => Promise<void> } };
type Container = { addChild(child: Component): void };
type Mode = {
  handleReloadCommand: () => Promise<void>;
  session: { isStreaming: boolean; isCompacting: boolean };
  editorContainer: Container;
  customFooter?: Component & Partial<FooterSnapshot>;
  setExtensionFooter: (factory?: () => Component) => void;
  [PATCH]?: Slot;
};

// Check rendered content and layout, not class names, which change in bundled Pi.
function reloadMessage(child: Component): string | undefined {
  const children = (child as Component & { children?: unknown }).children;
  if (!Array.isArray(children) || children.length !== 5) return;
  const rows = child.render(200).map(row => stripTerminalSequences(row).trim());
  if (rows.length !== 5 || !/^─+$/u.test(rows[0]) || rows[1] !== "" ||
      !rows[2].startsWith("Reloading keybindings") || rows[3] !== "" || !/^─+$/u.test(rows[4])) return;
  return rows[2];
}

export function installReloadBand(host: InputBandHost, theme: () => Theme, iconStyle: () => IconStyle): () => void {
  const prototype = host.InteractiveMode?.prototype as unknown as Mode | undefined;
  if (!prototype || typeof prototype.handleReloadCommand !== "function") return () => {};
  if (!Object.hasOwn(prototype, PATCH)) Object.defineProperty(prototype, PATCH, { value: {} });
  const slot = prototype[PATCH]!;
  if (!slot.installed) {
    const reload = prototype.handleReloadCommand;
    // The old wrapper reads options from this same slot. Leave it inactive.
    slot.options = undefined;
    prototype.handleReloadCommand = function () {
      const active = slot.active;
      return active ? active.run(this, () => reload.call(this)) : reload.call(this);
    };
    slot.installed = true;
  }
  const options = { theme, iconStyle };
  const active: NonNullable<Slot["active"]> = {
    run(mode, reload) {
      if (mode.session?.isStreaming || mode.session?.isCompacting ||
          !mode.editorContainer || typeof mode.editorContainer.addChild !== "function") return reload();
      let current: Theme, style: IconStyle, snapshot: string[] | undefined;
      try {
        current = options.theme(); style = options.iconStyle();
        if (!renderInputBand(current, 80, ["probe"])) return reload();
        snapshot = mode.customFooter?.[FOOTER_SNAPSHOT]?.();
      } catch { return reload(); }
      const container = mode.editorContainer;
      const add = container.addChild;
      const hadOwnAdd = Object.hasOwn(container, "addChild");
      let frozen: Component | undefined;
      container.addChild = (child: Component) => {
        add.call(container, child);
        try {
          const message = reloadMessage(child);
          if (!message) return;
          const original = child.render;
          const glyph = ACTIVITY_FRAMES[style].idle;
          child.render = width => {
            const text = current.fg("dim", `${glyph} ${message}`);
            const rows = wrapTextWithAnsi(text, Math.max(1, width - 2));
            return renderInputBand(current, width, rows) ?? original.call(child, width).map(row => truncateToWidth(row, width, ""));
          };
          if (snapshot && typeof mode.setExtensionFooter === "function") {
            const lines = snapshot;
            frozen = { render: width => lines.map(line => truncateToWidth(line, width, "")), invalidate() {} };
            mode.setExtensionFooter(() => frozen!);
          }
        } catch { /* An unfamiliar Pi shape keeps the stock view. */ }
      };
      let result: Promise<void>;
      try { result = reload(); }
      finally {
        if (hadOwnAdd) container.addChild = add;
        else delete (container as Partial<Container>).addChild;
      }
      return result.finally(() => {
        if (frozen && mode.customFooter === frozen) mode.setExtensionFooter(undefined);
      });
    },
  };
  slot.active = active;
  return () => { if (slot.active === active) slot.active = undefined; };
}
