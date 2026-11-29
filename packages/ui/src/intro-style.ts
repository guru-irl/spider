export const INTRO_STYLES = ["spin", "counterweight", "weave"] as const;
export type IntroStyle = typeof INTRO_STYLES[number];
export const DEFAULT_INTRO_STYLE: IntroStyle = INTRO_STYLES[0];

export function isIntroStyle(value: unknown): value is IntroStyle {
  return INTRO_STYLES.some(style => style === value);
}
