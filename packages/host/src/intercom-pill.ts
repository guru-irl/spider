import type { Theme } from "@earendil-works/pi-coding-agent";
import { colorToRgb, truncateToWidth, type Color } from "@earendil-works/pi-tui";
import { renderHighlightPill } from "./input-band/card-title.js";

export type IntercomAccentLookup = (peer: { id?: string; name?: string; remote?: boolean; accent?: string }) => string | undefined;
export type IntercomPillBackground = "toolPendingBg" | "toolSuccessBg" | "toolErrorBg" | "customMessageBg";

// Dracula's ansi2, ansi4, ansi5, ansi6, ansi12, and ansi13, in Herdr identityPill order.
const colors = ["#50fa7b", "#bd93f9", "#ff79c6", "#8be9fd", "#d6acff", "#ff92df"];

// Keep this hash in sync with packages/herdr/assets/shared/look.js.
function hashName(name: string) {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619) >>> 0;
  return hash;
}

function luminance(color: Color): number {
  const { r, g, b } = colorToRgb(color);
  return [r, g, b].reduce((sum, value, i) => {
    const c = value / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
}

export function renderIntercomPill(theme: Partial<Pick<Theme, "colors" | "style">>, background: IntercomPillBackground,
  label: string, peer: Parameters<IntercomAccentLookup>[0], accentOf?: IntercomAccentLookup,
  address?: { ink: (text: string) => string }): string {
  const { colors: themeColors, style } = theme;
  if (!themeColors || typeof style !== "function") return label;
  // Intercom addresses remote sessions as `machine/name`, with both parts URI-encoded.
  // The pill holds only the name, so an agent has the same colour in every card.
  let prefix = "", name = label;
  const slash = address ? label.indexOf("/") : -1;
  if (slash > 0 && slash < label.length - 1) {
    try { name = decodeURIComponent(label.slice(slash + 1)); prefix = label.slice(0, slash + 1); }
    catch { name = label; }
  }
  const remote = peer.remote ?? (peer.id?.includes("/") || label.includes("/"));
  const accent = remote ? undefined : peer.accent ?? accentOf?.(peer);
  const color = typeof accent === "string" && accent.length === 7 && /^#[0-9a-f]{6}$/i.test(accent)
    ? accent.toLowerCase() : colors[hashName(name) % colors.length];
  return (prefix ? address!.ink(prefix) : "") + renderHighlightPill({ colors: themeColors, style(text, paint) {
    // renderHighlightPill paints the 22% tint with reverse video. Compare the
    // effective ink and background, then keep reverse video for opaque cells.
    if (!paint.fg || !paint.bg || typeof paint.fg === "string" || typeof paint.bg === "string") return text;
    const fg = luminance(paint.bg), bg = luminance(paint.fg);
    const contrast = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    return style.call(theme, text, { ...paint, bg: contrast >= 4.5 ? paint.bg : themeColors.text, bold: false, italic: true });
  } }, color, truncateToWidth(name, 32, "…"), "tint", background);
}
