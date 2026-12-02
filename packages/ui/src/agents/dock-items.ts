import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const MAX_ITEMS = 4;
const THEME_COLORS = ["accent", "success", "warning", "error", "muted", "dim"] as const;
type DockColor = typeof THEME_COLORS[number] | `#${string}`;

type DockItem = Readonly<{
  key: string;
  icon?: string;
  color: DockColor;
  text: string;
  short?: string;
  order: number;
}>;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Accept both ESC-prefixed and single-byte controls. Terminal strings (e.g.
// window titles and hyperlinks) may contain printable text that must go too.
const ESCAPE_SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x20-\x2f]*[\x30-\x7e]/gu;
const CONTROLS = /[\p{Cc}\p{Bidi_Control}]/gu;

function cleanText(text: string, width: number): string {
  const clean = text.replace(ESCAPE_SEQUENCES, "").replace(/\s/gu, " ").replace(CONTROLS, "").replace(/ +/gu, " ").trim();
  return stripTerminalSequences(truncateToWidth(clean, width, "…"));
}

function cleanIcon(icon: unknown): string | undefined {
  if (typeof icon !== "string" || /[\s\p{Cc}\p{Bidi_Control}]/u.test(icon) || visibleWidth(icon) !== 1) return;
  return graphemes.segment(icon).containing(0)?.segment === icon ? icon : undefined;
}

function isHex(color: unknown): color is `#${string}` {
  return typeof color === "string" && /^#[0-9a-f]{6}$/iu.test(color);
}

export class DockItems {
  private readonly items = new Map<string, DockItem>();
  private readonly listeners = new Set<() => void>();

  get size(): number { return this.items.size; }

  snapshot(): readonly DockItem[] {
    return [...this.items.values()].sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  update(payload: unknown): boolean {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const { key, text, icon, color, short, order } = payload as Record<string, unknown>;
    if (typeof key !== "string" || !key.length || [...key].length > 64 || (text !== null && typeof text !== "string")) return false;
    const previous = this.items.get(key);
    if (!previous && this.size >= MAX_ITEMS) return false;
    const label = text === null ? "" : cleanText(text, 40);
    if (!label) {
      if (!this.items.delete(key)) return false;
    } else {
      const next: DockItem = {
        key, text: label,
        icon: cleanIcon(icon),
        color: isHex(color) ? color.toLowerCase() as `#${string}` : THEME_COLORS.find(token => token === color) ?? "muted",
        short: typeof short === "string" ? cleanText(short, 16) || undefined : undefined,
        order: typeof order === "number" && Number.isFinite(order) ? order : 0,
      };
      if (previous?.text === next.text && previous.short === next.short && previous.icon === next.icon &&
          previous.color === next.color && previous.order === next.order) return false;
      this.items.set(key, next);
    }
    for (const listener of this.listeners) listener();
    return true;
  }
}
