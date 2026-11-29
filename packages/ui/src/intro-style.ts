export const INTRO_STYLES = ["spin", "counterweight", "weave"] as const;
export type IntroStyle = typeof INTRO_STYLES[number];
export const DEFAULT_INTRO_STYLE: IntroStyle = INTRO_STYLES[0];

export function isIntroStyle(value: unknown): value is IntroStyle {
  return INTRO_STYLES.some(style => style === value);
}

export const UPDATE_NOTICE_MODES = ["intro", "off"] as const;
export const DEFAULT_UPDATE_NOTICE: typeof UPDATE_NOTICE_MODES[0] = UPDATE_NOTICE_MODES[0];

export function isUpdateNoticeMode(value: unknown): value is typeof UPDATE_NOTICE_MODES[number] {
  return UPDATE_NOTICE_MODES.some(mode => mode === value);
}
