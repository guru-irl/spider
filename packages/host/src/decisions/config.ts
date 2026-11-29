import type { KeyId } from "@earendil-works/pi-tui";

export const DEFAULT_DECISION_SHORTCUT = "alt+shift+d";
export const DEFAULT_STATUS_SHORTCUT = "alt+shift+s";
export const DECISION_SHORTCUT_DEFAULTS: Readonly<Record<"decisions.openKey" | "decisions.statusKey", KeyId>> = {
  "decisions.openKey": DEFAULT_DECISION_SHORTCUT,
  "decisions.statusKey": DEFAULT_STATUS_SHORTCUT,
};
export const DECISION_SHORTCUT_FORMAT = "an alt+letter or alt+shift+letter shortcut, or off";

export function decisionShortcut(value: unknown): KeyId | "off" | undefined {
  if (typeof value !== "string") return;
  const key = value.trim().toLowerCase();
  if (key === "off") return key;
  if (/^alt\+(?:shift\+)?[a-z]$/u.test(key)) return key as KeyId;
  return;
}

export const STATUS_NUDGE_KEY = "decisions.statusNudgeMinutes";
export const DEFAULT_STATUS_NUDGE_MINUTES = 20;

export function statusNudgeMinutes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
