// packages/host/src/agents/theme-adapter.ts
import type { Theme } from "@earendil-works/pi-coding-agent";
import { colorToHex, colorToOklch, mixColors, parseColor, styleText, type Color } from "@earendil-works/pi-tui";
import { icon, type IconStyle, type ThemeAdapter } from "@spider/ui";
import { SPIDER_BLUE } from "../accent/palette.js";

// Four OKLab delta-E units identify close colors without merging the shipped roles.
const ROLE_COLLISION_DISTANCE = 0.04;

function oklabDistance(a: Color, b: Color): number {
  const x = colorToOklch(a), y = colorToOklch(b);
  const radians = Math.PI / 180;
  return Math.hypot(x.l - y.l,
    x.c * Math.cos(x.h * radians) - y.c * Math.cos(y.h * radians),
    x.c * Math.sin(x.h * radians) - y.c * Math.sin(y.h * radians));
}

export function piTheme(theme: Theme, iconStyle: IconStyle = "text", spiderGlyphs = false, modelName?: ThemeAdapter["modelName"]): ThemeAdapter {
  const roleColors = new Map<string, Color>();
  const resolvedColors = new Map<string, Color>();
  const blue = parseColor(SPIDER_BLUE.hex);
  let previousAccent = "";
  return {
    fg: (token, s) => theme.fg(token as never, s),
    bg: (token, s) => theme.bg(token as never, s),
    bold: (s) => theme.bold(s),
    italic: (s) => theme.italic(s),
    glyph: icon(iconStyle, "agent"),
    iconStyle,
    spiderGlyphs,
    modelName,
    roleTint(hex, text, strength) {
      if (!theme.colors || typeof theme.getColorMode !== "function") {
        return theme.fg(strength < 0.5 ? "dim" : "accent", text);
      }
      if (strength === 0) return theme.fg("dim", text);
      const accent = theme.colors.accent;
      const accentHex = colorToHex(accent);
      if (accentHex !== previousAccent) { resolvedColors.clear(); previousAccent = accentHex; }
      let color = resolvedColors.get(hex);
      if (!color) {
        let original = roleColors.get(hex);
        if (!original) { original = parseColor(hex); roleColors.set(hex, original); }
        color = hex === SPIDER_BLUE.hex ? accent
          : accentHex !== SPIDER_BLUE.hex && oklabDistance(original, accent) <= ROLE_COLLISION_DISTANCE ? blue : original;
        resolvedColors.set(hex, color);
      }
      return styleText(text, { fg: strength === 1 ? color : mixColors(theme.colors.dim, color, strength) }, theme.getColorMode());
    },
    fixedTint: (hex, text) => typeof theme.style === "function" ? theme.style(text, { fg: parseColor(hex) }) : theme.fg("muted", text),
    activityTint(text, strength) {
      const colors = theme.colors;
      if (!colors || typeof theme.getColorMode !== "function" || strength === 0 || strength === 1) {
        return theme.fg(strength < 0.5 ? "dim" : "accent", text);
      }
      return styleText(text, { fg: mixColors(colors.dim, colors.accent, strength) }, theme.getColorMode());
    },
  };
}
