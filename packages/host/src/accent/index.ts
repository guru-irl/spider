import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { colorToHex } from "@earendil-works/pi-tui";
import { join } from "node:path";
import { paths } from "@spider/db-core";
import { safeError } from "@spider/organism";
import { coverTranscript } from "@spider/ui";
import { readLayer } from "../control.js";
import { latestCustomEntry } from "../session-history.js";
import { ACCENT_KEY, ACCENTS, SPIDER_BLUE, storedAccent, type Accent } from "./palette.js";
import { accentPicker } from "./picker.js";
import { accentThemeMatches, copyAccentTheme } from "./theme.js";

function setTheme(ui: ExtensionUIContext, theme: Theme): boolean {
  const result = ui.setTheme(theme);
  if (!result.success) ui.notify(`Could not apply accent: ${result.error ?? "Pi rejected the theme"}`, "error");
  return result.success;
}

const RESTORE_WIDGET = "spider.accent.restore";
const ACCENT_ENTRY = "spider.accent";

function defaultAccent(): Accent {
  const { config } = readLayer(join(paths.globalRoot, "config.json"));
  return storedAccent(config[ACCENT_KEY]) ?? SPIDER_BLUE;
}

function applyAccent(ui: ExtensionUIContext, accent: Accent): void {
  if (!accentThemeMatches(ui.theme, accent)) setTheme(ui, copyAccentTheme(ui.theme, accent));
}

export function sessionAccent(manager: Pick<ExtensionContext['sessionManager'], 'getBranch' | 'getLeafId'>): Accent | undefined {
  const read = latestCustomEntry(manager, ACCENT_ENTRY, () => manager.getBranch?.(), undefined, () => manager.getLeafId());
  if (read.kind === "unknown") return;
  const data = read.value?.data as { accent?: unknown } | undefined;
  return storedAccent(data?.accent) ?? defaultAccent();
}

export function registerAccentPicker(
  pi: Pick<ExtensionAPI, "on" | "registerCommand" | "appendEntry">,
  onSaved?: (ctx: ExtensionContext, hex: string) => void | Promise<void>,
): void {
  let cancelRestore: (() => void) | undefined;
  pi.on("session_start", (event, ctx) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    const accent = sessionAccent(ctx.sessionManager);
    const { ui } = ctx;
    if (!accent) {
      ui.notify("Could not restore the saved session accent. Session history is unavailable.", "warning");
      return;
    }
    applyAccent(ui, accent);
    if (event.reason === "startup") return;

    // Pi restores its configured theme after the replacement runtime's hooks.
    // Observe the resulting UI invalidation, not a timer that can race the hooks.
    const cancel = () => ui.setWidget(RESTORE_WIDGET, undefined);
    ui.setWidget(RESTORE_WIDGET, () => {
      let pending = false;
      return {
        render: () => [],
        invalidate() {
          if (cancelRestore !== cancel || pending || accentThemeMatches(ui.theme, accent)) return;
          pending = true;
          // Updating the theme invalidates the UI again. Defer until this pass ends.
          queueMicrotask(() => {
            if (cancelRestore !== cancel) return;
            cancel();
            applyAccent(ui, accent);
          });
        },
        dispose() { if (cancelRestore === cancel) cancelRestore = undefined; },
      };
    }, { placement: "belowEditor" });
    cancelRestore = cancel;
  });

  pi.registerCommand("color", {
    description: "Set this session's accent; reset uses the hand-set global ui.accent default or Spider blue",
    getArgumentCompletions(prefix) {
      const choices = [...ACCENTS.map(accent => ({ value: accent.id, label: accent.label, description: accent.hex })),
        { value: "reset", label: "Reset", description: "Restore the default accent" }];
      return choices.filter(choice => choice.value.startsWith(prefix.toLowerCase()));
    },
    async handler(args, ctx) {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        if (ctx.hasUI) ctx.ui.notify("/color needs an interactive Pi terminal.", "warning");
        return;
      }
      const input = args.trim().toLowerCase().replace(/\s+/gu, "-");
      const requested = input === "reset" ? defaultAccent() : input === "blue" ? SPIDER_BLUE : storedAccent(input);
      const { ui } = ctx;
      if (input && !requested) {
        ui.notify("Unknown accent color. Use /color to see the palette.", "warning");
        return;
      }

      cancelRestore?.();
      // ui.theme is a live proxy. Capture a separate instance before switching it.
      const before = copyAccentTheme(ui.theme);
      const initial = ACCENTS.find(accent => accent.hex === colorToHex(before.colors.accent)) ?? SPIDER_BLUE;
      let previewed: Accent | undefined;
      let saved: Accent | undefined;
      const preview = (accent: Accent) => {
        if (!setTheme(ui, copyAccentTheme(before, accent))) return false;
        previewed = accent;
        return true;
      };
      try {
        let getColumns = () => 80;
        const selected = requested ?? await ui.custom<Accent | undefined>((tui, _theme, keys, done) => {
          getColumns = () => tui.terminal.columns;
          return coverTranscript(tui, accentPicker({ initial, theme: () => ui.theme, height: () => tui.terminal.rows,
            keys, preview, done, requestRender: () => tui.requestRender() }));
        }, {
          overlay: true,
          overlayOptions: () => ({ anchor: "top-left", width: Math.min(33, Math.max(12, Math.floor(getColumns() * 0.45))), maxHeight: "100%" }),
          blocked: { kind: "question", message: "Choose an accent color" },
        });
        if (!selected || (selected !== previewed && !preview(selected))) return;
        pi.appendEntry(ACCENT_ENTRY, { accent: input === "reset" ? null : selected.id });
        saved = selected;
      } catch (error) {
        ui.notify(`Could not save accent: ${safeError(error)}`, "error");
      } finally {
        if (previewed && !saved) setTheme(ui, before);
      }
      if (saved) await onSaved?.(ctx, saved.hex);
    },
  });
}
