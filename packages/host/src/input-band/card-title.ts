import { mixColors, parseColor } from "@earendil-works/pi-tui";
import type { Theme, ThemeToken } from "@earendil-works/pi-coding-agent";
import { cardTitleIcon, renderOpaquePill, type IconStyle, type PillVariant } from "@spider/ui";

/** A square highlight. Card titles supply their left padding via the shell gutter. */
export function renderHighlightPill(theme: Partial<Pick<Theme, "colors" | "style">> | undefined, color: string, text: string, variant: PillVariant = "tint", background = "toolSuccessBg", leftPadding = " "): string {
  const label = `${leftPadding}${text} `;
  if (!theme?.colors || typeof theme.style !== "function") return label;
  try {
    const neutral = color === "muted" || color === "gray" || color === "grey";
    const fg = color.startsWith("#") ? parseColor(color) : theme.colors[(neutral ? "muted" : color) as ThemeToken];
    const bg = variant === "tint" ? mixColors(theme.colors[background as ThemeToken], fg, 0.22, "srgb")
      : neutral ? mixColors(theme.colors[background as ThemeToken], fg, 0.35, "srgb") : fg;
    return renderOpaquePill({ style: theme.style.bind(theme) }, label, { fg: variant === "tint" ? fg : neutral ? theme.colors.text : parseColor("#101012"), bg });
  } catch { return label; }
}

export function isShippedToolCard(tool: unknown): tool is "spider" | "intercom" | "contact_supervisor" {
  return tool === "spider" || tool === "intercom" || tool === "contact_supervisor";
}

type TitleTheme = Partial<Pick<Theme, "colors" | "style" | "fg" | "bold">>;

export function cardTitleSeparator(pill: boolean): string {
  return pill ? " " : " · ";
}

/** Paint the shared title in the call row the card shell mounts. The name and
 *  the icon share the pill, while subjects and role accents stay outside it. */
export function renderCardTitle(theme: TitleTheme | undefined, tool: "spider" | "intercom" | "contact_supervisor",
  label: string, style: IconStyle | undefined, options: { action?: string; color?: string; background?: string } = {}): { title: string; pill: boolean } {
  const { action, color, background } = options;
  const glyph = cardTitleIcon(style, tool === "spider" ? action ?? label : tool);
  if (color && theme?.colors && typeof theme.style === "function") {
    return { title: renderHighlightPill(theme, color, `${glyph} ${label}`, "solid", background, ""), pill: true };
  }
  const fg = (text: string) => {
    try { return theme?.fg?.("toolTitle", text) ?? text; } catch { return text; }
  };
  const bold = (text: string) => {
    try { return theme?.bold?.(text) ?? text; } catch { return text; }
  };
  return { title: `${fg(glyph)} ${fg(bold(label))}`, pill: false };
}
