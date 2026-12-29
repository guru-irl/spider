export const ICON_STYLES = ["text", "nerd"] as const;
export type IconStyle = typeof ICON_STYLES[number];

export const REPLY_FRAME = {
  left: "│", right: "│", top: "─", bottom: "─",
  topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯",
} as const;

export const BAND_GLYPHS = { top: "▄", bottom: "▀", bar: "▌", barTop: "▖", barBottom: "▘" } as const;

const NEW_MOON = "\uE3E3";
// Every other Weather Icons phase (new, then U+E3E1 to U+E3C9 in steps of two, full at index 7). Each frame
// makes Pi rescan the whole transcript, so 14 a second halves the cost of all 28 (user, 2026-11-28).
export const ACTIVITY_FRAMES: Readonly<Record<IconStyle, { readonly idle: string; readonly working: readonly string[] }>> = {
  text: { idle: "○", working: ["◐", "◓", "◑", "◒"] },
  nerd: { idle: NEW_MOON, working: [NEW_MOON, ...Array.from({ length: 13 }, (_, i) => String.fromCodePoint(0xE3C9 + 2 * (12 - i)))] },
} as const;

// These four frames exist only in fonts patched by Spider. The pad is for non-Mono Nerd Fonts.
export const ROBOT_FRAMES = {
  center: "\u{F2120} ", left: "\u{F2121} ", right: "\u{F2122} ", closed: "\u{F2123} ",
} as const;

export function isIconStyle(value: unknown): value is IconStyle {
  return ICON_STYLES.some(style => style === value);
}

const ICONS = {
  agent: { text: "◇", nerd: "\u{F167A} " },
  spider: { text: "◆", nerd: "\u{F0BCA} " },
  warning: { text: "▲", nerd: "\u{F002A} " },
  failure: { text: "×", nerd: "\u{F0156} " },
  noticeError: { text: "", nerd: "\uF00D " },
  noticeTruncated: { text: "", nerd: "\uF071 " },
  cacheMiss: { text: "!", nerd: "\u{F1640} " },
  success: { text: "✓", nerd: "\u{F012C} " },
  question: { text: "?", nerd: "\u{F02D6} " },
  running: { text: "●", nerd: "●" },
  open: { text: "○", nerd: "○" },
  paused: { text: "■", nerd: "■" },
  queued: { text: "○", nerd: "○" },
  active: { text: "◆", nerd: "◆" },
  todoDone: { text: "✓", nerd: "\u{F05E1} " },
  todoFailed: { text: "×", nerd: "\u{F015A} " },
  todoPending: { text: "○", nerd: "\u{F0766} " },
  task: { text: "→", nerd: "\u{F060D} " },
  runTask: { text: "↳", nerd: "↳" },
  result: { text: "↑", nerd: "\u{F005C} " },
  message: { text: "→", nerd: "\u{F01F0} " },
  reply: { text: "←", nerd: "\u{F0F20} " },
  broadcast: { text: "»", nerd: "\u{F0B23} " },
  handoff: { text: "→", nerd: "\u{F19B0} " },
  pin: { text: "†", nerd: "\u{F0931} " },
  modelDefault: { text: "←", nerd: "\u{F004D} " },
  copy: { text: "□", nerd: "\u{F018F} " },
  copied: { text: "✓", nerd: "\u{F012C} " },
  content: { text: "□", nerd: "□" },
  todo: { text: "▣", nerd: "▣" },
  bullet: { text: "•", nerd: "•" },
  select: { text: "▸", nerd: "▸" },
  arrowLeft: { text: "←", nerd: "←" },
  prompt: { text: "❯", nerd: "❯" },
  execPrompt: { text: "$", nerd: "$" },
  decision: { text: "⚖", nerd: "\u{F24E} " },
  status: { text: "≡", nerd: "\u{EDA6} " },
  pending: { text: "><", nerd: "\u{F051F} " },
  arrowRight: { text: "→", nerd: "→" },
  arrowUp: { text: "↑", nerd: "↑" },
  arrowDown: { text: "↓", nerd: "↓" },
  update: { text: "↑", nerd: "\uF0AA " },
} as const;

export type IconRole = keyof typeof ICONS;

const TOOL_CARD_NERD_ICONS: ReadonlyMap<string, string> = new Map([
  ["exec_file", "\uF1C9"], // file-code
  ["batch", "\uEEA8"], // layer-group
  ["context", "\u{F04C5}"], // gauge
  ["run", ICONS.agent.nerd.trimEnd()], // robot outline, the same glyph as subagent rows
  ["search", "\uF002"], ["recall", "\uF002"], // search
  ["remember", "\uF02E"], // bookmark
  ["todo", "\uF0AE"], // tasks
  ["fetch", "\uF0AC"], // globe
  ["index", "\uF1C0"], // database
  ["import", "\uEE38"], // file-import
  ["message", "\uF1D8"], // paper plane
  ["moved", "\uF090"], // sign-in
  ["intercom", "\uEFC0"], ["contact_supervisor", "\uEFC0"], // walkie-talkie
  ["notify", "\uF0F3"], // bell
  ["kill", "\uF04D"], // stop
  ["loop", "\uF017"], ["schedule", "\uF017"], // clock
  ["control", "\uF1DE"], // sliders
  ["skill", "\uF02D"], // book
  ["status", ICONS.status.nerd.trimEnd()], // route
  ["ledger", "\u{F082E}"], // notebook
  ["report", "\u{F09EE}"], // page with text lines, like Reports in Herdr
  ["organism", "\u{F061A}"], // chip
  ["escalation", "\u{F12BD}"], // md-stairs-up
]);

export const CARD_TITLE_ICON_WIDTH = 2;

/** One glyph plus one pad cell, even for ASCII and text icons. */
export function cardTitleIcon(style: IconStyle | undefined, tool: string): string {
  const glyph = tool === "context" && style !== "nerd" ? "◔"
    : tool === "exec" ? icon(style, "spider").trimEnd() : tool === "upload" ? icon(style, "arrowUp").trimEnd()
    : tool === "download" ? icon(style, "arrowDown").trimEnd() : tool === "command" ? "/"
    : tool === "ask" ? icon(style, "decision").trimEnd()
    : (style === "nerd" ? TOOL_CARD_NERD_ICONS.get(tool) : undefined) ?? ICONS.active.text;
  return `${glyph} `;
}

export function icon(style: IconStyle | undefined, role: IconRole): string {
  return ICONS[role][style ?? "text"];
}
