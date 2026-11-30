import { stripTerminalSequences, type Color, type TextStyle } from "@earendil-works/pi-tui";

type PillTheme = { style(text: string, options: TextStyle): string };

/** Reverse video keeps a small highlight opaque without changing its colors. */
export function renderOpaquePill(theme: PillTheme, label: string, { fg, bg }: { fg: Color; bg: Color }): string {
  // The pill owns its label's styling. An inner reset would end the fill early.
  return theme.style(stripTerminalSequences(label), { fg: bg, bg: fg, bold: true, inverse: true });
}
