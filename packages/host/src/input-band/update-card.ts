import { createHash } from "node:crypto";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type Container } from "@earendil-works/pi-tui";
import { cardDetailIndent, icon, terminalOutput, type IconStyle } from "@spider/ui";
import { renderHighlightPill } from "../render-result.js";
import { createHalfBox } from "./box.js";
import type { InputBandHost } from "./index.js";

type Release = { version: string; note?: string };
type Mode = { chatContainer?: Pick<Container, "children"> };
type Options = { theme: () => Theme; iconStyle: () => IconStyle };
const METHOD = "showNewVersionNotification";
const NOTE_ROWS = 4;

// SHA-256 of Function.prototype.toString.call(method), without normalization.
// The two distributions differ; pi 1.5.2 and 1.6.0 match within each form.
const KNOWN_SOURCES = new Set([
  "55e8021ad5de577afa6b2dd0f1e75e4d58f7cf2d27204d75871e9868f5db8d18", // module
  "c28f3c0aad7c69c5a676d4880275ded8d5bd9d7cee57171644d5426d9ed5bf42", // CLI bundle
]);

// Both icon styles get the same two-cell slot, then a separator and the pill pad.
const indent = cardDetailIndent("nerd");
function renderRows(width: number, options: Options, app: string, version: string, note: string, changelog: Component): string[] {
  const theme = options.theme();
  const mark = icon(options.iconStyle(), "update");
  const title = theme.fg("warning", mark.trimEnd()) + " ".repeat(3 - visibleWidth(mark.trimEnd())) +
    renderHighlightPill(theme, "warning", "update", "solid") + theme.fg("muted", ` · ${app} ${version}`);
  const rows = [truncateToWidth(title, width, "…")];
  const bodyWidth = width - indent.length;
  if (bodyWidth < 1) return rows;
  const detail = (row: string) => rows.push(indent + row);
  detail(truncateToWidth(theme.fg("muted", "Run ") + theme.fg("accent", `${app} update`), bodyWidth, "…"));
  // Reuse pi's lazy changelog row so the active renderer owns the URL, color,
  // and OSC 8 capability. Replace its one-cell Text padding with card indent.
  for (const row of changelog.render(bodyWidth + 2)) detail(row.trim());
  if (note) {
    const lines = wrapTextWithAnsi(note, bodyWidth);
    for (const line of lines.slice(0, NOTE_ROWS)) detail(theme.fg("muted", line));
    if (lines.length > NOTE_ROWS) detail(truncateToWidth(theme.fg("muted", "… more in the changelog"), bodyWidth, "…"));
  }
  return rows;
}

export function installUpdateCard(host: InputBandHost, initial: Options): () => void {
  const prototype = host.InteractiveMode?.prototype;
  const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, METHOD);
  const original = descriptor?.value;
  if (!prototype || !descriptor?.writable || typeof original !== "function" ||
      !KNOWN_SOURCES.has(createHash("sha256").update(Function.prototype.toString.call(original)).digest("hex"))) return () => {};

  let options: Options | undefined = initial;
  const wrapped = function (this: Mode, release: Release) {
    const children = this.chatContainer?.children;
    const start = children?.length;
    // Pi appends the stock notice and schedules the frame. Swap the known
    // children before that frame, leaving its leading spacer in place.
    original.call(this, release);
    if (!options || !children || start === undefined || children !== this.chatContainer?.children) return;
    const stock = children.slice(start + 1);
    if (stock.length !== (release.note?.trim() ? 7 : 4)) return;
    const header = stock[1];
    const changelog = stock[stock.length - 2];
    try {
      // APP_NAME is private to pi. Read the actual command, including for forks.
      const version = terminalOutput(release.version, false);
      const instruction = header.render(visibleWidth(version) + 128)[1];
      if (!instruction) return;
      const prefix = `New version ${version} is available. Run `;
      const command = stripTerminalSequences(instruction).trim();
      if (!command.startsWith(prefix) || !command.endsWith(" update")) return;
      const app = command.slice(prefix.length, -" update".length);
      if (!app) return;
      const note = terminalOutput(release.note ?? "", false).replace(/\t/g, "   ").trim();
      const box = createHalfBox(1, text => options!.theme().bg("toolPendingBg", text), glyph => options!.theme().fg("warning", glyph));
      box.addChild({ render: width => renderRows(width, options!, app, version, note, changelog), invalidate() {} });
      const card: Component = {
        render(width) {
          if (options) {
            try { return box.render(width); } catch { /* Leave the notice readable with pi's layout. */ }
          }
          return stock.flatMap(component => component.render(width));
        },
        invalidate() { box.invalidate(); for (const component of stock) component.invalidate?.(); },
      };
      children.splice(start + 1, stock.length, card);
    } catch { /* An unexpected transcript layout keeps pi's notice. */ }
  };
  Object.defineProperty(prototype, METHOD, { ...descriptor, value: wrapped });
  return () => {
    options = undefined;
    if (Object.getOwnPropertyDescriptor(prototype, METHOD)?.value === wrapped) Object.defineProperty(prototype, METHOD, descriptor);
  };
}
